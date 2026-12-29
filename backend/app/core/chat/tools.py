from sqlalchemy.orm import Session
from app.core.models import Document, Chunk, Clause, Obligation, Finding, GraphEdge
from app.core.analysis import retrieve


class Tools:
    def __init__(self, db: Session, document_id: str | None = None):
        self.db = db
        self.document_id = document_id

    def search_passages(self, query: str, limit: int = 8) -> list[dict]:
        evidence, _ = retrieve(self.db, query, self.document_id)
        return evidence[:min(max(limit, 1), 30)]

    def search_provisions(self, query: str, modality: str | None = None, has_deadline: bool | None = None, limit: int = 8) -> list[dict]:
        evidence, _ = retrieve(self.db, query, self.document_id)
        rows = [row for row in evidence if row.get("kind") == "provision"]
        if modality:
            rows = [row for row in rows if row.get("modality", "").upper() == modality.upper()]
        if has_deadline is not None:
            rows = [row for row in rows if bool(row.get("deadline")) == has_deadline]
        return rows[:min(max(limit, 1), 30)]

    def list_documents(self) -> list[dict]:
        query = self.db.query(Document)
        if self.document_id:
            query = query.filter(Document.id == self.document_id)
        return [{"id": row.id, "filename": row.filename, "title": row.title, "status": row.status} for row in query.all()]

    def read_document(self, document_id: str, size_cap: int = 12000) -> dict | None:
        if self.document_id and document_id != self.document_id:
            return None
        row = self.db.get(Document, document_id)
        if not row:
            return None
        return {"id": row.id, "filename": row.filename, "title": row.title, "text": row.source_text[:max(1000, min(size_cap, 12000))]}

    def get_clause(self, document_id: str, clause_ref: str) -> dict | None:
        if self.document_id and document_id != self.document_id:
            return None
        row = self.db.query(Clause).filter(Clause.document_id == document_id, Clause.clause_ref == clause_ref).first()
        if not row:
            return None
        return {"document_id": row.document_id, "clause_ref": row.clause_ref, "heading": row.heading, "text": row.body, "page": row.page_number}

    def list_findings(self, status: str | None = None) -> list[dict]:
        query = self.db.query(Finding)
        if status:
            query = query.filter(Finding.status == status.upper())
        rows = query.all()
        if self.document_id:
            rows = [row for row in rows if self.document_id in (row.document_ids or [])]
        return [{"id": row.id, "title": row.title, "description": row.description, "status": row.status} for row in rows]

    def graph_neighbors(self, node_id: str, relation: str | None = None, limit: int = 8) -> list[dict]:
        query = self.db.query(GraphEdge).filter((GraphEdge.source_id == node_id) | (GraphEdge.target_id == node_id))
        if relation:
            query = query.filter(GraphEdge.relation == relation)
        rows = query.limit(min(max(limit, 1), 50)).all()
        return [{"id": row.id, "source_id": row.source_id, "target_id": row.target_id, "relation": row.relation, "review_status": row.review_status} for row in rows]
