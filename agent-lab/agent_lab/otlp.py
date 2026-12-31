"""Stage D. Encode completed SDK signals and send them to the local Collector."""

import grpc
from opentelemetry.exporter.otlp.proto.common.log_encoder import encode_logs
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceRequest
from opentelemetry.proto.collector.logs.v1.logs_service_pb2_grpc import LogsServiceStub
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2_grpc import TraceServiceStub

from .signals import Signals


def capture(signals: Signals) -> tuple[ExportTraceServiceRequest, ExportLogsServiceRequest]:
    """Take a fresh copy for transport, never the controller's memory or inspection JSON."""
    spans, logs = signals.finished()
    return encode_spans(spans), encode_logs(logs)


def send(channel: grpc.Channel, message, *, timeout=15) -> int:
    """One bounded RPC per request. Return protobuf payload bytes on complete acceptance."""
    if isinstance(message, ExportTraceServiceRequest):
        stub = TraceServiceStub(channel)
    elif isinstance(message, ExportLogsServiceRequest):
        stub = LogsServiceStub(channel)
    else:
        raise TypeError("expected OTLP trace or log request")
    try:
        response = stub.Export(message, timeout=timeout)
    except grpc.RpcError:
        raise RuntimeError("OTLP export failed") from None
    if response.partial_success.ByteSize():
        raise RuntimeError("OTLP partial success")
    return message.ByteSize()
