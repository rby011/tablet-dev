"""Loopback Collector export and Mongo read-back for the private Codespaces map."""

import argparse
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .signals import _log, _span
from .tablet_runs import _public

LAB = Path(__file__).resolve().parents[1]
BASE = LAB / "experiments/mongodb-exporter"
DATABASE = "agent_lab_codespace"
TTL = 7 * 86400
ATTRIBUTES = (
    json.loads((LAB / "examples/review-wait/mongo/mapping.json").read_text()).keys()
    | json.loads((BASE / "mapping-v11.json").read_text()).keys()
    | {"lab.test.source", "lab_start_time_unix_nano", "lab_end_time_unix_nano", "lab_event_name",
       "lab_time_unix_nano", "lab_observed_time_unix_nano"}
)
BODY_KEYS = {
    "source_id", "lines", "facts", "expected_minutes", "actual_minutes", "created_at",
    "first_bot_at", "first_human_at", "first_human_only", "exclude_bot", "aggregation",
    "reviewer_filter_before_min", "model_span_id", "diagnosis_code", "suggestion_code",
    "cited_sources", "open_question", "evaluation_status", "classifier_version",
    "evidence_id", "kind", "items", "outcome", "truncated",
}


def configure(path):
    """Extend the verified A pipeline without changing the original finite replay."""
    import yaml

    cfg = yaml.safe_load((BASE / "collector.yaml").read_text())
    cfg["exporters"]["mongodb"]["database"] = DATABASE
    traces = cfg["processors"]["transform/lab"]["trace_statements"]
    (fields,) = (s["statements"] for s in traces if s["context"] == "span")
    (span,) = (s for s in fields if s.startswith("keep_keys(span.attributes,"))
    fields[fields.index(span)] = span.replace(
        '"lab.test.status"', '"lab.test.status","lab.test.source"'
    )
    logs = cfg["processors"]["transform/lab"]["log_statements"]
    (statements,) = (s["statements"] for s in logs if s["context"] == "log")
    (report,) = (s for s in statements if 'log.event_name == "lab.report"' in s)
    statements[statements.index(report)] = report.replace(
        '"evaluation_status"', '"evaluation_status","classifier_version"'
    )
    statements.append(
        'keep_keys(log.body, ["outcome","truncated","items"]) '
        'where log.event_name == "lab.tool.result" and IsMap(log.body)'
    )
    path.write_text(yaml.safe_dump(cfg))


def _allowed(value, fields):
    if isinstance(value, dict):
        if not value.keys() <= fields:
            raise ValueError("unregistered telemetry field")
        for child in value.values():
            _allowed(child, fields)
    elif isinstance(value, (list, tuple)):
        for child in value:
            _allowed(child, fields)
    return value


def _common(row):
    return {
        "trace_id": row["trace_id"], "span_id": row["span_id"],
        "scope": {"name": row["scope_name"], "version": row["scope_version"]},
        "resource": {"attributes": _allowed(row["resource"], ATTRIBUTES)},
        "attributes": _allowed(row["attributes"], ATTRIBUTES),
    }


def _expected_span(span):
    row = _span(span)
    result = _common(row)
    result["attributes"].update(
        lab_start_time_unix_nano=row["start_ns"], lab_end_time_unix_nano=row["end_ns"]
    )
    return dict(
        result, name=row["name"], parent_span_id=row["parent_span_id"] or "",
        duration_ns=row["end_ns"] - row["start_ns"],
        kind={"INTERNAL": 1, "CLIENT": 3}[row["kind"]], status={"code": row["status_code"]},
        events=[{"name": e["name"], "attributes": {
            **_allowed(e["attributes"], ATTRIBUTES), "lab_time_unix_nano": e["time_ns"]
        }} for e in row["events"]],
    )


def _expected_log(record):
    row = _log(record)
    result = _common(row)
    result["attributes"].update(
        lab_event_name=row["event_name"], lab_time_unix_nano=row["time_ns"],
        lab_observed_time_unix_nano=row["observed_ns"],
    )
    return dict(result, body=_allowed(row["body"], BODY_KEYS),
                severity_number=row["severity_number"], severity_text=row["severity_text"])


def _project(doc, log):
    # Return mapped BSON fields only. Skip _id, raw status messages and extra metadata.
    out = {
        "trace_id": doc["trace_id"], "span_id": doc["span_id"],
        "scope": {k: doc["scope"][k] for k in ("name", "version")},
        "resource": {"attributes": _allowed(doc["resource"]["attributes"], ATTRIBUTES)},
        "attributes": _allowed(doc["attributes"], ATTRIBUTES),
    }
    if log:
        return dict(out, body=_allowed(doc.get("body"), BODY_KEYS),
                    severity_number=doc["severity_number"], severity_text=doc["severity_text"])
    return dict(
        out, name=doc["name"], parent_span_id=doc["parent_span_id"],
        duration_ns=doc["duration_ns"],
        kind=doc["kind"], status={"code": doc["status"]["code"]},
        events=[{"name": e["name"], "attributes": _allowed(e["attributes"], ATTRIBUTES)}
                for e in doc["events"]],
    )


def _canonical(row):
    # Native tuples -> arrays, BSON Int64 -> exact integers. Preserve bool vs number.
    return json.dumps(row, sort_keys=True, allow_nan=False)


def _id(value, length=32):
    if not isinstance(value, str) or not re.fullmatch("[0-9a-f]{%d}" % length, value):
        raise ValueError("invalid identifier")
    return value


class Store:
    def __init__(self):
        import grpc
        import pymongo

        self.client = pymongo.MongoClient(
            "127.0.0.1", 27417, directConnection=True, timeoutMS=3000, retryWrites=False
        )
        self.db = self.client[DATABASE]
        self.channel = grpc.insecure_channel(
            "127.0.0.1:4317", options=[("grpc.enable_http_proxy", 0)]
        )
        self._indexed = False

    def ping(self):
        import grpc

        self.client.admin.command("ping")
        grpc.channel_ready_future(self.channel).result(timeout=3)
        if not self._indexed:
            for table, field in (
                (self.db.otel_traces, "end_time"),
                (self.db.otel_logs, "observed_timestamp"),
                (self.db.runs, "saved"),
            ):
                table.create_index(
                    field, name="lab_ttl", expireAfterSeconds=TTL,
                    partialFilterExpression={field: {"$exists": True}},
                )
            self._indexed = True

    def close(self):
        self.channel.close()
        self.client.close()

    def export(self, spans, logs):
        """Only send newly finished signals. RPC acceptance alone cannot confirm storage."""
        from .otlp import encode_logs, encode_spans, send

        spans, logs = tuple(spans), tuple(logs)
        expected = [(_expected_span(s), False) for s in spans]
        expected.extend((_expected_log(r), True) for r in logs)
        if spans:
            send(self.channel, encode_spans(spans), timeout=4)
        if logs:
            send(self.channel, encode_logs(logs), timeout=4)
        for row, log in expected:
            where = {k: row[k] for k in ("trace_id", "span_id")}
            if log:
                where["attributes.lab_event_name"] = row["attributes"]["lab_event_name"]
            table = self.db.otel_logs if log else self.db.otel_traces
            docs = list(table.find(where).limit(2))
            if len(docs) != 1 or _canonical(_project(docs[0], log)) != _canonical(row):
                raise RuntimeError("MongoDB signal missing, ambiguous or inconsistent")

    def read(self, trace_id, span_id):
        query = {"trace_id": _id(trace_id), "span_id": _id(span_id, 16)}
        spans = list(self.db.otel_traces.find(query).limit(2))
        logs = list(self.db.otel_logs.find(query).limit(2))
        if len(spans) != 1 or len(logs) > 1:
            raise RuntimeError("missing or ambiguous signal")
        return _public({"span": _project(spans[0], False),
                        "logs": [_project(log, True) for log in logs]})

    def reserve_live(self):
        """Five admissions per Korean calendar day in this Codespace, including failed starts."""
        from pymongo.errors import DuplicateKeyError

        day = datetime.now(timezone(timedelta(hours=9))).date().isoformat()
        try:
            result = self.db.live_days.update_one(
                {"_id": day, "count": {"$lt": 5}}, {"$inc": {"count": 1}}, upsert=True
            )
        except DuplicateKeyError:
            return False
        return result.modified_count == 1 or result.upserted_id == day

    def persist(self, state):
        # Only a sanitized UI snapshot, not a second writer of Collector documents.
        run_id = _id(state["run_id"])
        self.db.runs.replace_one(
            {"_id": run_id},
            {"_id": run_id, "agent": state["agent"], "phase": state["phase"],
             "mode": state.get("mode", "mock"),
             "saved": datetime.now(timezone.utc), "snapshot": _canonical(state)},
            upsert=True,
        )

    def history(self, run_id=None):
        if run_id is not None:
            row = self.db.runs.find_one({"_id": _id(run_id)})
            return json.loads(row["snapshot"]) if row else None
        rows = self.db.runs.find({}, {"agent": 1, "phase": 1, "mode": 1}).sort("saved", -1).limit(20)
        return [{"run_id": r["_id"], "agent": r["agent"], "phase": r["phase"],
                 "mode": r.get("mode", "mock")} for r in rows]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True, type=Path)
    configure(parser.parse_args().config)
