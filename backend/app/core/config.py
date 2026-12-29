import os
from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_SECRET_KEY = "CHANGE_ME_TO_A_LONG_RANDOM_SECRET_BEFORE_DEPLOYMENT"
COMPOSE_SECRET_KEY = "replace-this-secret-with-a-long-random-value-before-deployment"
DEFAULT_ADMIN_PASSWORD = "ChangeThisPassword123!"
DEFAULT_ALLOWED_ORIGINS = "http://localhost:3000,http://127.0.0.1:3000"


class Settings(BaseSettings):
    DATABASE_URL: str = "postgresql+psycopg://trace:trace_local_password@postgres:5432/trace"
    SECRET_KEY: str = DEFAULT_SECRET_KEY
    ACCESS_TOKEN_MINUTES: int = 720
    ADMIN_EMAIL: str = "admin@trace.com"
    ADMIN_PASSWORD: str = DEFAULT_ADMIN_PASSWORD
    ADMIN_NAME: str = "TRACE Administrator"
    ALLOWED_ORIGINS: str = DEFAULT_ALLOWED_ORIGINS
    UPLOAD_DIR: str = "/data/uploads"
    MAX_UPLOAD_MB: int = 50
    NEO4J_URI: str = ""
    NEO4J_USER: str = "neo4j"
    NEO4J_PASSWORD: str = "trace_graph_password"
    NEO4J_DATABASE: str = "neo4j"
    LLM_API_KEY: str = ""
    LLM_BASE_URL: str = "https://generativelanguage.googleapis.com/v1beta/openai/"
    LLM_MODEL: str = "gemini-3.8-flash"
    LLM_TIMEOUT_SECONDS: int = 45
    APP_ENV: str = "development"
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @field_validator("DATABASE_URL", mode="before")
    @classmethod
    def normalize_database_url(cls, value: str) -> str:
        if not isinstance(value, str):
            return value
        url = value.strip()
        if url.startswith("postgres://"):
            return "postgresql+psycopg://" + url[len("postgres://"):]
        if url.startswith("postgresql://"):
            return "postgresql+psycopg://" + url[len("postgresql://"):]
        return url

    @model_validator(mode="after")
    def validate_production_secrets(self) -> "Settings":
        production = self.APP_ENV.strip().lower() == "production" or bool(os.environ.get("RENDER"))
        if production:
            if not self.SECRET_KEY.strip() or self.SECRET_KEY in {DEFAULT_SECRET_KEY, COMPOSE_SECRET_KEY}:
                raise ValueError("SECRET_KEY must be set to a non-default value in production")
            if not self.ADMIN_PASSWORD.strip() or self.ADMIN_PASSWORD == DEFAULT_ADMIN_PASSWORD:
                raise ValueError("ADMIN_PASSWORD must be set to a non-default value in production")
        return self

    @property
    def allowed_origins(self) -> list[str]:
        return [
            origin.strip().rstrip("/")
            for origin in self.ALLOWED_ORIGINS.split(",")
            if origin.strip()
        ]


settings = Settings()

