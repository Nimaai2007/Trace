from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    # Core database & auth
    DATABASE_URL: str = "postgresql+psycopg://trace:trace_local_password@postgres:5432/trace"
    SECRET_KEY: str = "CHANGE_ME_TO_A_LONG_RANDOM_SECRET_BEFORE_DEPLOYMENT"
    ACCESS_TOKEN_MINUTES: int = 720
    ADMIN_EMAIL: str = "admin@trace.local"
    ADMIN_PASSWORD: str = "ChangeThisPassword123!"
    ADMIN_NAME: str = "TRACE Administrator"
    UPLOAD_DIR: str = "/data/uploads"
    MAX_UPLOAD_MB: int = 50

    # Graph mirror / optional Neo4j
    NEO4J_URI: str = "bolt://neo4j:7687"
    NEO4J_USER: str = "neo4j"
    NEO4J_PASSWORD: str = "trace_graph_password"
    NEO4J_DATABASE: str = "neo4j"

    # OpenAI-compatible LLM fallback
    LLM_API_KEY: str = ""
    LLM_BASE_URL: str = "https://api.openai.com/v1"
    LLM_MODEL: str = "gpt-4o-mini"
    LLM_TIMEOUT_SECONDS: int = 45

    # AWS core & Secrets Manager
    AWS_REGION: str = "us-east-1"
    AWS_SECRETS_MANAGER_SECRET_ID: str = ""

    # S3 document storage & presigned uploads
    S3_BUCKET: str = ""
    S3_PREFIX: str = "uploads"
    S3_PRESIGN_EXPIRES_SECONDS: int = 900

    # Textract OCR (scanned pages only)
    USE_TEXTRACT: bool = False
    TEXTRACT_USE_TABLES: bool = True

    # SQS (+ DLQ) async processing
    SQS_QUEUE_URL: str = ""
    SQS_DLQ_URL: str = ""
    SQS_VISIBILITY_TIMEOUT: int = 300
    SQS_WAIT_TIME_SECONDS: int = 10

    # Bedrock (LLM + Titan Embeddings V2)
    USE_BEDROCK: bool = False
    BEDROCK_MODEL_ID: str = "amazon.nova-lite-v1:0"
    BEDROCK_EMBEDDING_MODEL_ID: str = "amazon.titan-embed-text-v2:0"
    BEDROCK_EMBEDDING_DIM: int = 1024
    HYBRID_VECTOR_WEIGHT: float = 0.55

    # pgvector semantic search (RDS PostgreSQL)
    ENABLE_PGVECTOR: bool = False

    # SNS alerting for high/critical conflicts
    SNS_TOPIC_ARN: str = ""
    SNS_MIN_SEVERITY: str = "HIGH"

    APP_ENV: str = "development"
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")


settings = Settings()
