"""Allowlisted evidence for the single public review-wait fixture."""

import ast
from hashlib import sha256

from .memory import validate_result

FIXTURE = "review-wait-v1"
REVISION = "307cb24d513af7c0314c45bde4795064f2cfa7f1"

# These are the exact excerpts returned by the tools. tools.DIGESTS pins whole files.
_EXCERPTS = {
    "read_file": "214fb16bac546adbf0769616c307d1521c633575c97dd737469dc732dc5394d1",
    "read_spec": "f0973c02b9d7b2bca3a0cabbfd1704616044cad842800dbbde28cc79db41ed91",
    "search_code": "b3d919943186b12488df89d103a0fcdb34086ebf1788545672ebf6424a7249a0",
}


def evidence_body(name: str, result: dict) -> dict:
    """Project a successful result onto F57–F68. Never propagate unregistered text."""
    try:
        validate_result(name, result)
    except (KeyError, TypeError, ValueError):
        raise ValueError from None

    if name == "run_test":
        values = {k: result[k] for k in ("expected_minutes", "actual_minutes")}
        if (
            result["file"] != "test_review.py"
            or result["line"] != 24
            or max(values.values()) >= 2**63
        ):
            raise ValueError
        return {"source_id": "test_review.py", "lines": [24, 24], "facts": values}

    text = result["definition" if name == "read_spec" else "code"]
    if sha256(text.encode()).hexdigest() != _EXCERPTS[name]:
        raise ValueError
    if name == "read_spec":
        if result["id"] != "KPI-001":
            raise ValueError
        return {
            "source_id": "KPI-001",
            "facts": {
                "first_human_only": "최초 사람 리뷰" in text,
                "exclude_bot": "Bot의 리뷰는 제외" in text,
            },
        }

    # Parse only the pinned function, never evaluate code from an arbitrary result.
    statements = ast.parse(text).body[0].body
    if name == "read_file":
        source, start = "test_review.py", 15
        reviews = ast.literal_eval(statements[1].value)
        facts = {
            "created_at": ast.literal_eval(statements[0].value),
            "first_bot_at": min(r["time"] for r in reviews if r["type"] == "Bot"),
            "first_human_at": min(r["time"] for r in reviews if r["type"] == "User"),
        }
    else:
        source, start = "review.py", 8
        # The first statement passes the original reviews parameter straight to min.
        call = statements[0].value
        facts = {
            "aggregation": call.func.id,
            "reviewer_filter_before_min": call.args[0].id != "reviews",
        }
    if result["file"] != source or result["start_line"] != start:
        raise ValueError
    return {
        "source_id": source,
        "lines": [start, start + len(text.splitlines()) - 1],
        "facts": facts,
    }
