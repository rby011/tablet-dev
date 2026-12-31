"""Deterministic model adapter for the public review-wait task only."""

import json

from .memory import compact


class ServiceUnavailable(Exception):
    """A definite 503. The controller owns the single permitted retry."""


def _reply(reason, **fields):
    return {
        "choices": [
            {"index": 0, "finish_reason": reason, "message": {"role": "assistant", **fields}}
        ]
    }


def _call(index, tool, **args):
    fn = {"name": tool, "arguments": compact(args)}
    return _reply(
        "tool_calls",
        content=None,
        tool_calls=[{"id": f"call_{index:03d}", "type": "function", "function": fn}],
    )


class MockLLM:
    """No hidden cursor. The same request bytes always produce the same response."""

    def complete(self, request: bytes, *, timeout: float) -> dict:
        messages = json.loads(request)["messages"]
        results = [m for m in messages if m["role"] == "tool"]
        if not results:
            return _call(1, "run_test", test_name="test_review_wait_time")
        facts = [json.loads(r["content"]) for r in results]
        test = facts[0]
        if (test.get("test_status"), test.get("file")) != ("failed", "test_review.py"):
            return _insufficient()
        if len(facts) == 1:
            return _call(2, "read_file", path=test["file"])
        if "calculate_review_time(" not in facts[1].get("code", ""):
            return _insufficient()
        if len(facts) == 2:
            return _call(3, "read_spec", name="review_wait_time")
        rule = facts[2].get("definition", "")
        if (
            facts[2].get("id") != "KPI-001"
            or "최초 사람 리뷰" not in rule
            or "Bot의 리뷰는 제외" not in rule
        ):
            return _insufficient()
        if len(facts) == 3:
            return _call(4, "search_code", keyword="def calculate_review_time")
        code = facts[3].get("code", "")
        if "min(" not in code or '["type"]' in code or facts[3].get("file") != "review.py":
            return _insufficient()
        start = facts[3]["start_line"] + 1
        answer = {
            "diagnosis_code": "bot_review_included",
            "suggestion_code": "filter_humans_before_min",
            "open_question": "no_human_review",
            "citations": [
                {"tool_call_id": results[2]["tool_call_id"], "lines": None},
                {"tool_call_id": results[3]["tool_call_id"], "lines": [start, start + 3]},
            ],
        }
        return _reply("stop", content=compact(answer))


def _insufficient():
    answer = {
        "diagnosis_code": "insufficient_evidence",
        "suggestion_code": "request_more_evidence",
        "open_question": None,
        "citations": [],
    }
    return _reply("stop", content=compact(answer))
