"""Lossless local inspection of the lab's fields, not an OTLP wire encoder."""

import json

from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import InMemoryLogRecordExporter, SimpleLogRecordProcessor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.sdk.trace.sampling import ALWAYS_ON
from opentelemetry.trace import format_span_id, format_trace_id

VERSION = "1.1.0"


def _common(record, context):
    scope = record.instrumentation_scope
    return {
        "trace_id": format_trace_id(context.trace_id),
        "span_id": format_span_id(context.span_id),
        "scope_name": scope.name,
        "scope_version": scope.version,
        "resource": dict(record.resource.attributes),
    }


def _span(span):
    return {
        **_common(span, span.context),
        "name": span.name,
        "parent_span_id": format_span_id(span.parent.span_id) if span.parent else None,
        "kind": span.kind.name,
        "start_ns": span.start_time,
        "end_ns": span.end_time,
        "status_code": span.status.status_code.value,
        "attributes": dict(span.attributes),
        "events": [
            {"name": e.name, "time_ns": e.timestamp, "attributes": dict(e.attributes)}
            for e in span.events
        ],
    }


def _log(record):
    log = record.log_record
    return {
        **_common(record, log),
        "event_name": log.event_name,
        "time_ns": log.timestamp,
        "observed_ns": log.observed_timestamp,
        "severity_number": log.severity_number.value,
        "severity_text": log.severity_text,
        "attributes": dict(log.attributes),
        "body": log.body,
    }


class Signals:
    """Two isolated in-memory SDK pipelines. Never install process-wide providers."""

    def __init__(self):
        resource = Resource({"service.name": "agent-lab", "lab.schema.version": VERSION})
        self.traces = TracerProvider(resource=resource, sampler=ALWAYS_ON, shutdown_on_exit=False)
        self.logs = LoggerProvider(resource=resource, shutdown_on_exit=False)
        self._spans = InMemorySpanExporter()
        self._logs = InMemoryLogRecordExporter()
        self.traces.add_span_processor(SimpleSpanProcessor(self._spans))
        self.logs.add_log_record_processor(SimpleLogRecordProcessor(self._logs))

    def finished(self):
        """Read both SDK batches after the single-run controller has stopped."""
        return self._spans.get_finished_spans(), self._logs.get_finished_logs()

    def snapshot(self):
        spans, logs = self.finished()
        data = {
            "spans": [_span(s) for s in spans],
            "logs": [_log(r) for r in logs],
        }
        # Normalize SDK tuples and detach nested bodies before evaluation or display.
        return json.loads(json.dumps(data, allow_nan=False))

    def close(self):
        self.traces.shutdown()
        self.logs.shutdown()
