import hashlib
import re
from sqlalchemy.orm import Session
from app.core.models import Document, Finding, GraphEdge, ResponseCache
from app.core.chat.tokenizer import normalize
from app.core.config import settings

PROMPT_VERSION = "v1"


def corpus_version(db: Session) -> str:
    parts = []
    for document in db.query(Document).order_by(Document.id).all():
        parts.append(f"D:{document.id}:{document.sha256}:{document.status}")
    for finding in db.query(Finding).order_by(Finding.id).all():
        parts.append(f"F:{finding.id}:{finding.status}")
    for edge in db.query(GraphEdge).order_by(GraphEdge.id).all():
        parts.append(f"E:{edge.id}:{edge.review_status}")
    raw = "|".join(parts).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def cache_key(normalized_prompt: str, document_id: str | None, corpus: str) -> str:
    raw = "\n".join([normalize(normalized_prompt), document_id or "*", corpus, settings.LLM_MODEL, PROMPT_VERSION])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def get_cached(db: Session, key: str) -> ResponseCache | None:
    return db.get(ResponseCache, key)


def put_cached(db: Session, key: str, prompt: str, document_id: str | None, corpus: str, answer: str, citations: list[dict]):
    existing = db.get(ResponseCache, key)
    if existing:
        return existing
    row = ResponseCache(
        key=key,
        prompt=normalize(prompt),
        document_id=document_id or "*",
        corpus_version=corpus,
        model=settings.LLM_MODEL,
        answer=answer,
        citations=citations,
    )
    db.add(row)
    return row
