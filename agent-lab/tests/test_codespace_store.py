"""Offline storage contract. The actual Collector stack is checked separately."""

import json
from contextlib import closing
from unittest.mock import MagicMock

import pytest

from agent_lab import codespace_store as cs
from agent_lab.autonomous_telemetry import AutonomousTelemetry
from agent_lab.telemetry import Telemetry


@pytest.fixture
def store():
    stub = cs.Store.__new__(cs.Store)
    stub.db = MagicMock()
    stub.channel = object()
    return stub


def test_config(tmp_path):
    yaml = pytest.importorskip("yaml")
    path = tmp_path / "config.yaml"
    cs.configure(path)
    cfg = yaml.safe_load(path.read_text())
    assert cfg["receivers"]["otlp"]["protocols"]["grpc"]["endpoint"] == "127.0.0.1:4317"
    exporter = cfg["exporters"]["mongodb"]
    assert exporter["database"] == cs.DATABASE
    assert exporter["endpoint"] == "mongodb://127.0.0.1:27417"
    assert exporter["sending_queue"]["enabled"] is False
    assert exporter["retry_on_failure"]["enabled"] is False
    for key in ("lab.tool.result", "classifier_version", "lab.test.source"):
        assert key in str(cfg["processors"]["transform/lab"])


def _docs(collection, *docs):
    collection.find.return_value.limit.return_value = docs


def test_projection_of_real_exporter_fixture(store):
    def parse(row):
        return int(row["$numberLong"]) if "$numberLong" in row else row

    def load(name):
        source = cs.BASE / "results" / ("otel_" + name + ".json")
        return json.loads(source.read_text(), object_hook=parse)

    span = next(d for d in load("traces") if d["name"] == "execute_tool run_test")
    log = next(d for d in load("logs") if d["span_id"] == span["span_id"])
    _docs(store.db.otel_traces, span)
    _docs(store.db.otel_logs, log)
    result = store.read(span["trace_id"], span["span_id"])
    assert result["logs"][0]["body"]["facts"]["expected_minutes"] == 30
    assert result["span"]["attributes"]["lab_start_time_unix_nano"].isdigit()
    assert "_id" not in result["span"]
    assert "_id" not in result["logs"][0]
    with pytest.raises(ValueError):
        store.read({"$gt": ""}, span["span_id"])
    log["body"]["prompt"] = "sensitive"
    with pytest.raises(ValueError):
        store.read(span["trace_id"], span["span_id"])


def _transport(monkeypatch):
    pytest.importorskip("grpc")
    pytest.importorskip("opentelemetry.exporter.otlp.proto.common")
    from agent_lab import otlp

    sent = []
    monkeypatch.setattr(otlp, "send", lambda _, req, timeout: sent.append(req))
    return sent


def test_unconfirmed_on_missing_duplicate_and_inconsistent_event(store, monkeypatch):
    sent = _transport(monkeypatch)
    with closing(Telemetry()) as tel:
        tel.begin("continuous")
        tel.decision(1, 1, "tool")
        tel._root.end()
        spans, logs = tel.finished()
        record = cs._expected_span(spans[0])
        for docs in ([], [record, record], [dict(record, events=[])]):
            _docs(store.db.otel_traces, *docs)
            with pytest.raises(RuntimeError):
                store.export(spans, logs)
        assert len(sent) == 3  # No automatic retries.
        assert sent[0].resource_spans[0].scope_spans[0].spans[0].events[0].name == "decision"


def test_incremental_autonomous_export_and_conflict(store, monkeypatch):
    sent = _transport(monkeypatch)
    with closing(AutonomousTelemetry("mock")) as tel:
        tel.begin()
        result = {"outcome": "list", "truncated": False, "items": []}
        span = tel.tool(1, 1, "list_files", "call_001")
        tel.end_attempt(span, result, None)
        spans, logs = tel.finished()
        _docs(store.db.otel_traces, cs._expected_span(spans[0]))
        log = cs._expected_log(logs[0])
        _docs(store.db.otel_logs, log)
        store.export(spans, logs)
        store.export([], [])
        assert len(sent) == 2
        record = sent[1].resource_logs[0].scope_logs[0].log_records[0]
        assert record.event_name == "lab.tool.result"
        assert store.db.otel_logs.find.call_args.args[0] == {
            "trace_id": record.trace_id.hex(), "span_id": record.span_id.hex(),
            "attributes.lab_event_name": "lab.tool.result",
        }
        _docs(store.db.otel_logs, dict(log, body=dict(result, truncated=True)))
        with pytest.raises(RuntimeError):
            store.export([], logs)
        tel._root.end()


def test_persist_and_list(store):
    state = {"run_id": "a" * 32, "phase": "completed", "agent": "B", "detail": {"k.v": 2}}
    store.persist(state)
    saved = store.db.runs.replace_one.call_args.args[1]
    store.db.runs.find_one.return_value = saved
    assert store.history(state["run_id"]) == state
    store.db.runs.find.return_value.sort.return_value.limit.return_value = [saved]
    assert store.history() == [{"agent": "B", "run_id": state["run_id"], "phase": "completed", "mode": "mock"}]
    store.db.runs.find.return_value.sort.return_value.limit.assert_called_once_with(20)
    store.db.runs.find_one.return_value = None
    assert store.history("b" * 32) is None
    with pytest.raises(ValueError):
        store.history({"$where": True})


def test_health_checks_both_services_and_sets_retention_once(store, monkeypatch):
    grpc = pytest.importorskip("grpc")
    store.client = MagicMock()
    store._indexed = False
    ready = MagicMock()
    monkeypatch.setattr(grpc, "channel_ready_future", ready)
    ready.return_value.result.side_effect = TimeoutError
    with pytest.raises(TimeoutError):
        store.ping()
    store.db.runs.create_index.assert_not_called()
    ready.return_value.result.side_effect = None
    store.ping()
    store.ping()
    for collection in (store.db.runs, store.db.otel_traces, store.db.otel_logs):
        collection.create_index.assert_called_once()
        assert collection.create_index.call_args.kwargs["expireAfterSeconds"] == 604800
    store.client.admin.command.side_effect = OSError
    with pytest.raises(OSError):
        store.ping()


def test_partial_success_does_not_confirm_or_retry(store):
    grpc = pytest.importorskip("grpc")
    pb = pytest.importorskip("opentelemetry.proto.collector.trace.v1.trace_service_pb2")
    pytest.importorskip("opentelemetry.exporter.otlp.proto.common")
    from concurrent.futures import ThreadPoolExecutor

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2_grpc import (
        TraceServiceServicer,
        add_TraceServiceServicer_to_server,
    )

    class Partial(TraceServiceServicer):
        seen = 0

        def Export(self, request, context):
            self.seen += len(request.resource_spans[0].scope_spans[0].spans)
            reply = pb.ExportTraceServiceResponse()
            reply.partial_success.rejected_spans = 1
            return reply

    with ThreadPoolExecutor(max_workers=1) as pool, closing(Telemetry()) as tel:
        server = grpc.server(pool)
        service = Partial()
        add_TraceServiceServicer_to_server(service, server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        try:
            with grpc.insecure_channel(
                f"127.0.0.1:{port}", options=[("grpc.enable_http_proxy", 0)]
            ) as channel:
                store.channel = channel
                tel.begin("continuous")
                tel._root.end()
                with pytest.raises(RuntimeError, match="partial success"):
                    store.export(*tel.finished())
                assert service.seen == 1
                store.db.otel_traces.find.assert_not_called()
        finally:
            server.stop(0).wait()
