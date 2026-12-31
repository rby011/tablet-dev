"""OTLP transport tests use real SDK batches and no remote service."""

from contextlib import closing
from unittest.mock import Mock

import pytest

from agent_lab.controller import Controller
from agent_lab.telemetry import Telemetry


@pytest.fixture(scope="module")
def otlp():
    pytest.importorskip("grpc")
    pytest.importorskip("opentelemetry.exporter.otlp.proto.common")
    from agent_lab import otlp

    return otlp


def _fields(pairs):
    return {kv.key: _value(kv.value) for kv in pairs}


def _value(v):
    kind = v.WhichOneof("value")
    if kind == "array_value":
        return [_value(x) for x in v.array_value.values]
    if kind == "kvlist_value":
        return _fields(v.kvlist_value.values)
    return getattr(v, kind) if kind else None


def test_completed_signals_round_trip_from_sdk_to_protobuf(otlp):
    with closing(Telemetry()) as tel:
        Controller(telemetry=tel).command("go", "continue", 0)
        assert tel.evaluate()["label"] == "correct"
        snapshot = tel.snapshot()
        tx, lx = otlp.capture(tel)
        # Modifications to a captured transport batch never change the SDK's records.
        tx.Clear()
        lx.Clear()
        tx, lx = otlp.capture(tel)

    trace = type(tx).FromString(tx.SerializeToString())
    logs = type(lx).FromString(lx.SerializeToString())
    spans = {
        s.span_id.hex(): s for r in trace.resource_spans for g in r.scope_spans for s in g.spans
    }
    records = {
        l.span_id.hex(): l for r in logs.resource_logs for g in r.scope_logs for l in g.log_records
    }
    assert len(spans) == 11 and len(records) == 6
    for row in snapshot["spans"]:
        span = spans[row["span_id"]]
        assert span.trace_id.hex() == row["trace_id"]
        assert span.start_time_unix_nano == row["start_ns"]
        assert _fields(span.attributes) == row["attributes"]
        assert [_fields(e.attributes) for e in span.events] == [
            e["attributes"] for e in row["events"]
        ]
    for row in snapshot["logs"]:
        log = records[row["span_id"]]
        assert log.trace_id.hex() == row["trace_id"]
        assert log.event_name == row["event_name"]
        assert _fields(log.attributes) == row["attributes"]
        assert _value(log.body) == row["body"]


def test_send_reports_exact_payload_size_and_limits_call(otlp):
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceResponse

    channel = Mock()
    rpc = channel.unary_unary.return_value
    rpc.return_value = ExportTraceServiceResponse()
    request = otlp.ExportTraceServiceRequest()
    request.resource_spans.add().schema_url = "test"
    assert otlp.send(channel, request, timeout=3) == len(request.SerializeToString())
    rpc.assert_called_once_with(request, timeout=3)


@pytest.mark.parametrize("failure", ["rpc", "rejected", "warning"])
def test_nonempty_partial_success_or_grpc_failure_stops_without_retry(otlp, failure):
    from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceResponse

    channel = Mock()
    rpc = channel.unary_unary.return_value
    response = ExportLogsServiceResponse()
    rpc.return_value = response
    if failure == "rpc":
        rpc.side_effect = otlp.grpc.RpcError("private detail")
    elif failure == "rejected":
        response.partial_success.rejected_log_records = 1
    else:
        response.partial_success.error_message = "private detail"
    with pytest.raises(RuntimeError, match="OTLP") as error:
        otlp.send(channel, otlp.ExportLogsServiceRequest())
    assert "private detail" not in str(error.value)
    rpc.assert_called_once()
