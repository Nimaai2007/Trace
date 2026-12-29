from __future__ import annotations
import re, hashlib
from pathlib import Path
from typing import Any
from bs4 import BeautifulSoup

SUPPORTED = {".pdf", ".docx", ".txt", ".md", ".html", ".htm"}


def extract_document(data: bytes, filename: str) -> tuple[str, int]:
    ext = Path(filename).suffix.lower()
    if ext not in SUPPORTED:
        raise ValueError(f"Unsupported file type: {ext or 'unknown'}")
    if ext == ".pdf":
        import fitz
        with fitz.open(stream=data, filetype="pdf") as pdf:
            pages = []
            for i, page in enumerate(pdf):
                page_text = page.get_text("text") or ""
                if len(page_text.strip()) < 25:
                    try:
                        import pytesseract
                        from PIL import Image
                        from io import BytesIO
                        pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
                        page_text = pytesseract.image_to_string(Image.open(BytesIO(pix.tobytes("png"))))
                    except Exception:
                        pass
                pages.append(f"\n[PAGE:{i + 1}]\n{page_text.strip()}")
            page_count = len(pdf)
        text = "\n".join(pages).replace("\r\n", "\n").replace("\r", "\n").strip()
        if len(text) < 40:
            raise ValueError("PDF contains little or no readable text. Check whether the scan is legible and ensure OCR is available in the container.")
        return text, page_count
    if ext == ".docx":
        from docx import Document as DocxDocument
        from io import BytesIO
        doc = DocxDocument(BytesIO(data))
        from docx.text.paragraph import Paragraph
        from docx.table import Table
        parts = []
        try:
            blocks = doc.iter_inner_content()
        except AttributeError:
            blocks = list(doc.paragraphs) + list(doc.tables)
        table_index = 0
        for block in blocks:
            if isinstance(block, Paragraph):
                if block.text.strip(): parts.append(block.text.strip())
            elif isinstance(block, Table):
                table_index += 1
                parts.append(f"\n[TABLE {table_index}]")
                for row in block.rows:
                    parts.append(" | ".join(cell.text.strip().replace("\n", " / ") for cell in row.cells))
        return "\n".join(parts).replace("\r\n", "\n").replace("\r", "\n").strip(), 1
    raw = data.decode("utf-8-sig", errors="replace")
    if ext in {".html", ".htm"}:
        soup = BeautifulSoup(raw, "html.parser")
        for tag in soup(["script", "style", "noscript"]): tag.decompose()
        raw = soup.get_text("\n", strip=True)
    return raw.replace("\r\n", "\n").replace("\r", "\n").strip(), 1


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def classify_document(filename: str, text: str) -> str:
    fname = filename.lower().replace("_", "-")
    filename_checks = [
        ("MASTER_SERVICES_AGREEMENT", ["master-services-agreement", "master-service-agreement", "msa"]),
        ("DATA_PROCESSING_AGREEMENT", ["data-processing-addendum", "data-processing-agreement", "dpa"]),
        ("SERVICE_LEVEL_AGREEMENT", ["service-level", "sla"]),
        ("SECURITY_POLICY", ["incident-response-policy", "security-policy"]),
        ("RETENTION_POLICY", ["retention-standard", "retention-policy"]),
    ]
    for kind, needles in filename_checks:
        if any(n in fname for n in needles): return kind
    s = (filename + " " + text[:3000]).lower()
    checks = [
        ("DATA_PROCESSING_AGREEMENT", ["data processing addendum", "data processing agreement", "processor" ]),
        ("MASTER_SERVICES_AGREEMENT", ["master services agreement", "master service agreement", "msa"]),
        ("SERVICE_LEVEL_AGREEMENT", ["service level agreement", "service levels", "uptime commitment"]),
        ("SECURITY_POLICY", ["information security policy", "security policy", "incident response policy"]),
        ("RETENTION_POLICY", ["retention policy", "data retention", "log retention"]),
        ("REGULATION", ["act,", "regulation", "statutory", "government direction"]),
        ("STATEMENT_OF_WORK", ["statement of work", "scope of services"]),
    ]
    for kind, needles in checks:
        if any(n in s for n in needles): return kind
    return "UNCLASSIFIED"


def _page_for(text: str, offset: int) -> int | None:
    found = [
        (match.start(), int(match.group(1)))
        for match in re.finditer(r"\[PAGE:(\d+)\]", text)
        if match.start() <= offset
    ]
    return found[-1][1] if found else None


def segment_document(text: str) -> list[dict[str, Any]]:
    """Structure-aware segmentation: numbered clauses/headings first, paragraph fallback."""
    clean = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = clean.splitlines()
    clauses: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    offset = 0
    heading_re = re.compile(r"^\s*(\d+(?:\.\d+){0,5}[.)]?|\([a-z0-9ivx]+\))\s+(.{2,1200})$")
    for line in lines:
        stripped = line.strip()
        if not stripped or re.fullmatch(r"\[PAGE:\d+\]", stripped):
            offset += len(line) + 1
            continue
        m = heading_re.match(stripped)
        markdown_heading = re.match(r"^#{1,6}\s+(.+)$", stripped)
        markdown_number = re.match(r"^#{1,6}\s+(\d+(?:\.\d+){0,5}[.)]?)\s+(.+)$", stripped)
        wrapped_number = re.match(r"^(\d+)\s+(hours?|days?|weeks?|months?|minutes?|seconds?)\b", stripped, re.I)
        if m and wrapped_number:
            m = None
        is_heading = bool(m or markdown_heading)
        if is_heading:
            if current and (current["body"].strip() or current.get("heading")):
                current["end"] = offset
                clauses.append(current)
            numbered_text = m.group(2).strip() if m else ""
            sentence_like = bool(m and (len(numbered_text) > 85 or re.search(r"\b(shall|must|may|means|is|are|will|required)\b", numbered_text, re.I)))
            clause_ref = m.group(1).rstrip(".)").lstrip("(") if m else markdown_number.group(1).rstrip(".)") if markdown_number else None
            heading_text = (numbered_text[:140] if m and not sentence_like else None) if m else (markdown_number.group(2).strip() if markdown_number else markdown_heading.group(1).strip())
            current = {"clause_ref": clause_ref,
                       "heading": heading_text,
                       "body": (numbered_text + "\n") if sentence_like else "", "start": offset, "end": len(clean), "page": _page_for(clean, offset),
                       "clause_type": "PROVISION" if sentence_like else "HEADING"}
        else:
            if current is None:
                current = {"clause_ref": None, "heading": None, "body": "", "start": offset,
                           "page": _page_for(clean, offset), "clause_type": "PROVISION"}
            current["body"] += stripped + "\n"
        offset += len(line) + 1
    if current and (current["body"].strip() or current.get("heading")):
        current["end"] = len(clean)
        clauses.append(current)
    if not clauses:
        for i, para in enumerate(re.split(r"\n\s*\n", clean)):
            if para.strip(): clauses.append({"clause_ref": None, "heading": None, "body": para.strip(), "start": clean.find(para), "end": clean.find(para) + len(para), "page": _page_for(clean, clean.find(para)), "clause_type": "PROVISION"})
    return clauses


def make_chunks(text: str, max_chars: int = 1100, overlap: int = 140) -> list[dict[str, Any]]:
    chunks = []
    start = 0
    ordinal = 0
    while start < len(text):
        end = min(len(text), start + max_chars)
        if end < len(text):
            boundary = max(text.rfind("\n", start, end), text.rfind(". ", start, end), text.rfind("; ", start, end))
            if boundary > start + int(max_chars * .55): end = boundary + 1
        content = text[start:end].strip()
        if content:
            actual_start = text.find(content, start, end)
            chunks.append({"content": content, "start": max(actual_start, start), "end": max(actual_start, start) + len(content), "ordinal": ordinal, "page": _page_for(text, start)})
            ordinal += 1
        if end >= len(text): break
        start = max(start + 1, end - overlap)
    return chunks


def _deadline(sentence: str) -> tuple[str | None, int | None, str | None]:
    number_words = {
        "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
        "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13,
        "fourteen": 14, "fifteen": 15, "twenty": 20, "thirty": 30, "forty": 40,
        "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
        "hundred": 100,
    }

    def number_value(token: str) -> int:
        token = token.lower().replace("\u2011", "-").replace("\u2013", "-")
        if token.isdigit():
            return int(token)
        hyphen_parts = token.split("-")
        if len(hyphen_parts) == 2:
            return number_words.get(hyphen_parts[0], 0) + number_words.get(hyphen_parts[1], 0)
        words = token.split()
        if len(words) == 2:
            return number_words.get(words[0], 0) + number_words.get(words[1], 0)
        return number_words.get(token, 0)

    number = r"(?:\d+|(?:[a-z]+(?:[- ][a-z]+)?))"
    wrapped = re.search(
        r"\bwithin\s+(?:([a-z][a-z-]*(?:\s+[a-z][a-z-]*)?)\s*)?\((\d+)\)\s*(business\s+|working\s+|calendar\s+)?(hours?|days?|weeks?|months?)\b",
        sentence,
        re.I,
    )
    if wrapped:
        word = wrapped.group(1)
        digit = wrapped.group(2)
        unit = wrapped.group(4).lower().rstrip("s")
        value = number_value(digit) if digit else number_value(word or "")
        if value:
            return wrapped.group(0).strip(), value, "hour" if unit == "hr" else unit
    patterns = [
        rf"\bwithin\s+\(?({number})\)?\s*(?:business|working|calendar)?\s*(hours?|hrs?|days?|weeks?|months?)\b",
        rf"\b(?:no later than|at least|not less than)\s+\(?({number})\)?\s*(?:business|working|calendar)?\s*(hours?|hrs?|days?|weeks?|months?)\b",
        rf"\b({number})\s+(?:business|working|calendar)?\s*(days?|weeks?|months?|hours?|hrs?)['\u2019]?\s*(?:notice|prior notice)\b",
        rf"\b(?:no later than|by)\s+(?:the\s+)?(\d{{1,2}})(?:st|nd|rd|th)?\s+day\b",
    ]
    for pattern in patterns:
        m = re.search(pattern, sentence, re.I)
        if m:
            number_token = m.group(1)
            unit = m.group(2).lower().rstrip("s") if m.lastindex and m.lastindex >= 2 else "day"
            value = number_value(number_token)
            if not value:
                continue
            if unit in {"hr", "hrs"}:
                unit = "hour"
            if unit == "week":
                value *= 7
            elif unit == "month":
                value *= 30
            return m.group(0), value, unit
    return None, None, None


def _absolute_deadline(sentence: str) -> str | None:
    months = r"January|February|March|April|May|June|July|August|September|October|November|December"
    short_months = r"Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec"
    candidates = [
        rf"\b(?:by|on or before|no later than)\s+(\d{{4}}-\d{{2}}-\d{{2}})\b",
        rf"\b(?:by|on or before|no later than)\s+(\d{{1,2}}\s+(?:{months})\s+\d{{4}})\b",
        rf"\b(?:by|on or before|no later than)\s+(\d{{1,2}}(?:st|nd|rd|th)?\s+(?:{months}|{short_months})\s+\d{{4}})\b",
        rf"\b(?:by|on or before|no later than)\s+(\d{{1,2}}\s+(?:{months}|{short_months})\s+\d{{4}})\b",
        rf"\b(?:by|on or before|no later than)\s+((?:{months})\s+\d{{1,2}},?\s+\d{{4}})\b",
        rf"\b(?:by|on or before|no later than)\s+((?:{short_months})\s+\d{{1,2}},?\s+\d{{4}})\b",
    ]
    from datetime import datetime
    for pattern in candidates:
        match = re.search(pattern, sentence, re.I)
        if not match: continue
        value = match.group(1).strip()
        value = re.sub(r"(?<=\d)(st|nd|rd|th)\b", "", value, flags=re.I)
        for fmt in ("%Y-%m-%d", "%d %B %Y", "%d %b %Y", "%B %d, %Y", "%B %d %Y", "%b %d, %Y", "%b %d %Y"):
            try: return datetime.strptime(value, fmt).date().isoformat()
            except ValueError: pass
    return None


def extract_provisions(clauses: list[dict[str, Any]]) -> list[dict[str, Any]]:
    provisions = []
    for idx, clause in enumerate(clauses):
        body = clause.get("body", "")
        # Keep sentence-level evidence. Avoid splitting common abbreviations by using a conservative boundary.
        sentences = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'])", body)
        for sentence in sentences:
            s = re.sub(r"\s+", " ", sentence).strip()
            if len(s) < 18: continue
            modality = None
            if re.search(r"\b(must not|shall not|may not|prohibited|is forbidden)\b", s, re.I): modality = "PROHIBITION"
            elif re.search(r"\b(shall|must|required to|is obligated to|will)\b", s, re.I): modality = "OBLIGATION"
            elif (re.search(r"\bis permitted to\b", s, re.I)
                  or re.search(r"\bis entitled to\b", s, re.I)
                  or re.search(r"\bcan\b", s, re.I)
                  or re.search(r"\bmay\b", s)):
                modality = "PERMISSION"
            if not modality: continue
            modal_match = re.search(r"\b(?:must not|shall not|may not|is forbidden|prohibited|is permitted to|is entitled to|required to|is obligated to|shall|must|will|can)\b", s, re.I)
            if not modal_match:
                modal_match = re.search(r"\bmay\b", s)
            actor = s[:modal_match.start()].strip(" ,;:") if modal_match else None
            actor = actor[-120:] if actor else None
            deadline_text, deadline_value, deadline_unit = _deadline(s)
            deadline_date = _absolute_deadline(s)
            if deadline_date and not deadline_text: deadline_text = f"by {deadline_date}"
            condition = None
            cm = re.search(r"\b(if|when|where|provided that|subject to|in the event that)\b(.+)$", s, re.I)
            if cm: condition = cm.group(0).strip()
            exception = None
            em = re.search(r"\b(except|unless|excluding|notwithstanding|does not apply where)\b(.+)$", s, re.I)
            if em: exception = em.group(0).strip()
            recipient = None
            rm = re.search(r"\b(?:notify|inform|report|provide notice to|deliver to)\s+(?:the\s+)?([A-Z][A-Za-z0-9 &.-]{1,70})", s)
            if rm: recipient = rm.group(1).strip(" .,")
            action = s[modal_match.end():].strip(" ,;:") if modal_match else s
            provisions.append({"modality": modality, "actor": actor, "action": action[:500], "recipient": recipient,
                "trigger_text": condition, "condition_text": condition, "exception_text": exception,
                "deadline_text": deadline_text, "deadline_date": deadline_date, "deadline_value": deadline_value, "deadline_unit": deadline_unit,
                "source_text": s, "clause_index": idx, "confidence": 0.72 if deadline_text or condition or exception else 0.58,
                "review_required": True})
    return provisions


def extract_entities(text: str) -> list[str]:
    # Defined terms in quotation marks and repeated capitalized organization/product phrases.
    found = set(re.findall(r'["“]([A-Z][A-Za-z0-9 &.-]{2,60})["”]', text))
    for match in re.findall(r"\b(?:Customer|Vendor|Supplier|Processor|Controller|Company|Provider|Authority|Contractor)\b", text, re.I):
        found.add(match)
    canonical: dict[str, str] = {}
    for value in found:
        clean = value.strip()
        if len(clean) > 2:
            key = clean.casefold()
            if key not in canonical or clean.istitle(): canonical[key] = clean
    return sorted(canonical.values(), key=str.casefold)[:100]
