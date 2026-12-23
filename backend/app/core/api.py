from __future__ import annotations
import os, re, uuid, logging
from datetime import datetime
from pathlib import Path
import httpx
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from sqlalchemy import func, desc
from app.core.config import settings
from app.core.db import get_db
from app.core.models import User, Document, Clause, Chunk, Obligation, Finding, ChatMessage, GraphEdge
from app.core.security import hash_password, verify_password, issue_token, current_user
from app.core.document_engine import extract_document, classify_document, segment_document, make_chunks, extract_provisions, extract_entities, sha256
from app.core.aws import (
    bedrock_enabled,
    enqueue_document_job,
    generate_bedrock_answer,
    get_storage,
    queue_enabled,
)
from app.core.pipeline import process_document_bytes
from app.core.analysis import retrieve, cross_document_analysis
from app.core.graph import sync_workspace, graph_snapshot

log = logging.getLogger(__name__)
router = APIRouter()

class LoginBody(BaseModel):
    email: str
    password: str
class ChatBody(BaseModel):
    message: str = Field(min_length=2, max_length=6000)
    document_id: str | None = None
class PresignUploadBody(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    content_type: str = "application/octet-stream"
    size_bytes: int | None = None
    sha256: str | None = None
class CompleteUploadBody(BaseModel):
    document_id: str
    s3_key: str
    filename: str
    sha256: str | None = None

@router.post("/auth/login")
def login(body: LoginBody, db: Session = Depends(get_db)):
    user = db.query(User).filter(func.lower(User.email) == body.email.lower().strip()).first()
    if not user or not user.active or not verify_password(body.password, user.password_hash):
        raise HTTPException(401, "Incorrect email or password")
    return {"access_token": issue_token(user), "token_type": "bearer", "user": {"id": user.id, "email": user.email, "full_name": user.full_name, "role": user.role}}

@router.get("/auth/me")
def me(user: User = Depends(current_user)):
    return {"id": user.id, "email": user.email, "full_name": user.full_name, "role": user.role}

@router.get("/system/status")
def system_status(db: Session = Depends(get_db), user: User = Depends(current_user)):
    from app.core.graph import driver
    neo4j_ok = driver() is not None
    storage = get_storage()
    llm_mode = (
        f"bedrock:{settings.BEDROCK_MODEL_ID}"
        if bedrock_enabled()
        else ("configured" if settings.LLM_API_KEY else "offline-evidence-mode")
    )
    return {
        "database": "rds-pgvector" if settings.ENABLE_PGVECTOR else "connected",
        "graph": "connected" if neo4j_ok else "postgresql-fallback",
        "storage": storage.backend_name,
        "queue": "sqs" if queue_enabled() else "inline-local",
        "ocr": "textract-with-tesseract-fallback" if settings.USE_TEXTRACT else "tesseract-local",
        "embeddings": settings.BEDROCK_EMBEDDING_MODEL_ID if settings.USE_BEDROCK else "bm25-only",
        "alerts": "sns" if settings.SNS_TOPIC_ARN.strip() else "disabled",
        "secrets": "aws-secrets-manager" if settings.AWS_SECRETS_MANAGER_SECRET_ID.strip() else "env",
        "llm": llm_mode,
        "external_ai_enabled": bool(settings.LLM_API_KEY or bedrock_enabled()),
    }

@router.post("/documents/upload/init")
def init_presigned_upload(body: PresignUploadBody, db: Session = Depends(get_db), user: User = Depends(current_user)):
    filename = Path(body.filename).name
    suffix = Path(filename).suffix.lower()
    if suffix not in {".pdf", ".docx", ".txt", ".md", ".html", ".htm"}:
        raise HTTPException(415, f"Unsupported format for {filename}. Use PDF, DOCX, TXT, MD or HTML.")
    if body.size_bytes and body.size_bytes > settings.MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(413, f"{filename} exceeds the {settings.MAX_UPLOAD_MB} MB limit")
    if body.sha256:
        existing = db.query(Document).filter_by(sha256=body.sha256).first()
        if existing:
            return {"duplicate": True, "document_id": existing.id, "filename": existing.filename, "status": existing.status}
    doc_id = str(uuid.uuid4())
    storage = get_storage()
    key = storage.build_key(doc_id, filename)
    presign = storage.create_presigned_upload_url(key, body.content_type)
    return {"duplicate": False, "document_id": doc_id, "filename": filename, **presign}

@router.post("/documents/upload/complete")
def complete_presigned_upload(body: CompleteUploadBody, db: Session = Depends(get_db), user: User = Depends(current_user)):
    filename = Path(body.filename).name
    suffix = Path(filename).suffix.lower()
    if suffix not in {".pdf", ".docx", ".txt", ".md", ".html", ".htm"}:
        raise HTTPException(415, f"Unsupported format for {filename}. Use PDF, DOCX, TXT, MD or HTML.")
    existing = db.get(Document, body.document_id)
    if existing:
        return {"id": existing.id, "filename": existing.filename, "title": existing.title, "status": existing.status, "duplicate": True}
    storage = get_storage()
    data = storage.get_bytes(body.s3_key)
    digest = body.sha256 or sha256(data)
    dup = db.query(Document).filter_by(sha256=digest).first()
    if dup:
        return {"id": dup.id, "filename": dup.filename, "title": dup.title, "status": dup.status, "duplicate": True}
    title = Path(filename).stem.replace("_", " ").replace("-", " ").strip().title()
    doc = Document(
        id=body.document_id,
        filename=filename,
        title=title,
        document_type="UNCLASSIFIED",
        sha256=digest,
        file_path=f"s3://{settings.S3_BUCKET}/{body.s3_key}" if settings.S3_BUCKET else body.s3_key,
        s3_key=body.s3_key,
        source_text="",
        page_count=1,
        status="QUEUED" if queue_enabled() else "PROCESSING",
        metadata_json={"format": suffix, "storage": storage.backend_name},
    )
    db.add(doc)
    db.commit()
    if queue_enabled():
        job_id = enqueue_document_job({"document_id": doc.id, "s3_key": body.s3_key, "filename": filename, "sha256": digest})
        doc.job_id = job_id
        db.commit()
        return {"id": doc.id, "filename": doc.filename, "title": doc.title, "status": "QUEUED", "job_id": job_id, "duplicate": False}
    return process_document_bytes(db, doc, data)

async def _save_upload(file: UploadFile, db: Session) -> dict:
    filename = Path(file.filename or "document").name
    suffix = Path(filename).suffix.lower()
    if suffix not in {".pdf", ".docx", ".txt", ".md", ".html", ".htm"}:
        raise HTTPException(415, f"Unsupported format for {filename}. Use PDF, DOCX, TXT, MD or HTML.")
    data = await file.read()
    if not data: raise HTTPException(400, f"{filename} is empty")
    if len(data) > settings.MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(413, f"{filename} exceeds the {settings.MAX_UPLOAD_MB} MB limit")
    digest = sha256(data)
    existing = db.query(Document).filter_by(sha256=digest).first()
    if existing:
        return {"id": existing.id, "filename": existing.filename, "title": existing.title, "status": existing.status, "duplicate": True}

    doc_id = str(uuid.uuid4())
    storage = get_storage()
    key = storage.build_key(doc_id, filename)
    stored_location = storage.put_bytes(key, data, content_type=file.content_type, metadata={"sha256": digest})
    title = Path(filename).stem.replace("_", " ").replace("-", " ").strip().title()
    doc = Document(
        id=doc_id,
        filename=filename,
        title=title,
        document_type="UNCLASSIFIED",
        sha256=digest,
        file_path=stored_location,
        s3_key=key if storage.backend_name == "s3" else None,
        source_text="",
        page_count=1,
        status="QUEUED" if queue_enabled() else "PROCESSING",
        metadata_json={"format": suffix, "storage": storage.backend_name},
    )
    db.add(doc)
    db.commit()

    if queue_enabled():
        job_id = enqueue_document_job({"document_id": doc.id, "s3_key": doc.s3_key or key, "filename": filename, "sha256": digest})
        doc.job_id = job_id
        db.commit()
        return {"id": doc.id, "filename": doc.filename, "title": doc.title, "status": "QUEUED", "job_id": job_id, "duplicate": False}

    try:
        return process_document_bytes(db, doc, data)
    except ValueError as exc:
        raise HTTPException(422, str(exc))

@router.post("/documents/upload")
async def upload_documents(files: list[UploadFile] = File(...), db: Session = Depends(get_db), user: User = Depends(current_user)):
    if len(files) > 30: raise HTTPException(413, "Upload up to 30 files per batch")
    results, errors = [], []
    for file in files:
        try: results.append(await _save_upload(file, db))
        except HTTPException as exc: errors.append({"filename": file.filename, "error": exc.detail})
        except Exception as exc:
            db.rollback(); log.exception("Document processing failed for %s", file.filename)
            errors.append({"filename": file.filename, "error": str(exc)})
    return {"processed": len([x for x in results if not x.get("duplicate")]), "duplicates": len([x for x in results if x.get("duplicate")]), "documents": results, "errors": errors}

@router.get("/documents")
def list_documents(skip: int = 0, limit: int = 100, db: Session = Depends(get_db), user: User = Depends(current_user)):
    q = db.query(Document).order_by(desc(Document.created_at))
    total = q.count()
    rows = q.offset(skip).limit(min(limit, 200)).all()
    return {"items": [{"id": d.id, "filename": d.filename, "title": d.title, "document_type": d.document_type, "status": d.status, "page_count": d.page_count, "created_at": d.created_at.isoformat(), "clause_count": len(d.clauses), "provision_count": len(d.obligations)} for d in rows], "total": total}

@router.get("/documents/{document_id}")
def document_detail(document_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    d = db.get(Document, document_id)
    if not d: raise HTTPException(404, "Document not found")
    return {"id": d.id, "filename": d.filename, "title": d.title, "document_type": d.document_type, "status": d.status, "source_text": d.source_text, "page_count": d.page_count,
        "clauses": [{"id": c.id, "reference": c.clause_ref, "heading": c.heading, "text": c.body, "page": c.page_number, "type": c.clause_type, "parent_clause_id": c.parent_clause_id} for c in d.clauses],
        "provisions": [{"id": o.id, "modality": o.modality, "actor": o.actor, "action": o.action, "recipient": o.recipient, "trigger": o.trigger_text, "condition": o.condition_text, "exception": o.exception_text, "deadline": o.deadline_text, "deadline_date": o.deadline_date, "source_text": o.source_text, "confidence": o.confidence, "review_required": o.review_required} for o in d.obligations]}

@router.delete("/documents/{document_id}")
def delete_document(document_id: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    d = db.get(Document, document_id)
    if not d: raise HTTPException(404, "Document not found")
    path_to_delete = d.s3_key or d.file_path
    related_ids = [f"doc:{d.id}"] + [f"provision:{o.id}" for o in d.obligations] + [f"clause:{c.id}" for c in d.clauses]
    db.query(GraphEdge).filter((GraphEdge.source_id.in_(related_ids)) | (GraphEdge.target_id.in_(related_ids))).delete(synchronize_session=False)
    for finding in db.query(Finding).all():
        if d.id in (finding.document_ids or []): db.delete(finding)
    db.delete(d); db.commit()
    get_storage().delete(path_to_delete)
    return {"deleted": True, "id": document_id}

@router.get("/dashboard/overview")
def dashboard(db: Session = Depends(get_db), user: User = Depends(current_user)):
    docs = db.query(Document).count(); provisions = db.query(Obligation).count(); findings = db.query(Finding).filter(Finding.status == "OPEN").count()
    pending = db.query(Obligation).filter(Obligation.review_required == True).count(); deadline_count = db.query(Obligation).filter(Obligation.deadline_text.isnot(None)).count()
    return {"kpis": {"total_documents": docs, "total_provisions": provisions, "open_findings": findings, "review_required": pending, "total_deadlines": deadline_count},
        "recent_documents": [{"id": d.id, "title": d.title, "filename": d.filename, "status": d.status, "created_at": d.created_at.isoformat()} for d in db.query(Document).order_by(desc(Document.created_at)).limit(5).all()],
        "recent_findings": [{"id": f.id, "title": f.title, "severity": f.severity, "status": f.status, "finding_type": f.finding_type} for f in db.query(Finding).order_by(desc(Finding.created_at)).limit(5).all()]}

@router.get("/deadlines")
def deadlines(db: Session = Depends(get_db), user: User = Depends(current_user)):
    rows = db.query(Obligation, Document, Clause).join(Document, Obligation.document_id == Document.id).outerjoin(Clause, Obligation.clause_id == Clause.id).filter(Obligation.deadline_text.isnot(None)).order_by(Document.title.asc()).all()
    return {"items": [{"id": o.id, "document_id": d.id, "document": d.title, "filename": d.filename, "section": (c.clause_ref or c.heading) if c else "Extracted provision", "actor": o.actor, "action": o.action, "deadline": o.deadline_text, "deadline_date": o.deadline_date, "source_text": o.source_text, "confidence": o.confidence, "review_required": o.review_required} for o, d, c in rows], "total": len(rows)}

@router.get("/findings")
def findings(db: Session = Depends(get_db), user: User = Depends(current_user)):
    return {"items": [{"id": f.id, "title": f.title, "description": f.description, "severity": f.severity, "status": f.status, "finding_type": f.finding_type, "document_ids": f.document_ids, "evidence": f.evidence, "confidence": f.confidence, "created_at": f.created_at.isoformat()} for f in db.query(Finding).order_by(desc(Finding.created_at)).all()], "total": db.query(Finding).count()}

@router.patch("/findings/{finding_id}")
def update_finding(finding_id: str, status: str, db: Session = Depends(get_db), user: User = Depends(current_user)):
    f = db.get(Finding, finding_id)
    if not f: raise HTTPException(404, "Finding not found")
    if status not in {"OPEN", "IN_REVIEW", "RESOLVED", "DISMISSED"}: raise HTTPException(400, "Invalid status")
    f.status = status; db.commit()
    return {"id": f.id, "status": f.status}

@router.get("/graph")
def graph(db: Session = Depends(get_db), user: User = Depends(current_user)):
    return graph_snapshot(db)

async def _llm_answer(question: str, evidence: list[dict]) -> str | None:
    if not settings.LLM_API_KEY.strip(): return None
    context = "\n\n".join(f"[{e['document']} | {e['section']} | page {e.get('page') or 'n/a'}]\n{e.get('title', '')}\n{e['excerpt']}" for e in evidence[:12])
    payload = {"model": settings.LLM_MODEL, "temperature": 0.1, "messages": [
        {"role": "system", "content": "You are TRACE, a document-grounded enterprise compliance assistant. Answer only from supplied evidence. Distinguish explicit text from inference, identify missing facts, do not invent laws or penalties, and cite sources by document and section. If evidence is insufficient, say so. This is not a substitute for legal counsel."},
        {"role": "user", "content": f"Question: {question}\n\nEvidence:\n{context}"}]}
    try:
        async with httpx.AsyncClient(timeout=settings.LLM_TIMEOUT_SECONDS) as client:
            r = await client.post(settings.LLM_BASE_URL.rstrip("/") + "/chat/completions", json=payload, headers={"Authorization": f"Bearer {settings.LLM_API_KEY}", "Content-Type": "application/json"})
            r.raise_for_status(); return r.json()["choices"][0]["message"]["content"].strip()
    except Exception:
        log.exception("Configured LLM request failed; using local evidence synthesis")
        return None

def _offline_answer(question: str, evidence: list[dict]) -> str:
    if not evidence:
        return "I could not find supporting passages in the documents currently indexed. Upload the relevant agreement, policy or regulation, or try a more specific term. I will not infer an obligation without source evidence."
    q = question.lower()
    if any(k in q for k in ["conflict", "contradict", "inconsistent", "mismatch", "difference", "compare"]):
        relevant = [e for e in evidence if e.get("kind") == "provision"]
        if any(k in q for k in ["incident", "notification", "notify", "breach"]): relevant = [e for e in relevant if re.search(r"\b(incident|notify|notification|breach)\b", e.get("excerpt", ""), re.I)]
        elif any(k in q for k in ["retention", "retain", "logs"]): relevant = [e for e in relevant if re.search(r"\b(retain|retention|logs?)\b", e.get("excerpt", ""), re.I)]
        elif any(k in q for k in ["availability", "uptime", "service level"]): relevant = [e for e in relevant if re.search(r"\b(availability|uptime|service level)\b", e.get("excerpt", ""), re.I)]
        findings = [e for e in evidence if e.get("kind") == "finding"]
        graph_paths = [e for e in evidence if e.get("kind") == "graph_relationship"]
        if relevant or findings:
            answer = "I found related provisions and workspace analysis records. These are candidate relationships, not a final legal determination:\n\n"
            if findings:
                answer += "**Potential issues already flagged by TRACE**\n" + "\n".join(f"- {e.get('title')}: {e['excerpt']}" for e in findings[:5]) + "\n\n"
            answer += "**Source provisions**\n" + "\n\n".join(f"**{e['document']} — {e['section']}**\n> {e['excerpt']}" for e in relevant[:8])
            if graph_paths:
                answer += "\n\n**Relevant graph relationships**\n" + "\n".join(f"- {e['excerpt']} ({e.get('review_status', 'unverified')})" for e in graph_paths[:8])
            return answer + "\n\nCheck the parties, triggering event, scope, exceptions, precedence and effective versions before treating these as a conflict."
    if any(k in q for k in ["deadline", "how long", "within how", "time limit", "notice period"]):
        rows = [e for e in evidence if e.get("kind") == "provision" and e.get("deadline")]
        if any(k in q for k in ["notification", "notify", "incident", "breach"]):
            rows = [e for e in rows if re.match(r"\s*(notify|inform|report|provide notice)", e.get("action", ""), re.I)]
        if rows:
            answer = "I found the following time limits in the indexed source text:\n\n"
            for e in rows[:6]: answer += f"- **{e['deadline'] or 'Time limit in source'}** — {e['document']} ({e['section']}): “{e['excerpt'][:360]}”\n"
            return answer + "\nThese are source-stated time limits. Whether they apply to a particular event depends on the trigger, scope, exceptions and document precedence."
    answer = "Based on the most relevant passages retrieved from your documents:\n\n"
    for i, e in enumerate(evidence[:5], 1):
        answer += f"**{i}. {e['document']} — {e['section']}**\n> {e['excerpt'][:520]}\n\n"
    answer += "**Assessment limits:** This offline response is an evidence summary. It does not establish legal applicability, statutory penalties or a definitive interpretation where the source material is incomplete or ambiguous."
    return answer

@router.post("/copilot/message")
async def copilot(body: ChatBody, db: Session = Depends(get_db), user: User = Depends(current_user)):
    evidence, _ = retrieve(db, body.message, body.document_id)
    answer = None
    provider = "local-evidence-engine"
    if evidence:
        bedrock_answer = generate_bedrock_answer(body.message, evidence)
        if bedrock_answer:
            answer = bedrock_answer
            provider = "bedrock"
        else:
            llm_answer = await _llm_answer(body.message, evidence)
            if llm_answer:
                answer = llm_answer
                provider = "configured-llm"
    if not answer:
        answer = _offline_answer(body.message, evidence)
    citations = [{"source_id": e["id"], "document": e["document"], "filename": e["filename"], "section": e["section"], "page": e.get("page"), "excerpt": e["excerpt"], "kind": e["kind"]} for e in evidence]
    db.add(ChatMessage(role="user", content=body.message, citations=[])); db.add(ChatMessage(role="assistant", content=answer, citations=citations)); db.commit()
    return {"response": answer, "citations": citations, "provider": provider, "evidence_count": len(citations), "graph_context_used": any(e.get("kind") == "graph_relationship" for e in evidence), "limitations": [] if provider in {"configured-llm", "bedrock"} else ["Offline evidence synthesis is not unrestricted natural-language reasoning.", "Legal applicability and consequences require source verification and qualified review."]}

@router.get("/copilot/history")
def chat_history(limit: int = 50, db: Session = Depends(get_db), user: User = Depends(current_user)):
    rows = db.query(ChatMessage).order_by(ChatMessage.created_at.desc()).limit(min(limit, 100)).all()
    return {"items": [{"id": m.id, "role": m.role, "content": m.content, "citations": m.citations, "created_at": m.created_at.isoformat()} for m in reversed(rows)]}

@router.get("/health")
def health(): return {"status": "ok", "service": "TRACE API"}
