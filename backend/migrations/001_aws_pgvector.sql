-- Optional AWS RDS PostgreSQL + pgvector migration for TRACE v2
-- Run after creating the base SQLAlchemy tables when ENABLE_PGVECTOR=true.

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE trace_documents
  ADD COLUMN IF NOT EXISTS s3_key TEXT,
  ADD COLUMN IF NOT EXISTS job_id VARCHAR(120);

ALTER TABLE trace_chunks
  ADD COLUMN IF NOT EXISTS embedding_json JSONB,
  ADD COLUMN IF NOT EXISTS embedding vector(1024);

ALTER TABLE trace_obligations
  ADD COLUMN IF NOT EXISTS embedding_json JSONB,
  ADD COLUMN IF NOT EXISTS embedding vector(1024);

ALTER TABLE trace_findings
  ADD COLUMN IF NOT EXISTS alert_sent BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS ix_trace_chunks_embedding_hnsw
  ON trace_chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS ix_trace_obligations_embedding_hnsw
  ON trace_obligations USING hnsw (embedding vector_cosine_ops);
