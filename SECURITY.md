# Security Policy

TRACE processes contracts, policies and other documents that may be confidential. This page explains how to report a vulnerability, how the project protects data, and what it does not do yet.

## Supported versions

| Version | Security fixes |
|---|---|
| Latest commit on `main` | Yes |
| Older commits, forks and archives | No |

Please reproduce the issue on the latest commit before reporting it.

## Reporting a vulnerability

**Do not put vulnerability details in a public issue, pull request or discussion.**

Report privately using [Report a vulnerability](https://github.com/Nimaai2007/Trace/security/advisories/new) (also under the repository's **Security** tab). If the form is unavailable, open an issue that only asks for a private contact, with no details.

Please include:

- The affected commit, file or endpoint
- How you ran TRACE (Docker Compose, Render and Vercel, or local), with secrets removed
- Steps to reproduce, or a proof of concept
- What an attacker could gain
- A suggested fix, if you have one

Use fictional data such as `samples/test-pack/`. Never send real documents, passwords, tokens or API keys.

### What to expect

| Step | Target |
|---|---|
| Acknowledgement | Within 7 days |
| Initial assessment | Within 14 days |
| Progress updates | At least every 30 days until resolved |

TRACE has a single maintainer, so these are targets rather than guarantees. Please allow up to 90 days before public disclosure. Reporters are credited in the advisory unless they prefer not to be. There is no paid bug bounty.

## Scope and research rules

**In scope:** code and configuration in this repository, including the FastAPI backend, Next.js frontend, Dockerfiles, Compose and deployment files. A vulnerable dependency is in scope if you can show how it affects TRACE.

**Out of scope:**

- Any hosted instance, including demos. Test on your own copy.
- Flaws in third-party services themselves. Report those to the vendor.
- Denial-of-service or load testing, social engineering and physical attacks
- Scanner output with no demonstrated impact
- Items under [Known limitations](#known-limitations), unless you show impact beyond what is described

If you follow these rules, act in good faith, avoid other people's data and give the maintainer time to fix the issue, the maintainer will treat your research as authorised and will not pursue action against you for it. This cannot authorise testing of third-party services.

## Security model

TRACE is a **single-workspace, self-hosted** application. Treat everyone who can sign in as fully trusted. It is not designed for multi-tenant use.

### Authentication

- Passwords are stored as salted scrypt hashes (N=16384, r=8, p=1).
- Sessions use HMAC-SHA256 signed bearer tokens that expire after `ACCESS_TOKEN_MINUTES` (default 720, or 12 hours).
- Application API routes require a valid token for an active user, except sign-in and health checks. FastAPI's documentation pages (`/docs`, `/redoc`, `/openapi.json`) are public.
- The administrator account is created on first start, with a password of at least 12 characters. Changing `ADMIN_PASSWORD` later does not update an existing account.
- With `APP_ENV=production`, or on Render, the backend refuses to start if `SECRET_KEY` or `ADMIN_PASSWORD` is empty or a known default. It does not measure their strength or check database passwords.

### Input handling

- Uploads are limited to PDF, DOCX, TXT, Markdown and HTML, by default 50 MB per file and 30 files per request.
- Filenames are sanitised and stored files are kept inside the upload directory.
- `script`, `style` and `noscript` elements are removed from HTML before text extraction.
- SQL access goes through the SQLAlchemy ORM. Neo4j values are passed as parameters, and relationship type names are checked against an allowed pattern.
- Browser access to the API is restricted by CORS to `ALLOWED_ORIGINS`.

## Data handling

TRACE stores original files (upload volume), extracted text, findings, chat history and cached answers (PostgreSQL), and a graph copy (Neo4j when enabled). The application does not encrypt data at rest, so use disk or provider encryption.

Deleting a document removes its file, extracted records, findings and graph entries. **It does not remove excerpts already saved in chat history or the response cache.** To remove them, delete the affected chats and clear the cache:

```sql
DELETE FROM trace_response_cache;
```

### External AI provider

TRACE runs offline by default. No document content is sent to an AI provider unless `LLM_API_KEY` is set.

When it is set, TRACE sends data to `LLM_BASE_URL` (Google Gemini by default). This can include your question, retrieved excerpts, up to six recent chat messages, and whatever the model requests through its read-only tools: document lists, passages, clauses, findings, graph links and up to 12,000 characters of a document per read.

- **Read your provider's data terms before using confidential documents.** The Gemini API Additional Terms of Service say that content sent on the unpaid tier may be used to improve Google's products and read by human reviewers, and tell users not to submit sensitive, confidential or personal information to it. Paid and some regional terms differ. Check the current version.
- Uploaded documents are untrusted input. Text inside them can try to manipulate the model (prompt injection). Verify answers against the cited sources.

## Deployment hardening checklist

Complete this before TRACE is reachable from another machine.

- [ ] Set a unique random `SECRET_KEY`, for example with `python -c "import secrets; print(secrets.token_urlsafe(48))"`.
- [ ] Set a strong `ADMIN_PASSWORD` **before the first start**. With Docker Compose, an empty value in `.env` falls back to a publicly known default.
- [ ] Set your own `POSTGRES_PASSWORD` and `NEO4J_PASSWORD` before the first start. Long random letters and digits avoid URL and shell quoting problems.
- [ ] Set `APP_ENV=production`.
- [ ] Set `ALLOWED_ORIGINS` to the exact frontend URL.
- [ ] Serve the frontend and backend over HTTPS. The Compose file does not provide TLS.
- [ ] Keep PostgreSQL and Neo4j private. Compose binds the backend and Neo4j to `127.0.0.1`, but the frontend port 3000 listens on all interfaces.
- [ ] Add rate limiting for sign-in and uploads at a reverse proxy, and restrict access to the API documentation pages.
- [ ] Keep `.env` out of Git and store production keys in your host's secret settings.
- [ ] Back up the volumes and protect the backups.
- [ ] Update dependencies and audit them: `pip-audit -r backend/requirements.txt`, and `npm audit` inside `frontend/`.

## Known limitations

- No roles or per-user document permissions
- No sign-in rate limiting or account lockout
- No multi-factor authentication
- The token is kept in browser `localStorage`. Signing out removes it from that browser only, with no server-side revocation. Changing `SECRET_KEY` signs everyone out.
- No security audit log
- No malware scanning or sandboxing of file parsers
- No custom security headers such as Content-Security-Policy
- Containers run as root
- No independent security audit has been carried out

## If a secret is exposed

Revoke and replace it immediately. Deleting it in a new commit is not enough, because it stays in Git history. Changing `SECRET_KEY` ends all sessions. Changing a database password also means updating it inside the existing volume; see Troubleshooting in the README.
