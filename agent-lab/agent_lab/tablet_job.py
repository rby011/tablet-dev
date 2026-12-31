"""One dispatched tablet request. Only validated, synthetic observations go to stdout."""

import json
import os
import re
import sys
from contextlib import closing
from pathlib import Path

from .controller import Controller
from .live_run import measure
from .tablet_runs import _public
from .telemetry import Telemetry

REQUEST_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
PART_SIZE = 2000


def _dispatch():
    # Read the runner's payload, never substitute inputs into a command or script.
    expected = {
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_REPOSITORY": "rby011/tablet-dev",
        "GITHUB_ACTOR": "rby011",
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_RUN_ATTEMPT": "1",
    }
    if any(os.environ.get(k) != v for k, v in expected.items()):
        raise ValueError
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
    inputs = event["inputs"]
    request_id, mode = inputs["request_id"], inputs["mode"]
    if not REQUEST_ID.fullmatch(request_id) or mode not in ("mock", "live"):
        raise ValueError
    consent = inputs.get("consent")
    if mode == "live" and consent is not True and consent != "true":
        raise ValueError
    return request_id, mode


def _mock():
    with closing(Telemetry()) as telemetry:
        ctl = Controller(telemetry=telemetry)
        ctl.command("one", "continue", 0)
        return {
            "state": ctl.status(),
            "grade": telemetry.evaluate(),
            "snapshot": telemetry.snapshot(),
            "http_status": None,
            "error": None,
        }


def _emit(request_id, mode, result):
    # Explicit boundary. Do not export the optional OTLP payload, prompts or transport.
    record = {k: result[k] for k in ("state", "grade", "snapshot", "http_status", "error")}
    record.update(request_id=request_id, mode=mode)
    raw = json.dumps(_public(record), ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    for start in range(0, len(raw), PART_SIZE):
        print("TABLET_PART", start, raw[start : start + PART_SIZE])
    print("TABLET_END", len(raw))


def main(stage):
    key = os.environ.pop("OPENAI_API_KEY", "")
    try:
        request_id, mode = _dispatch()
        if stage == "preflight":
            result = _mock()
            if result["state"]["external_requests"] or result["grade"].get("label") != "correct":
                raise ValueError
            if mode == "live":
                print("PREFLIGHT_OK")
                return 0
        elif stage == "live" and mode == "live" and key:
            result = measure(key)
        else:
            raise ValueError
        _emit(request_id, mode, result)
        return int(result["state"]["phase"] != "completed")
    except Exception:  # noqa: BLE001 - never include a credential or external error in job logs
        print("TABLET_ERROR", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1] if len(sys.argv) == 2 else ""))
