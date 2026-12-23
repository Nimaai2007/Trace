from app.core.analysis import _hybrid_rank, classify_finding_severity
from app.core.aws import cosine_similarity, should_alert_severity


def test_severity_classification_rules():
    assert (
        classify_finding_severity(
            "deadline",
            "Notify customer within 8 hours of a Security Incident.",
            "Notify customer within 24 hours of a Security Incident.",
            8,
            "hour",
            24,
            "hour",
            0.4,
        )
        == "CRITICAL"
    )
    assert (
        classify_finding_severity(
            "deadline",
            "Retain security logs for 180 days.",
            "Retain security logs for 90 days.",
            180,
            "day",
            90,
            "day",
            0.4,
        )
        == "HIGH"
    )
    assert (
        classify_finding_severity(
            "numeric commitment",
            "Maintain 99.95% availability.",
            "Maintain 99.9% availability.",
            overlap=0.32,
        )
        == "MEDIUM"
    )


def test_sns_alert_threshold():
    assert should_alert_severity("CRITICAL", "HIGH") is True
    assert should_alert_severity("HIGH", "HIGH") is True
    assert should_alert_severity("MEDIUM", "HIGH") is False
    assert should_alert_severity("REVIEW", "HIGH") is False


def test_cosine_similarity_and_hybrid_rank():
    assert round(cosine_similarity([1.0, 0.0], [1.0, 0.0]), 4) == 1.0
    assert cosine_similarity([1.0, 0.0], [0.0, 1.0]) == 0.0
    docs = [
        ({"id": "a", "excerpt": "alpha clause", "embedding": [1.0, 0.0]}, "alpha clause"),
        ({"id": "b", "excerpt": "beta clause", "embedding": [0.0, 1.0]}, "beta clause"),
    ]
    ranked = _hybrid_rank("alpha", docs, [0.99, 0.01], limit=2)
    assert ranked[0]["id"] == "a"
    assert "embedding" not in ranked[0]
