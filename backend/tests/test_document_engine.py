from pathlib import Path

from app.core.document_engine import (
    _absolute_deadline,
    _deadline,
    classify_document,
    extract_document,
    extract_entities,
    extract_provisions,
    make_chunks,
    segment_document,
)

SAMPLES = Path(__file__).resolve().parents[2] / "samples" / "test-pack"


def test_relative_deadline_parsing():
    assert _deadline("notify the customer within twenty-four (24) hours") == (
        "within twenty-four (24) hours", 24, "hour"
    )
    assert _deadline("complete the review within five (5) business days") == (
        "within five (5) business days", 5, "day"
    )


def test_absolute_deadline_parsing():
    assert _absolute_deadline("Submit the notice by 30 June 2026.") == "2026-06-30"
    assert _absolute_deadline("Complete the task no later than 2026-06-30.") == "2026-06-30"


def test_sample_contract_is_structured_and_provisions_are_extracted():
    path = SAMPLES / "01-master-services-agreement.md"
    text, pages = extract_document(path.read_bytes(), path.name)
    clauses = segment_document(text)
    provisions = extract_provisions(clauses)
    assert pages == 1
    assert classify_document(path.name, text) == "MASTER_SERVICES_AGREEMENT"
    assert len(clauses) >= 10
    assert any(p["deadline_value"] == 24 and p["deadline_unit"] == "hour" for p in provisions)
    assert any(p["modality"] == "OBLIGATION" for p in provisions)


def test_chunks_keep_valid_source_offsets():
    text = "First paragraph.\n\nSecond paragraph with more detail.\n\nThird paragraph."
    chunks = make_chunks(text, max_chars=30, overlap=5)
    assert chunks
    for chunk in chunks:
        assert 0 <= chunk["start"] < chunk["end"] <= len(text)
        assert text[chunk["start"]:chunk["end"]] == chunk["content"]


def test_entity_extraction_deduplicates_case_variants():
    entities = extract_entities("The Customer contacted the customer. The Vendor contacted the vendor.")
    lowered = [entity.casefold() for entity in entities]
    assert len(lowered) == len(set(lowered))


def test_crlf_text_is_normalized_once():
    text, _ = extract_document(b"First line\r\nSecond line\r\n", "windows.txt")
    assert text == "First line\nSecond line"


def test_wrapped_number_is_not_a_clause_heading():
    clauses = segment_document("The notice applies.\n...within\n24 hours after the incident.")
    assert all(clause.get("clause_ref") is None for clause in clauses)
    assert "24 hours" in " ".join(clause["body"] for clause in clauses)


def test_relative_deadline_word_forms():
    assert _deadline("notify within thirty days")[1:] == (30, "day")
    assert _deadline("notify within seventy-two hours")[1:] == (72, "hour")
    assert _deadline("review within 2 working days")[1:] == (2, "day")
    assert _deadline("provide 30 days' notice")[1:] == (30, "day")
    assert _deadline("submit no later than the 5th day")[1:] == (5, "day")


def test_absolute_deadline_formats():
    assert _absolute_deadline("Submit the notice by 30th June 2027.") == "2027-06-30"
    assert _absolute_deadline("Submit the notice by 1 Jan 2027.") == "2027-01-01"


def test_may_month_is_not_permission_modal():
    provisions = extract_provisions([{"body": "The agreement was signed in May 2026.", "clause_ref": None}])
    assert not provisions
