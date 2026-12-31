import json
from pathlib import Path

import pytest

from agent_lab.facts import evidence_body
from agent_lab.tools import REGISTRY, ToolManager


@pytest.fixture(scope="module")
def outputs():
    tools = ToolManager()
    return {name: tools.execute_once(name, {key: value}) for name, (key, value) in REGISTRY.items()}


def test_real_tools_produce_only_registered_facts(outputs):
    path = Path(__file__).resolve().parents[1] / "examples/review-wait/mongo/logs.json"
    expected = {
        log["a"]["tool_name"]: log["body"]
        for log in json.loads(path.read_bytes())
        if log["event_name"] == "lab.evidence"
    }
    assert {name: evidence_body(name, value) for name, value in outputs.items()} == expected


def test_test_result_is_an_observation_not_an_answer_key(outputs):
    changed = dict(outputs["run_test"], actual_minutes=4)
    assert evidence_body("run_test", changed)["facts"]["actual_minutes"] == 4


@pytest.mark.parametrize(
    ("name", "change"),
    [
        ("run_test", {"line": 23}),
        ("run_test", {"file": "/private/test_review.py"}),
        ("run_test", {"actual_minutes": True}),
        ("run_test", {"expected_minutes": 2**63}),
        ("run_test", {"stdout": "private data"}),
        ("read_file", {"start_line": 14}),
        ("read_file", {"code": "private data"}),
        ("read_spec", {"id": "private data"}),
        ("read_spec", {"definition": "private data"}),
        ("search_code", {"file": "/private/review.py"}),
        ("search_code", {"code": "not valid Python!"}),
    ],
)
def test_untrusted_result_cannot_become_evidence(outputs, name, change):
    with pytest.raises(ValueError, match="^$"):
        evidence_body(name, {**outputs[name], **change})


def test_unknown_tools_fail_closed():
    with pytest.raises(ValueError, match="^$"):
        evidence_body("private tool", {})
