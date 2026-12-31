from contextlib import asynccontextmanager
import logging
import time
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.exc import OperationalError
from app.core.config import settings
from app.core.db import Base, engine, SessionLocal
from app.core.models import User, ChatSession, ChatMessage
from app.core.security import hash_password, verify_password
from app.core.api import router
from app.core.graph import close_graph

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("trace")

@asynccontextmanager
async def lifespan(app: FastAPI):
    for attempt in range(3):
        try:
            Base.metadata.create_all(bind=engine)
            break
        except OperationalError as exc:
            message = str(exc)
            if "password authentication failed" in message.lower():
                raise SystemExit(
                    "Postgres password authentication failed. The volume was probably initialized with a different password. See README Troubleshooting."
                )
            if attempt == 2:
                raise RuntimeError("Could not connect to Postgres after 3 attempts.") from exc
            time.sleep(2)
    db = SessionLocal()
    try:
        existing = db.query(User).filter(User.email == settings.ADMIN_EMAIL.lower()).first()
        if not existing:
            if len(settings.ADMIN_PASSWORD) < 12:
                raise RuntimeError("ADMIN_PASSWORD must contain at least 12 characters")
            db.add(User(email=settings.ADMIN_EMAIL.lower(), full_name=settings.ADMIN_NAME, password_hash=hash_password(settings.ADMIN_PASSWORD), role="ADMIN", active=True))
            db.commit()
            log.info("Initial local administrator account created")
            existing = db.query(User).filter(User.email == settings.ADMIN_EMAIL.lower()).first()
        if existing and not verify_password(settings.ADMIN_PASSWORD, existing.password_hash):
            if len(settings.ADMIN_PASSWORD) < 12:
                raise RuntimeError("ADMIN_PASSWORD must contain at least 12 characters")
            existing.password_hash = hash_password(settings.ADMIN_PASSWORD)
            db.commit()
            log.info("Local administrator password updated from environment configuration")

        # Idempotent schema bridge for installations created before chat tables/columns existed.
        from sqlalchemy import inspect, text
        inspector = inspect(engine)
        if "trace_chat_messages" in inspector.get_table_names():
            columns = {column["name"] for column in inspector.get_columns("trace_chat_messages")}
            with engine.begin() as connection:
                for name, definition in {
                    "session_id": "VARCHAR(36)",
                    "user_id": "VARCHAR(36)",
                    "intent": "VARCHAR(40)",
                    "responder": "VARCHAR(40)",
                    "model": "VARCHAR(100)",
                    "variant_id": "VARCHAR(100)",
                    "fallback_reason": "TEXT",
                }.items():
                    if name not in columns:
                        connection.execute(text(f"ALTER TABLE trace_chat_messages ADD COLUMN {name} {definition}"))

        if existing:
            legacy = db.query(ChatMessage).filter(ChatMessage.session_id.is_(None)).all()
            if legacy:
                earlier = db.query(ChatSession).filter(
                    ChatSession.user_id == existing.id,
                    ChatSession.title == "Earlier chat",
                ).first()
                if not earlier:
                    earlier = ChatSession(user_id=existing.id, title="Earlier chat")
                    db.add(earlier)
                    db.flush()
                for message in legacy:
                    message.session_id = earlier.id
                    message.user_id = existing.id
                db.commit()
    finally:
        db.close()
    yield
    close_graph()
    engine.dispose()

app = FastAPI(title="TRACE", description="Traceable Reasoning & Compliance Engine", version="2.0.0", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=settings.allowed_origins, allow_credentials=True, allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"], allow_headers=["Authorization", "Content-Type"])
app.include_router(router, prefix="/api/v1")

@app.get("/health")
def health(): return {"status": "healthy", "application": "TRACE", "version": "2.0.0"}
