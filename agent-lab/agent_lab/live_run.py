"""Stage F. One explicit, synthetic run. No implicit network fallback or raw transcript."""

import argparse
import json
import os
from time import monotonic

from .controller import Controller
from .facts import FIXTURE, REVISION, evidence_body
from .openai_live import MAX_COMPLETION_TOKENS, MODEL, OpenAILive
from .telemetry import Telemetry
from .tools import REGISTRY, ToolError, ToolManager

OFFER = {
    "model": MODEL,
    "fixture": FIXTURE,
    "source_revision": REVISION,
    "max_requests": 10,
    "max_completion_tokens": MAX_COMPLETION_TOKENS,
}


def approved(pace):
    return {
        "mode": "live",
        "pace": pace,
        "scenario": "normal",
        "consent": True,
        "model": MODEL,
        "fixture": FIXTURE,
        "source_revision": REVISION,
    }


def valid(config):
    pace = config.get("pace")
    return (
        pace in ("step", "continuous")
        and config.get("consent") is True
        and config == approved(pace)
    )


def prepare(config, key, *, clock=monotonic, max_requests=10):
    if not key or not valid(config):
        raise ValueError("not_authorized")
    # Pin all three files and check that isolation works before spending any credit.
    tools = ToolManager()
    proof = tools.execute_once("run_test", dict([REGISTRY["run_test"]]))
    evidence_body("run_test", proof)
    if (proof["expected_minutes"], proof["actual_minutes"]) != (30, 3):
        raise ValueError("unverified_fixture")

    def authorized():
        return valid(config) and ctl.permits_dispatch()

    model = OpenAILive(key, authorize=authorized, max_requests=max_requests)
    tel = Telemetry(mode="live")
    ctl = Controller(model=model, tools=tools, telemetry=tel, clock=clock, progress_revisions=True)
    return ctl, tel, model


def measure(key, *, otlp=False, max_requests=10):
    if otlp:
        from .otlp import capture
    ctl, tel, model = prepare(approved("continuous"), key, max_requests=max_requests)
    try:
        ctl.command("one", "continue", 0)
        grade = tel.evaluate()
        record = {
            "state": ctl.status(),
            "grade": grade,
            "snapshot": tel.snapshot(),
            "http_status": model.last_status,
            "error": model.last_error,
        }
        if otlp:
            record["otlp"] = [message.SerializeToString().hex() for message in capture(tel)]
        return record
    finally:
        model.close()
        tel.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--approve-one-review-wait-v1",
        action="store_true",
        required=True,
        help=f"Allow one paid synthetic analysis with {MODEL}, at most 10 requests",
    )
    parser.add_argument("--otlp", action="store_true", help="Include hex OTLP for offline replay")
    parser.add_argument("--max-requests", type=int, choices=range(1, 11), default=10)
    args = parser.parse_args()
    key = os.environ.pop("OPENAI_API_KEY", "")
    if not key:
        parser.error("missing credential")
    try:
        record = measure(key, otlp=args.otlp, max_requests=args.max_requests)
    except (ValueError, ToolError):
        parser.error("preflight failed")
    print(json.dumps(record, separators=(",", ":"), allow_nan=False))
    return int(record["state"]["phase"] != "completed")


if __name__ == "__main__":
    raise SystemExit(main())
