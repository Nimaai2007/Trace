"""Optional AWS adapters with automatic local fallbacks.

Each adapter lazily imports boto3 and only activates when the corresponding
environment configuration is present. When unconfigured (e.g. local dev),
the backend continues to operate using local disk, inline execution,
Tesseract fallback, BM25/local evidence synthesis, and no-op alerts.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
from pathlib import Path
from typing import Any

from app.core.config import settings

log = logging.getLogger("trace.aws")

SEVERITY_RANK = {
    "CRITICAL": 4,
    "HIGH": 3,
    "MEDIUM": 2,
    "REVIEW": 1,
    "LOW": 0,
}


def _boto3_client(service_name: str):
    """Create a boto3 client using the configured AWS region and IAM role/env chain."""
    import boto3  # type: ignore

    return boto3.client(service_name, region_name=settings.AWS_REGION)


# ---------------------------------------------------------------------------
# Secrets Manager
# ---------------------------------------------------------------------------
def load_secrets_from_aws() -> dict[str, Any]:
    """Load JSON secrets from AWS Secrets Manager into settings when configured.

    Intended to run once at API/worker startup before database initialization.
    Existing explicit environment variables are preserved unless empty.
    """
    secret_id = settings.AWS_SECRETS_MANAGER_SECRET_ID.strip()
    if not secret_id:
        return {"loaded": False, "source": "env"}

    try:
        client = _boto3_client("secretsmanager")
        response = client.get_secret_value(SecretId=secret_id)
        secret_string = response.get("SecretString") or "{}"
        payload = json.loads(secret_string)
        applied = 0
        for key, value in payload.items():
            if not hasattr(settings, key):
                continue
            current = os.environ.get(key)
            if current is None or current == "":
                os.environ[key] = str(value)
                setattr(settings, key, value)
                applied += 1
        log.info("Loaded %d secret(s) from AWS Secrets Manager", applied)
        return {"loaded": True, "source": "aws-secrets-manager", "applied": applied}
    except Exception as exc:
        log.warning("Secrets Manager unavailable; continuing with environment variables: %s", exc)
        return {"loaded": False, "source": "env-fallback", "error": str(exc)}


# ---------------------------------------------------------------------------
# S3 storage (with local disk fallback)
# ---------------------------------------------------------------------------
class LocalStorage:
    """Local filesystem storage used when S3_BUCKET is not configured."""

    backend_name = "local-disk"

    def build_key(self, doc_id: str, filename: str) -> str:
        safe = re.sub(r"[^A-Za-z0-9._-]", "_", Path(filename).name)[:180]
        return f"{doc_id}_{safe}"

    def put_bytes(self, key: str, data: bytes, content_type: str | None = None, metadata: dict[str, str] | None = None) -> str:
        os.makedirs(settings.UPLOAD_DIR, exist_ok=True)
        path = Path(settings.UPLOAD_DIR) / Path(key).name
        path.write_bytes(data)
        return str(path)

    def get_bytes(self, key_or_path: str) -> bytes:
        path = Path(key_or_path)
        if not path.exists():
            path = Path(settings.UPLOAD_DIR) / Path(key_or_path).name
        return path.read_bytes()

    def delete(self, key_or_path: str) -> None:
        for candidate in (Path(key_or_path), Path(settings.UPLOAD_DIR) / Path(key_or_path).name):
            try:
                candidate.unlink(missing_ok=True)
            except OSError:
                pass

    def create_presigned_upload_url(self, key: str, content_type: str, expires_in: int | None = None) -> dict[str, Any]:
        return {
            "mode": "direct-api-upload",
            "key": key,
            "upload_url": None,
            "expires_in": expires_in or settings.S3_PRESIGN_EXPIRES_SECONDS,
            "headers": {"Content-Type": content_type},
        }


class S3Storage:
    """Amazon S3 document store with presigned PUT upload URLs."""

    backend_name = "s3"

    def __init__(self, bucket: str, prefix: str = "uploads"):
        self.bucket = bucket
        self.prefix = prefix.strip("/")

    def build_key(self, doc_id: str, filename: str) -> str:
        safe = re.sub(r"[^A-Za-z0-9._-]", "_", Path(filename).name)[:180]
        return f"{self.prefix}/{doc_id}/{safe}" if self.prefix else f"{doc_id}/{safe}"

    def put_bytes(self, key: str, data: bytes, content_type: str | None = None, metadata: dict[str, str] | None = None) -> str:
        client = _boto3_client("s3")
        extra: dict[str, Any] = {}
        if content_type:
            extra["ContentType"] = content_type
        if metadata:
            extra["Metadata"] = {k: str(v) for k, v in metadata.items()}
        client.put_object(Bucket=self.bucket, Key=key, Body=data, **extra)
        return f"s3://{self.bucket}/{key}"

    def get_bytes(self, key_or_uri: str) -> bytes:
        key = key_or_uri
        prefix = f"s3://{self.bucket}/"
        if key.startswith(prefix):
            key = key[len(prefix):]
        client = _boto3_client("s3")
        response = client.get_object(Bucket=self.bucket, Key=key)
        return response["Body"].read()

    def delete(self, key_or_uri: str) -> None:
        key = key_or_uri
        prefix = f"s3://{self.bucket}/"
        if key.startswith(prefix):
            key = key[len(prefix):]
        try:
            _boto3_client("s3").delete_object(Bucket=self.bucket, Key=key)
        except Exception as exc:
            log.warning("Failed to delete S3 object %s: %s", key, exc)

    def create_presigned_upload_url(self, key: str, content_type: str, expires_in: int | None = None) -> dict[str, Any]:
        ttl = expires_in or settings.S3_PRESIGN_EXPIRES_SECONDS
        client = _boto3_client("s3")
        url = client.generate_presigned_url(
            ClientMethod="put_object",
            Params={"Bucket": self.bucket, "Key": key, "ContentType": content_type},
            ExpiresIn=ttl,
        )
        return {
            "mode": "s3-presigned-put",
            "bucket": self.bucket,
            "key": key,
            "upload_url": url,
            "expires_in": ttl,
            "headers": {"Content-Type": content_type},
        }


def get_storage() -> S3Storage | LocalStorage:
    bucket = settings.S3_BUCKET.strip()
    if bucket:
        return S3Storage(bucket=bucket, prefix=settings.S3_PREFIX)
    return LocalStorage()


# ---------------------------------------------------------------------------
# Textract OCR (scanned pages only)
# ---------------------------------------------------------------------------
def _textract_blocks_to_text(blocks: list[dict[str, Any]]) -> str:
    """Convert Textract LINE/TABLE blocks into reading-order plain text."""
    lines = [b.get("Text", "").strip() for b in blocks if b.get("BlockType") == "LINE" and b.get("Text")]
    return "\n".join(lines).strip()


def extract_scanned_page_text(image_bytes: bytes) -> str | None:
    """Run Amazon Textract OCR on a single rendered scanned PDF page image.

    Returns None when Textract is disabled or unavailable so callers can
    gracefully fall back to local pytesseract OCR.
    """
    if not settings.USE_TEXTRACT:
        return None
    try:
        client = _boto3_client("textract")
        if settings.TEXTRACT_USE_TABLES:
            response = client.analyze_document(
                Document={"Bytes": image_bytes},
                FeatureTypes=["TABLES", "FORMS"],
            )
        else:
            response = client.detect_document_text(Document={"Bytes": image_bytes})
        text = _textract_blocks_to_text(response.get("Blocks", []))
        return text or None
    except Exception as exc:
        log.warning("Textract OCR failed; falling back to local OCR: %s", exc)
        return None


# ---------------------------------------------------------------------------
# SQS (+ DLQ) job queue
# ---------------------------------------------------------------------------
def queue_enabled() -> bool:
    return bool(settings.SQS_QUEUE_URL.strip())


def enqueue_document_job(payload: dict[str, Any]) -> str | None:
    """Push a document-processing job onto SQS.

    Returns the SQS MessageId when queued, or None when running inline locally.
    """
    queue_url = settings.SQS_QUEUE_URL.strip()
    if not queue_url:
        return None
    client = _boto3_client("sqs")
    response = client.send_message(
        QueueUrl=queue_url,
        MessageBody=json.dumps(payload),
        MessageAttributes={
            "event_type": {"DataType": "String", "StringValue": "DOCUMENT_INGEST"},
        },
    )
    return response.get("MessageId")


def receive_document_jobs(max_messages: int = 5) -> list[dict[str, Any]]:
    queue_url = settings.SQS_QUEUE_URL.strip()
    if not queue_url:
        return []
    client = _boto3_client("sqs")
    response = client.receive_message(
        QueueUrl=queue_url,
        MaxNumberOfMessages=max(1, min(max_messages, 10)),
        WaitTimeSeconds=settings.SQS_WAIT_TIME_SECONDS,
        VisibilityTimeout=settings.SQS_VISIBILITY_TIMEOUT,
        MessageAttributeNames=["All"],
    )
    return response.get("Messages", [])


def delete_job_message(receipt_handle: str) -> None:
    queue_url = settings.SQS_QUEUE_URL.strip()
    if not queue_url:
        return
    _boto3_client("sqs").delete_message(QueueUrl=queue_url, ReceiptHandle=receipt_handle)


# ---------------------------------------------------------------------------
# Bedrock (Nova / Converse LLM + Titan Embeddings V2)
# ---------------------------------------------------------------------------
def bedrock_enabled() -> bool:
    return bool(settings.USE_BEDROCK and settings.BEDROCK_MODEL_ID.strip())


def generate_bedrock_answer(question: str, evidence: list[dict[str, Any]]) -> str | None:
    """Call Amazon Bedrock Converse API with grounded evidence passages."""
    if not bedrock_enabled() or not evidence:
        return None
    context = "\n\n".join(
        f"[{e['document']} | {e['section']} | page {e.get('page') or 'n/a'}]\n{e.get('title', '')}\n{e['excerpt']}"
        for e in evidence[:12]
    )
    system_prompt = (
        "You are TRACE, a document-grounded enterprise compliance assistant. Answer only from supplied evidence. "
        "Distinguish explicit text from inference, identify missing facts, do not invent laws or penalties, and cite "
        "sources by document and section. If evidence is insufficient, say so. This is not a substitute for legal counsel."
    )
    try:
        client = _boto3_client("bedrock-runtime")
        response = client.converse(
            modelId=settings.BEDROCK_MODEL_ID,
            system=[{"text": system_prompt}],
            messages=[{"role": "user", "content": [{"text": f"Question: {question}\n\nEvidence:\n{context}"}]}],
            inferenceConfig={"temperature": 0.1, "maxTokens": 1024},
        )
        blocks = response.get("output", {}).get("message", {}).get("content", [])
        text = "\n".join(b.get("text", "") for b in blocks if "text" in b).strip()
        return text or None
    except Exception as exc:
        log.warning("Bedrock Converse call failed; falling back: %s", exc)
        return None


def embed_text_bedrock(text: str) -> list[float] | None:
    """Generate a normalized embedding vector using Titan Embeddings V2 on Bedrock."""
    if not settings.USE_BEDROCK or not settings.BEDROCK_EMBEDDING_MODEL_ID.strip():
        return None
    cleaned = (text or "").strip()[:8000]
    if not cleaned:
        return None
    try:
        client = _boto3_client("bedrock-runtime")
        body = json.dumps({
            "inputText": cleaned,
            "dimensions": settings.BEDROCK_EMBEDDING_DIM,
            "normalize": True,
        })
        response = client.invoke_model(
            modelId=settings.BEDROCK_EMBEDDING_MODEL_ID,
            body=body,
            contentType="application/json",
            accept="application/json",
        )
        payload = json.loads(response["body"].read())
        vector = payload.get("embedding")
        if isinstance(vector, list) and vector:
            return [float(x) for x in vector]
        return None
    except Exception as exc:
        log.warning("Bedrock embedding call failed; continuing without vector: %s", exc)
        return None


def cosine_similarity(left: list[float] | None, right: list[float] | None) -> float:
    if not left or not right or len(left) != len(right):
        return 0.0
    dot = sum(a * b for a, b in zip(left, right))
    norm_l = math.sqrt(sum(a * a for a in left))
    norm_r = math.sqrt(sum(b * b for b in right))
    if norm_l == 0.0 or norm_r == 0.0:
        return 0.0
    return max(0.0, dot / (norm_l * norm_r))


# ---------------------------------------------------------------------------
# SNS alerting (CRITICAL / HIGH conflicts only)
# ---------------------------------------------------------------------------
def should_alert_severity(severity: str, min_severity: str | None = None) -> bool:
    threshold = (min_severity or settings.SNS_MIN_SEVERITY or "HIGH").upper()
    return SEVERITY_RANK.get(severity.upper(), 0) >= SEVERITY_RANK.get(threshold, 3)


def publish_finding_alert(finding: Any) -> bool:
    """Publish a concise email/SMS-ready SNS notification for high-severity findings."""
    topic_arn = settings.SNS_TOPIC_ARN.strip()
    if not topic_arn or getattr(finding, "alert_sent", False):
        return False
    severity = (getattr(finding, "severity", "") or "").upper()
    if not should_alert_severity(severity):
        return False

    title = getattr(finding, "title", "TRACE Compliance Finding")
    finding_id = getattr(finding, "id", "")
    description = getattr(finding, "description", "")
    subject = f"[TRACE {severity}] {title}"[:100]
    message = (
        f"TRACE detected a {severity} compliance finding requiring review.\n\n"
        f"Finding ID: {finding_id}\n"
        f"Title: {title}\n"
        f"Details: {description}\n"
    )
    try:
        _boto3_client("sns").publish(
            TopicArn=topic_arn,
            Subject=subject,
            Message=message,
            MessageAttributes={
                "severity": {"DataType": "String", "StringValue": severity},
                "finding_id": {"DataType": "String", "StringValue": str(finding_id)},
            },
        )
        return True
    except Exception as exc:
        log.warning("SNS alert publish failed for finding %s: %s", finding_id, exc)
        return False
