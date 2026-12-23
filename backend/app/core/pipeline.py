"""Idempotent document-ingestion pipeline shared by API and SQS worker."""
from __future__ import annotations

import logging
from datetime import datetime
from typing import Any

from sqlalchemy.orm import Session

from app.core.analysis import cross_document_analysis
from app.core.aws import embed_text_bedrock, get_storage, publish_finding_alert
from app.core.document_engine import (
    classify_document,
    extract_document,
    extract_entities,
    extract_provisions,
    make_chunks,
    segment_document,
)
from app.core.graph import sync_workspace
from app.core.models import Chunk, Clause, Document, GraphEdge, Obligation

log = logging.getLogger("trace.pipeline")


def process_document_bytes(db: Session, doc: Document, data: bytes) -> dict[str, Any]:
    """Run extraction, segmentation, embeddings, cross-doc analysis, graph sync, and SNS alerts.

    Idempotent: if the document is already PROCESSED, returns immediately without
    creating duplicate clauses, obligations, graph edges, or SNS notifications.
    """
    if doc.status == "PROCESSED":
        return {
            "id": doc.id,
            "filename": doc.filename,
            "title": doc.title,
            "document_type": doc.document_type,
            "status": doc.status,
            "pages": doc.page_count,
            "clauses": len(doc.clauses),
            "provisions": len(doc.obligations),
            "skipped": True,
            "duplicate": False,
        }

    doc.status = "PROCESSING"
    doc.error = None
    db.flush()

    try:
        text, pages = extract_document(data, doc.filename)
        if len(text.strip()) < 30:
            raise ValueError(f"{doc.filename} contains insufficient readable text")

        # Clean any partial state from an earlier retried worker attempt.
        related_ids = (
            [f"doc:{doc.id}"]
            + [f"provision:{o.id}" for o in doc.obligations]
            + [f"clause:{c.id}" for c in doc.clauses]
        )
        db.query(GraphEdge).filter(
            (GraphEdge.source_id.in_(related_ids)) | (GraphEdge.target_id.in_(related_ids))
        ).delete(synchronize_session=False)
        db.query(Obligation).filter(Obligation.document_id == doc.id).delete(synchronize_session=False)
        db.query(Chunk).filter(Chunk.document_id == doc.id).delete(synchronize_session=False)
        db.query(Clause).filter(Clause.document_id == doc.id).delete(synchronize_session=False)
        db.flush()

        doc.document_type = classify_document(doc.filename, text)
        doc.source_text = text
        doc.page_count = pages
        doc.metadata_json = {
            **(doc.metadata_json or {}),
            "characters": len(text),
        }

        raw_clauses = segment_document(text)
        clause_rows: list[Clause] = []
        for i, item in enumerate(raw_clauses):
            row = Clause(
                document_id=doc.id,
                clause_ref=item.get("clause_ref"),
                heading=item.get("heading"),
                body=item.get("body", "").strip(),
                page_number=item.get("page"),
                ordinal=i,
                clause_type=item.get("clause_type", "PROVISION"),
                start_char=item.get("start", 0),
                end_char=item.get("end", 0),
            )
            db.add(row)
            clause_rows.append(row)
        db.flush()

        clause_by_ref = {c.clause_ref: c for c in clause_rows if c.clause_ref}
        for row in clause_rows:
            if row.clause_ref and "." in row.clause_ref:
                parent_ref = row.clause_ref.rsplit(".", 1)[0]
                if parent_ref in clause_by_ref:
                    row.parent_clause_id = clause_by_ref[parent_ref].id

        chunks = make_chunks(text)
        for item in chunks:
            parent_clause = next(
                (c for c in clause_rows if c.start_char <= item["start"] < max(c.end_char, c.start_char + 1)),
                None,
            )
            db.add(
                Chunk(
                    document_id=doc.id,
                    clause_id=parent_clause.id if parent_clause else None,
                    content=item["content"],
                    page_number=item.get("page"),
                    start_char=item["start"],
                    end_char=item["end"],
                    ordinal=item["ordinal"],
                    embedding_json=embed_text_bedrock(item["content"]),
                )
            )

        provisions = extract_provisions(raw_clauses)
        for p in provisions:
            ci = p.pop("clause_index", 0)
            p.pop("review_required", None)
            db.add(
                Obligation(
                    document_id=doc.id,
                    clause_id=clause_rows[ci].id if ci < len(clause_rows) else None,
                    **p,
                    embedding_json=embed_text_bedrock(p.get("source_text", "")),
                    review_required=True,
                )
            )

        doc.status = "PROCESSED"
        doc.processed_at = datetime.utcnow()
        db.flush()

        entities = extract_entities(text)
        for entity in entities:
            edge = GraphEdge(
                source_id=f"doc:{doc.id}",
                source_type="Document",
                target_id=f"entity:{entity.lower()}",
                target_type="Entity",
                relation="MENTIONS",
                provenance="EXTRACTED_ENTITY",
                confidence=0.65,
                review_status="UNVERIFIED",
                metadata_json={"entity": entity},
            )
            db.add(edge)

        new_findings = cross_document_analysis(db, doc)
        db.commit()

        alerts_sent = 0
        for finding in new_findings:
            if publish_finding_alert(finding):
                finding.alert_sent = True
                alerts_sent += 1
        if alerts_sent:
            db.commit()

        graph_synced = sync_workspace(db)
        return {
            "id": doc.id,
            "filename": doc.filename,
            "title": doc.title,
            "document_type": doc.document_type,
            "status": doc.status,
            "pages": pages,
            "clauses": len(clause_rows),
            "chunks": len(chunks),
            "provisions": len(provisions),
            "entities": len(entities),
            "alerts_sent": alerts_sent,
            "graph_synced": graph_synced,
            "duplicate": False,
        }
    except Exception as exc:
        db.rollback()
        failed_doc = db.get(Document, doc.id)
        if failed_doc:
            failed_doc.status = "FAILED"
            failed_doc.error = str(exc)[:2000]
            db.commit()
        raise


def process_document_by_id(db: Session, document_id: str) -> dict[str, Any]:
    """Fetch stored document bytes from S3 or local disk and run the ingestion pipeline."""
    doc = db.get(Document, document_id)
    if not doc:
        raise ValueError(f"Document {document_id} not found")
    storage = get_storage()
    key = doc.s3_key or doc.file_path
    data = storage.get_bytes(key)
    return process_document_bytes(db, doc, data)
