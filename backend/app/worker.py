"""Standalone SQS background worker for TRACE document processing.

Run with:
    python -m app.worker

Failed jobs remain unacknowledged so SQS retries them and eventually routes
poison messages to the configured Dead-Letter Queue (DLQ).
"""
from __future__ import annotations

import json
import logging
import signal
import sys
import time

from app.core.aws import delete_job_message, load_secrets_from_aws, queue_enabled, receive_document_jobs
from app.core.db import Base, SessionLocal, engine
from app.core.pipeline import process_document_by_id

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("trace.worker")

_running = True


def _stop_handler(_signum, _frame):
    global _running
    log.info("Shutdown signal received; stopping worker loop")
    _running = False


def run_once() -> int:
    """Process one batch of SQS messages. Returns count of processed messages."""
    messages = receive_document_jobs(max_messages=5)
    processed = 0
    for message in messages:
        receipt = message.get("ReceiptHandle")
        body_raw = message.get("Body") or "{}"
        try:
            body = json.loads(body_raw)
            document_id = body["document_id"]
        except Exception:
            log.exception("Invalid SQS message payload: %s", body_raw)
            if receipt:
                delete_job_message(receipt)
            continue

        db = SessionLocal()
        try:
            result = process_document_by_id(db, document_id)
            log.info("Processed document %s (%s)", document_id, result.get("status"))
            if receipt:
                delete_job_message(receipt)
            processed += 1
        except Exception:
            log.exception("Failed processing document %s; leaving message for retry/DLQ", document_id)
        finally:
            db.close()
    return processed


def main() -> None:
    signal.signal(signal.SIGTERM, _stop_handler)
    signal.signal(signal.SIGINT, _stop_handler)

    load_secrets_from_aws()
    Base.metadata.create_all(bind=engine)

    if not queue_enabled():
        log.error("SQS_QUEUE_URL is not configured; worker cannot start.")
        sys.exit(1)

    log.info("TRACE SQS worker started")
    while _running:
        try:
            run_once()
        except Exception:
            log.exception("Worker poll error; sleeping briefly before retry")
            time.sleep(2)


if __name__ == "__main__":
    main()
