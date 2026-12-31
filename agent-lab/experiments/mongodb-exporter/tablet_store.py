"""Stage E. A single bounded export and a separate, strictly read-only refresh."""

import json
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic, sleep
from weakref import WeakKeyDictionary

import pymongo
import verify as legacy
from mongo_run import definitions, query, readback
from opentelemetry.exporter.otlp.proto.common.log_encoder import encode_logs
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans

from agent_lab.otlp import send
from agent_lab.outcomes import evaluation_counts
from agent_lab.telemetry import DESIGN, EVALUATOR

WINDOW = 10
DELAY = 3


@contextmanager
def storage(collector: Path, mongod: Path):
    """Initialize the local lab once. Only the Collector writes telemetry."""
    if not __debug__:
        raise RuntimeError("Run without -O to keep the Collector and index checks enabled")
    defs = definitions()
    with TemporaryDirectory() as directory:
        work = Path(directory)
        with legacy.database(mongod.resolve(), work) as (client, port):
            db = client.agent_lab_e
            with legacy.collector(collector.resolve(), work, db, port) as channel:
                legacy.check_indices(db)
                legacy.install_views(db, defs)
                yield _Store(db, defs, channel)


def _status(collection, evaluation, missing=None, **fields):
    return {
        "collection": collection,
        "evaluation": evaluation,
        "missing": [missing] if missing else [],
        "kpis": None,
        "checks": None,
        "stored": None,
        **fields,
    }


def _ordered(rows):
    # Exact values and types, including epoch nanoseconds. Delivery order may change.
    return sorted(json.dumps(r, sort_keys=True, allow_nan=False) for r in rows)


def _remaining(deadline):
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError
    return remaining


def _send(channel, spans, logs, deadline):
    if spans:
        send(channel, encode_spans(spans), timeout=_remaining(deadline))
    if logs:
        send(channel, encode_logs(logs), timeout=_remaining(deadline))


def _project(row, root, snapshot):
    """Keep D's numeric results. Text must match this run's local, sanitized SDK data."""
    attrs = root["attributes"]
    requests = attrs["lab.external_requests"]
    if (
        attrs["lab.mode"] not in ("mock", "live")
        or attrs["lab.synthetic"] is not True
        or type(requests) is not int
        or not 0 <= requests <= attrs["lab.model_attempts"]
        or (attrs["lab.mode"] == "mock" and requests)
    ):
        raise ValueError
    report = next((r["body"] for r in snapshot["logs"] if r["event_name"] == "lab.report"), {})
    counts = evaluation_counts(snapshot)
    grade = ("correct" if counts["correct"] else "incorrect") if counts["evaluated"] else None
    identity = {
        "trace_id": root["trace_id"],
        "root_id": root["span_id"],
        "run_id": attrs["lab.run_id"],
        "mode": attrs["lab.mode"],
        "synthetic": True,
        "external_requests": requests,
        "phase": attrs["lab.phase"],
        "stop_reason": attrs["lab.stop_reason"],
        "pace": attrs["lab.pace"],
        "schema_version": "1.1.0",
        "service": "agent-lab",
        "open_question": report.get("open_question"),
        "counts": counts,
        "grade": grade,
    }
    if any(row[k] != v for k, v in identity.items()):
        raise ValueError
    result = dict(identity)
    for key in (
        "ready",
        "active_ms",
        "linked_logs",
        "expected_logs",
        "missing_input_links",
        "log_link_pct",
        "observed_models",
        "observed_tools",
        "usage_pairs",
    ):
        if row[key] is not None and not isinstance(row[key], (int, float)):
            raise ValueError
        result[key] = row[key]
    result["ended_ns"] = str(root["end_ns"])
    measures = row["measures"]
    if measures is not None:
        # Only the D pipeline can introduce measure names, never raw document keys.
        expected = {
            "diagnosis": report.get("diagnosis_code"),
            "suggestion": report.get("suggestion_code"),
            "evaluation_at_report": report.get("evaluation_status"),
        }
        if any(measures.get(k) != v for k, v in expected.items()):
            raise ValueError
        if any(
            k not in expected and v is not None and not isinstance(v, (int, float))
            for k, v in measures.items()
        ):
            raise ValueError
    result["measures"] = measures
    return json.loads(json.dumps(result, allow_nan=False))


class _Store:
    def __init__(self, db, defs, channel):
        self._db, self._defs, self._channel = db, defs, channel
        # No strong references to finished runs. Refresh does not call the evaluator.
        self._checks = WeakKeyDictionary()
        self._lock = Lock()

    def _read(self, snapshot, deadline):
        (root,) = (
            s for s in snapshot["spans"] if s["scope_name"] == DESIGN and not s["parent_span_id"]
        )
        tid = root["trace_id"]
        # Filter by run before grouping, by trace only after ambiguous roots are removed.
        stages = [{"$match": {"a.run_id": root["attributes"]["lab.run_id"]}}]
        stages.extend(self._defs["queries"]["kpis"])
        while True:
            try:
                with pymongo.timeout(_remaining(deadline)):
                    db_copy = readback(self._db, self._defs, tid)
                    if any(
                        _ordered(db_copy[k]) != _ordered(snapshot[k]) for k in ("spans", "logs")
                    ):
                        raise ValueError
                    (row,) = query(self._db, {"queries": {"kpis": stages}}, trace_id=tid)
                return {
                    "kpis": _project(row, root, snapshot),
                    "stored": {
                        "spans": len(db_copy["spans"]),
                        "events": sum(len(s["events"]) for s in db_copy["spans"]),
                        "logs": len(db_copy["logs"]),
                    },
                }
            except ValueError:
                # An absent root, delayed document or ambiguous join cannot authorize grading.
                sleep(min(1, _remaining(deadline)))

    def collect(self, tel, publish, *, delay=False):
        """Start after the controller terminates. The caller retains the SDK until expiry."""
        deadline = monotonic() + WINDOW
        missing = "sdk"
        publish(_status("pending", "pending"))
        try:
            with self._lock:
                if tel in self._checks or tel.collection_failed:
                    raise ValueError
                self._checks[tel] = None
            spans, logs = tel.finished()
            snapshot = tel.snapshot()
            if any(r["scope_name"] != DESIGN for group in snapshot.values() for r in group):
                raise ValueError
            late = [
                r for r in logs if delay and r.log_record.attributes.get("lab.evidence.id") == "E03"
            ]
            missing = "export"
            _send(self._channel, spans, [r for r in logs if r not in late], deadline)
            if late:
                due = min(monotonic() + DELAY, deadline)
                observed = {
                    **snapshot,
                    "logs": [
                        r
                        for r in snapshot["logs"]
                        if r["attributes"].get("lab.evidence.id") != "E03"
                    ],
                }
                # Retrieving a preview must never prevent dispatch of the held log.
                try:
                    partial = self._read(observed, due)
                except (TimeoutError, pymongo.errors.PyMongoError):
                    partial = {}
                publish(_status("pending", "pending", "E03", **partial))
                sleep(max(0, due - monotonic()))
                _send(self._channel, (), late, deadline)

            missing = "analysis"
            analysis = self._read(snapshot, deadline)
            if not analysis["kpis"]["counts"]["eligible"]:
                publish(_status("confirmed", "ineligible", **analysis))
                return
            if not analysis["kpis"]["ready"]:
                raise ValueError
            publish(_status("confirmed", "pending", **analysis))
            missing = "evaluation"
            _remaining(deadline)
            result = tel.evaluate()
            evaluated_spans, evaluated_logs = tel.finished()
            new_spans = evaluated_spans[len(spans) :]
            new_logs = evaluated_logs[len(logs) :]
            if len(new_spans) != 1 or len(new_logs) != 1 or tel.collection_failed:
                raise ValueError
            with self._lock:
                self._checks[tel] = result.get("checks")
            _send(self._channel, new_spans, new_logs, deadline)
            publish(self._final(tel, deadline))
        except Exception:  # noqa: BLE001 - never publish exception details or retry on failure
            publish(_status("unconfirmed", "unconfirmed", missing))

    def _final(self, tel, deadline):
        if tel.collection_failed:
            return _status("unconfirmed", "unconfirmed", "sdk")
        snapshot = tel.snapshot()
        fields = self._read(snapshot, deadline)
        row = fields["kpis"]
        if not row["counts"]["eligible"]:
            return _status("confirmed", "ineligible", **fields)
        if row["grade"] is not None:
            with self._lock:
                checks = self._checks.get(tel)
            return _status("confirmed", row["grade"], checks=checks, **fields)
        if any(s["scope_name"] == EVALUATOR and s["status_code"] == 2 for s in snapshot["spans"]):
            return _status("confirmed", "error", **fields)
        return _status("confirmed", "unconfirmed", "evaluation", **fields)

    def refresh(self, tel, publish):
        """Query only. A late acknowledgement cannot start a new evaluation or export."""
        try:
            publish(self._final(tel, monotonic() + WINDOW))
        except Exception:  # noqa: BLE001 - do not forward database or SDK error details
            publish(_status("unconfirmed", "unconfirmed", "readback"))
