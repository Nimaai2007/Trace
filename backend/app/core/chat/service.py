import re
import logging
from datetime import datetime, timezone
from sqlalchemy.orm import Session
from app.core.models import ChatSession, ChatMessage, Document
from app.core.analysis import retrieve
from app.core.chat.tokenizer import normalize
from app.core.chat.router import route
from app.core.chat.replies import reply
from app.core.chat.cache import corpus_version, cache_key, get_cached, put_cached
from app.core.chat.tools import Tools
from app.core.chat.agent import answer
from app.core.config import settings

log = logging.getLogger("trace")

SCOPE_REPLY = "I can only answer questions about TRACE and the documents in this workspace. Ask about an obligation, deadline, clause, finding or document."


def utcnow():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def vocabulary(db: Session) -> set[str]:
    words = set()
    for document in db.query(Document).all():
        for text in [document.title, document.filename]:
            words.update(re.findall(r"[A-Za-z][A-Za-z0-9_-]{2,}", text.lower()))
    return words


def responder(type_: str, label: str, model: str | None = None, reason: str | None = None) -> dict:
    return {"type": type_, "label": label, "model": model, "reason": reason}


def citations_for(answer_text: str, evidence: list[dict]) -> list[dict]:
    cited_numbers = [int(value) for value in re.findall(r"\[([1-9]\d*)\]", answer_text)]
    unique = []
    for number in cited_numbers:
        if number <= len(evidence) and number not in unique:
            unique.append(number)
    if not unique:
        return []
    renumber = {old: new for new, old in enumerate(unique, 1)}
    answer_text = re.sub(r"\[(\d+)\]", lambda match: f"[{renumber[int(match.group(1))]}]" if int(match.group(1)) in renumber else "", answer_text)
    return answer_text, [{
        "source_id": evidence[number - 1]["id"],
        "document_id": evidence[number - 1].get("document_id"),
        "document": evidence[number - 1]["document"],
        "filename": evidence[number - 1]["filename"],
        "section": evidence[number - 1]["section"],
        "page": evidence[number - 1].get("page"),
        "excerpt": re.sub(r"\[PAGE:\d+\]\s*", "", evidence[number - 1].get("excerpt", "")),
        "kind": evidence[number - 1]["kind"],
    } for number in unique]


def offline_answer(question: str, evidence: list[dict], reason: str) -> str:
    if not evidence:
        return "I could not find supporting passages in the documents currently indexed. Upload the relevant agreement, policy or regulation, or try a more specific term. I will not infer an obligation without source evidence."
    answer_text = "Based on the most relevant passages retrieved from your documents:\n\n"
    for index, record in enumerate(evidence[:5], 1):
        answer_text += f"**{index}. {record['document']} - {record['section']}**\n> {record['excerpt'][:520]}\n\n"
    answer_text += "This offline evidence response is not unrestricted reasoning. Verify applicability and qualified review of legal consequences."
    return answer_text


async def process_message(db: Session, user_id: str, message: str, session_id: str | None, document_id: str | None) -> dict:
    session = None
    if session_id:
        session = db.query(ChatSession).filter(ChatSession.id == session_id, ChatSession.user_id == user_id).first()
        if not session:
            raise LookupError("Chat not found")
    else:
        session = ChatSession(user_id=user_id, title=message.strip()[:80] or "New chat")
        db.add(session)
        db.flush()

    history_rows = db.query(ChatMessage).filter(ChatMessage.session_id == session.id).order_by(ChatMessage.created_at.asc()).all()
    route_result = route(message, vocabulary(db), history_rows)
    intent = route_result["intent"]
    log.info("chat_intent intent=%s confidence=%.3f reason=%s", intent, route_result["confidence"], route_result["reason"])

    if intent in {"greeting", "thanks", "farewell", "acknowledgement", "identity", "capabilities", "help"} or intent.startswith("off_topic_"):
        variant_history = {}
        for prior in reversed(history_rows):
            if prior.role == "assistant" and prior.intent == intent:
                variant_history[intent] = prior.content
                break
        text, variant_id = reply(intent, history_rows, variant_history)
        if not text:
            text = SCOPE_REPLY
            variant_id = "scope"
        row = responder("quick", "Quick reply", reason=route_result["reason"]) if intent != "off_topic_general" and not intent.startswith("off_topic") else responder("scope", "Scope filter", reason=route_result["reason"])
        if intent in {"greeting", "thanks", "farewell", "acknowledgement", "identity", "capabilities", "help"}:
            row = responder("quick", "Quick reply", reason=route_result["reason"])
    else:
        evidence, _ = retrieve(db, message, document_id)
        corpus = corpus_version(db)
        if intent == "trace_query":
            key = cache_key(normalize(message), document_id, corpus)
            cached = get_cached(db, key)
            if cached:
                cached.hit_count = (cached.hit_count or 0) + 1
                cached.last_hit_at = utcnow()
                db.commit()
                text = cached.answer
                cited = cached.citations
                row = responder("cache", "Cache", cached.model, "First answered by " + cached.model)
                variant_id = None
            else:
                text, _evidence, fallback_reason = await answer(
                    message,
                    evidence,
                    None,
                    Tools(db, document_id),
                )
                if text == "OUT_OF_SCOPE":
                    text = SCOPE_REPLY
                    row = responder("scope", "Scope filter", reason="Model classified the question as outside TRACE")
                    variant_id = None
                    fallback_reason = None
                elif text:
                    converted = citations_for(text, evidence)
                    if isinstance(converted, tuple):
                        text, cited = converted
                    else:
                        cited = converted
                    if not cited:
                        cited = [{
                            "source_id": record["id"], "document_id": record.get("document_id"), "document": record["document"],
                            "filename": record["filename"], "section": record["section"], "page": record.get("page"),
                            "excerpt": re.sub(r"\[PAGE:\d+\]\s*", "", record.get("excerpt", "")), "kind": record["kind"],
                        } for record in evidence[:6]]
                    put_cached(db, key, message, document_id, corpus, text, cited)
                    row = responder("model", settings.LLM_MODEL, settings.LLM_MODEL)
                    variant_id = None
                else:
                    text = offline_answer(message, evidence, fallback_reason or "LLM unavailable")
                    cited = [{
                        "source_id": record["id"], "document_id": record.get("document_id"), "document": record["document"],
                        "filename": record["filename"], "section": record["section"], "page": record.get("page"),
                        "excerpt": re.sub(r"\[PAGE:\d+\]\s*", "", record.get("excerpt", "")), "kind": record["kind"],
                    } for record in evidence[:6]]
                    row = responder("offline", "Offline evidence engine", reason=fallback_reason or "LLM unavailable")
                    variant_id = None
        else:
            history = [{"role": m.role, "content": m.content} for m in history_rows[-6:] if m.role in {"user", "assistant"}]
            text, _evidence, fallback_reason = await answer(message, evidence, history, Tools(db, document_id))
            if text == "OUT_OF_SCOPE":
                text = SCOPE_REPLY
                cited = []
                row = responder("scope", "Scope filter", reason="Model classified the question as outside TRACE")
            elif text:
                converted = citations_for(text, evidence)
                if isinstance(converted, tuple):
                    text, cited = converted
                else:
                    cited = converted
                row = responder("model", settings.LLM_MODEL, settings.LLM_MODEL)
            else:
                text = offline_answer(message, evidence, fallback_reason or "LLM unavailable")
                cited = [{
                    "source_id": record["id"], "document_id": record.get("document_id"), "document": record["document"],
                    "filename": record["filename"], "section": record["section"], "page": record.get("page"),
                    "excerpt": re.sub(r"\[PAGE:\d+\]\s*", "", record.get("excerpt", "")), "kind": record["kind"],
                } for record in evidence[:6]]
                row = responder("offline", "Offline evidence engine", reason=fallback_reason or "LLM unavailable")
            variant_id = None

    if intent in {"greeting", "thanks", "farewell", "acknowledgement", "identity", "capabilities", "help"} or intent.startswith("off_topic"):
        cited = []

    user_message = ChatMessage(session_id=session.id, user_id=user_id, role="user", content=message, citations=[], intent=intent)
    assistant_message = ChatMessage(
        session_id=session.id,
        user_id=user_id,
        role="assistant",
        content=text,
        citations=cited,
        intent=intent,
        responder=row["type"],
        model=row.get("model"),
        variant_id=variant_id,
        fallback_reason=row.get("reason") if row["type"] in {"offline", "scope"} else None,
    )
    db.add(user_message)
    db.add(assistant_message)
    if session.title == "New chat" and len(history_rows) == 0:
        session.title = message.strip()[:80]
    session.updated_at = utcnow()
    db.commit()

    return {
        "response": text,
        "citations": cited,
        "provider": row["type"],
        "evidence_count": len(cited),
        "graph_context_used": any(citation.get("kind") == "graph_relationship" for citation in cited),
        "limitations": [] if row["type"] not in {"offline"} else ["Offline evidence synthesis is not unrestricted natural-language reasoning.", "Legal applicability and consequences require source verification and qualified review."],
        "session_id": session.id,
        "message_id": assistant_message.id,
        "responder": row,
    }
