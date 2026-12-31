"""Isolated B-path replay. Python drives gRPC and reads MongoDB, never writes raw data."""

import argparse
import base64
import hashlib
import json
import socket
import subprocess
import tempfile
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path

import grpc
import yaml
from bson import Int64, json_util
from google.protobuf.json_format import ParseDict
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
)
from opentelemetry.proto.collector.logs.v1.logs_service_pb2_grpc import LogsServiceStub
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2_grpc import (
    TraceServiceStub,
)
from pymongo import MongoClient

HERE = Path(__file__).resolve().parent
CASE = HERE.parents[1] / "examples" / "review-wait"
P08 = CASE / "mongo"
HOST = "127.0.0.1"


def free_port():
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


@contextmanager
def running(args, log):
    with log.open("wb") as out:
        process = subprocess.Popen(args, stdout=out, stderr=out)
        try:
            yield process
            if process.poll() is not None:
                raise RuntimeError(f"{args[0]} stopped early")
        except Exception:
            print(log.read_text(errors="replace")[-2400:])
            raise
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                    raise


@contextmanager
def database(binary, work):
    port = free_port()
    data = work / "data"
    data.mkdir()
    args = [
        binary,
        "--bind_ip",
        HOST,
        "--port",
        str(port),
        "--nounixsocket",
        "--dbpath",
        str(data),
        "--wiredTigerCacheSizeGB",
        "0.25",
        "--setParameter",
        "diagnosticDataCollectionEnabled=false",
    ]
    with (
        running(args, work / "mongod.log") as proc,
        MongoClient(HOST, port, directConnection=True, serverSelectionTimeoutMS=12000) as client,
    ):
        assert client.admin.command("serverStatus")["pid"] == proc.pid
        yield client, port


@contextmanager
def collector(binary, work, db, port, baseline=False):
    address = f"{HOST}:{free_port()}"
    config = yaml.safe_load((HERE / "collector.yaml").read_text())
    config["receivers"]["otlp"]["protocols"]["grpc"]["endpoint"] = address
    exporter = config["exporters"]["mongodb"]
    exporter.update(endpoint=f"mongodb://{HOST}:{port}", database=db.name)
    if baseline:
        # Control: use the default MongoDB indexes and no field copies.
        exporter.pop("indexes")
        config["processors"].pop("transform/lab")
        for pipeline in config["service"]["pipelines"].values():
            pipeline["processors"] = ["memory_limiter"]
    conf = work / f"{db.name}.yaml"
    conf.write_text(yaml.safe_dump(config))
    flag = "--config=file:" + str(conf)
    subprocess.run([binary, "validate", flag], check=True)
    with (
        running([binary, flag], conf.with_suffix(".log")) as collector_process,
        grpc.insecure_channel(address, options=[("grpc.enable_http_proxy", 0)]) as channel,
    ):
        grpc.channel_ready_future(channel).result(timeout=12)
        assert collector_process.poll() is None
        yield channel


def decode_ids(value):
    # OTLP JSON uses hex IDs. ParseDict expects base64 for protobuf bytes.
    if isinstance(value, list):
        return [decode_ids(item) for item in value]
    if isinstance(value, dict):
        return {
            k: base64.b64encode(bytes.fromhex(v)).decode()
            if k in {"traceId", "spanId", "parentSpanId"}
            else decode_ids(v)
            for k, v in value.items()
        }
    return value


def send(channel, signal, indices=None, edit=None):
    data = json.loads((CASE / "v1" / f"otel-{signal}.json").read_text())
    if signal == "traces":
        items = data["resourceSpans"][0]["scopeSpans"][0]["spans"]
        message, stub = ExportTraceServiceRequest(), TraceServiceStub
    else:
        items = data["resourceLogs"][0]["scopeLogs"][0]["logRecords"]
        message, stub = ExportLogsServiceRequest(), LogsServiceStub
    if edit:
        edit(items)
    if indices is not None:
        items[:] = [items[n] for n in indices]
    ParseDict(decode_ids(data), message)
    ack = stub(channel).Export(message, timeout=15)
    assert ack.partial_success.ByteSize() == 0, ack
    return message.ByteSize()


def definitions():
    # Reuse the original JavaScript pipelines, including their original collection names.
    src = """
      const p08 = process.argv[1]
      require(p08 + "/aggregations.js")
      const views = require("./views.js")(require(p08 + "/mapping.json"))
      console.log(JSON.stringify({views, queries: globalThis.agentLab}))
    """
    return json.loads(subprocess.check_output(["node", "-e", src, str(P08)], cwd=HERE))


def install_views(db, defs):
    for name, opts in defs["views"].items():
        db.command("create", name, **opts)


def aggregate(db, defs, name, collection="spans"):
    return list(db[collection].aggregate(defs["queries"][name]))


def one(db, defs):
    (row,) = aggregate(db, defs, "kpis")
    assert aggregate(db, defs, "materialize") == []
    assert list(db.run_kpis.find()) == [row]
    return row


def counts(db):
    return [
        db.otel_traces.count_documents({}),
        sum(len(s["events"]) for s in db.otel_traces.find()),
        db.otel_logs.count_documents({}),
    ]


def attrs(item):
    return {a["key"]: a["value"] for a in item["attributes"]}


def add_attr(item, key, value):
    item["attributes"].append({"key": key, "value": {"stringValue": value}})


def retry(spans):
    # First attempt returns HTTP 503, followed by an accepted attempt with its own span.
    root = spans[0]
    current = next(s for s in spans if s["spanId"] == "bb00000000000003")
    first = deepcopy(current)
    first["spanId"] = "dd00000000000003"
    first["status"] = {"code": 2}
    first["attributes"] = [
        a for a in first["attributes"] if a["key"] != "gen_ai.response.finish_reasons"
    ]
    add_attr(first, "error.type", "503")
    start = int(current["startTimeUnixNano"])
    first["endTimeUnixNano"] = str(start + 4_000_000)
    current["startTimeUnixNano"] = str(start + 5_000_000)
    current["events"][0]["timeUnixNano"] = str(start + 6_000_000)
    attrs(current)["lab.attempt"]["intValue"] = "2"
    attrs(root["events"][2])["lab.attempt"]["intValue"] = "2"
    attrs(root)["lab.model_attempts"]["intValue"] = "6"
    attrs(root)["lab.retry_count"]["intValue"] = "1"
    spans.append(first)


def omit(spans):
    model = next(s for s in spans if s["spanId"] == "bb00000000000004")
    ids = attrs(model["events"][0])["lab.evidence.ids"]["arrayValue"]["values"]
    assert ids.pop() == {"stringValue": "E03"}


def invalid_lines(logs):
    def field(kv, key):
        return next(x["value"] for x in kv["kvlistValue"]["values"] if x["key"] == key)

    ref = field(logs[-1]["body"], "cited_sources")["arrayValue"]["values"][1]
    field(ref, "lines")["arrayValue"]["values"][1]["intValue"] = "16"


def truncated(spans):
    root = spans[0]
    finish = next(s for s in spans if s["spanId"] == "bb00000000000005")
    attrs(finish)["gen_ai.response.finish_reasons"]["arrayValue"]["values"][0]["stringValue"] = (
        "length"
    )
    attrs(root)["lab.phase"]["stringValue"] = "failed"
    attrs(root)["lab.stop_reason"]["stringValue"] = "output_truncated"
    add_attr(root, "error.type", "output_truncated")
    root["status"] = {"code": 2}
    root["events"].pop()


def usage_probe(spans):
    # Artificial input, isolated in its own temporary DB. There is no outbound API client.
    root = attrs(spans[0])
    root["lab.mode"]["stringValue"] = "live"
    root["lab.synthetic"]["boolValue"] = False
    root["lab.external_requests"]["intValue"] = "5"
    models = [s for s in spans if attrs(s)["gen_ai.operation.name"]["stringValue"] == "chat"]
    for span, tokens, cached in zip(models, [100, 200, 300], [0, 150, None]):
        for key, value in [
            ("input_tokens", tokens),
            ("output_tokens", 5),
            ("cache_read.input_tokens", cached),
        ]:
            if value is not None:
                span["attributes"].append(
                    {"key": "gen_ai.usage." + key, "value": {"intValue": str(value)}}
                )


def probe_time(spans):
    spans[0]["endTimeUnixNano"] = str(int(spans[0]["endTimeUnixNano"]) + 123)


def ejson(obj):
    # Preserve Int64 even for small values and for epoch times beyond JavaScript Number.
    if isinstance(obj, Int64):
        return {"$numberLong": str(obj)}
    if isinstance(obj, list):
        return [ejson(entry) for entry in obj]
    if isinstance(obj, dict):
        return {k: ejson(v) for k, v in obj.items()}
    return obj


def save(path, data):
    path.write_text(json_util.dumps(ejson(data), ensure_ascii=False, indent=2) + "\n")


def equal(actual, expected, at=""):
    # Compare structure, order, strings, integer values and nulls. Do not conflate True and 1.
    if isinstance(expected, dict):
        assert isinstance(actual, dict) and actual.keys() == expected.keys(), (at, actual, expected)
        for key, value in expected.items():
            equal(actual[key], value, at + "/" + key)
    elif isinstance(expected, list):
        assert isinstance(actual, list) and len(actual) == len(expected), (at, actual, expected)
        for i, value in enumerate(expected):
            equal(actual[i], value, at + "/" + str(i))
    else:
        assert isinstance(actual, bool) == isinstance(expected, bool) and actual == expected, (
            at,
            actual,
            expected,
        )


def pct(numerator, denominator):
    return 100 * numerator / denominator if denominator else None


def report_values(output, spans, logs):
    # Extra dictionary checks specific to this closed fixture. P08 has no evaluation/HTTP pipeline.
    k, summary = output["kpis"], output["summary"][0]
    m = k["measures"]
    (report,) = [log["body"] for log in logs if log["event_name"] == "lab.report"]
    assert report["evaluation_status"] == "pending"
    labels = [
        item["a"].get("gen_ai.evaluation.score.label")
        for item in logs
        if item["event_name"] == "gen_ai.evaluation.result"
    ]
    model_ids = {s["span_id"] for s in spans if s["a"].get("op") == "chat"}
    http = [
        s for s in spans if s["parent_span_id"] in model_ids and "http.request.method" in s["a"]
    ]
    # This comparison is limited to the fixed v1 input, which has no HTTP spans or evaluation records.
    assert not labels and not http and len(logs) == 5 and len(spans) == 10
    return {
        "K01": summary["runs"],
        "K02": summary["completion_pct"],
        "K03": m["total_ms"],
        "K04": [m["models"], m["rounds"]],
        "K05": k["external_requests"],
        "K06": m["tools"],
        "K07": m["retry_pct"],
        "K08": m["model_error_pct"],
        "K09": m["tool_success_pct"],
        "K10": m["test_failure_pct"],
        "K11": [
            m["messages"],
            m["mean_messages"],
            output["rounds"][-1]["message_count"] / output["rounds"][0]["message_count"],
        ],
        "K12": m["tool_choice_pct"],
        "K13": [m["model_ms"], m["tool_ms"], m["other_ms"]],
        "K14": m["usage_coverage_pct"],
        "K15": [m["input_tokens"], m["output_tokens"]]
        if m["usage_coverage_pct"] is not None
        else None,
        "K16": m["cache_read_pct"],
        "K17": m["next_pct"],
        "K18": m["citation_pct"],
        "K19": m["reference_pct"],
        "K20": [m["diagnosis"], m["suggestion"], report["open_question"]],
        "K21": pct(len(labels), sum(r["event_name"] == "lab.report" for r in logs)),
        "K22": pct(labels.count("correct"), len(labels)),
        "K23": k["log_link_pct"],
        "K24": m["test_gap_minutes"],
        "K25": pct(sum(s["status_code"] == 2 for s in http), len(http)),
        "K26": int(m["rule_mismatch"]),
    }


def read_p08(filename):
    return json_util.loads((P08 / filename).read_text())


def materialized(db, defs, sizes):
    return {
        "rounds": aggregate(db, defs, "rounds"),
        "inputs": aggregate(db, defs, "inputLinks"),
        "citations": aggregate(db, defs, "citationLinks"),
        "kpis": one(db, defs),
        "protobuf_bytes": sizes,
        "summary": aggregate(db, defs, "summary", "run_kpis"),
    }


def check_indices(db):
    for name, index, keys in [
        ("otel_traces", "lab_span_key", ["trace_id", "span_id"]),
        ("otel_logs", "lab_log_key", ["trace_id", "span_id", "attributes.lab_event_name"]),
    ]:
        info = db[name].index_information()[index]
        assert info["unique"] and info["key"] == [(key, 1) for key in keys]


def control(db, channel, defs):
    send(channel, "traces")
    send(channel, "logs")
    before = counts(db)
    assert before == [10, 10, 5]
    missing = sum(
        "event_name" not in row and "lab_event_name" not in row["attributes"]
        for row in db.otel_logs.find()
    )
    assert missing == 5
    assert aggregate(db, defs, "kpis", "otel_traces") == []
    send(channel, "logs")
    send(channel, "traces")
    after = counts(db)
    assert after == [20, 20, 10]
    return {"first": before, "no_log_event_name": missing, "raw_p08_rows": 0, "replay": after}


def canonical(db, channel, defs, dest, result):
    check_indices(db)
    sizes = {"logs": send(channel, "logs")}
    assert counts(db) == [0, 0, 5] and not aggregate(db, defs, "kpis")
    sizes["traces"] = send(channel, "traces")
    first = counts(db)
    assert first == [10, 10, 5]
    raw_spans = list(db.otel_traces.find().sort("start_time", 1))
    raw_logs = list(db.otel_logs.find().sort("timestamp", 1))
    metrics = {
        n: db[n].count_documents({})
        for n in db.list_collection_names()
        if n.startswith("otel_metrics_")
    }
    assert len(metrics) == 5 and not any(metrics.values())
    assert all(
        s["duration_ns"]
        == s["attributes"]["lab_end_time_unix_nano"] - s["attributes"]["lab_start_time_unix_nano"]
        for s in raw_spans
    )
    assert [r["attributes"]["lab_event_name"] for r in raw_logs] == ["lab.evidence"] * 4 + [
        "lab.report"
    ]
    spans = list(db.spans.find().sort("start_ns", 1))
    logs = list(db.logs.find().sort("time_ns", 1))
    assert all(isinstance(s["start_ns"], Int64) for s in spans)
    assert all(isinstance(r["time_ns"], Int64) for r in logs)
    ref_spans, ref_logs = read_p08("spans.json"), read_p08("logs.json")
    equal(spans, ref_spans, "spans")
    equal(logs, ref_logs, "logs")
    output = materialized(db, defs, sizes)
    golden = read_p08("query-results.json")
    equal(output, golden, "P08")
    current = report_values(output, spans, logs)
    old = report_values(golden, ref_spans, ref_logs)
    equal(current, old, "K01-K26")
    assert len(current) == 26
    absent = [key for key, value in current.items() if value is None]
    assert absent == ["K14", "K15", "K16", "K22", "K25"]
    result["kpis"] = {key: {"p08": old[key], "direct": value} for key, value in current.items()}
    result["unavailable"] = absent
    save(dest / "otel_traces.json", raw_spans)
    save(dest / "otel_logs.json", raw_logs)
    save(dest / "query-results.json", output)
    send(channel, "traces", reversed(range(10)))
    send(channel, "logs", reversed(range(5)))
    assert counts(db) == first
    equal(materialized(db, defs, sizes), golden, "redelivery")
    # A content conflict is a separate case. The exporter ignores duplicate-key errors.
    send(channel, "logs", [4], invalid_lines)
    equal(list(db.otel_logs.find().sort("timestamp", 1)), raw_logs, "conflicting duplicate")
    result["direct"] = {
        "first": first,
        "replay": counts(db),
        "empty_metrics": dict(sorted(metrics.items())),
        "measure_fields_equal": len(output["kpis"]["measures"]),
        "p08_sections_equal": list(output),
        "same_key_different_content": "acknowledged, original retained",
    }


def variant(name, db, ch, defs):
    check_indices(db)
    if name == "late":
        send(ch, "traces", reversed(range(1, 10)))
        send(ch, "logs", [4, 3, 1, 0])
        assert not aggregate(db, defs, "kpis")
        send(ch, "traces", [0])
        before = one(db, defs)
        assert before["ready"] is False and before["measures"] is None
        assert before["missing_input_links"] == 2 and before["log_link_pct"] == 80
        send(ch, "logs", [2])
        after = one(db, defs)
        equal(after, read_p08("query-results.json")["kpis"], "late recovery")
        return {"before": before, "after_ready": after["ready"], "after_pct": after["log_link_pct"]}
    edits = {
        "retry": retry,
        "omit": omit,
        "truncated": truncated,
        "nano": probe_time,
        "usage_probe": usage_probe,
    }
    send(ch, "traces", edit=edits.get(name))
    send(
        ch,
        "logs",
        range(4) if name == "truncated" else None,
        invalid_lines if name == "invalid" else None,
    )
    row = one(db, defs)
    assert row["ready"] is True
    m = row["measures"]
    if name == "nano":
        span = db.otel_traces.find_one({"parent_span_id": ""})
        delta = span["end_time"] - span["start_time"]
        assert delta.total_seconds() == 0.470
        assert span["duration_ns"] == 470000123 and m["total_ms"] == 470.000123
        return {"bson_dates_ms": delta.total_seconds() * 1000, "K03_ms": m["total_ms"]}
    if name == "truncated":
        assert row["phase"] == "failed" and row["linked_logs"] == row["expected_logs"] == 4
        assert m["citation_pct"] is None and m["decisions"] == 4
    checks = {
        "usage_probe": {
            "usage_coverage_pct": 60,
            "input_tokens": 600,
            "output_tokens": 15,
            "cache_sample_count": 2,
            "cache_read_pct": 50,
        },
        "retry": {
            "models": 6,
            "rounds": 5,
            "messages": 36,
            "retry_pct": 10,
            "model_error_pct": 16.67,
        },
        "omit": {"next_pct": 75, "citation_pct": 50},
        "truncated": {"decisions": 4, "citation_pct": None},
        "invalid": {"reference_pct": 50, "citation_pct": 50},
    }[name]
    equal({key: m[key] for key in checks}, checks, name)
    return {"ready": row["ready"], "phase": row["phase"], **{key: m[key] for key in checks}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collector", type=Path, required=True)
    parser.add_argument("--mongod", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True, help="new output directory")
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Run without -O so assertions remain enabled")
    args.out.mkdir(parents=True, exist_ok=False)
    binary = args.collector.resolve()
    defs = definitions()
    modules = yaml.safe_load(subprocess.check_output([binary, "components"]))
    (exporter,) = modules["exporters"]
    assert exporter["name"] == "mongodb" and "cd49e94cdffd" in exporter["module"]
    result = {
        "collector": modules["buildinfo"],
        "exporter": exporter,
        "binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "aggregations_sha256": hashlib.sha256((P08 / "aggregations.js").read_bytes()).hexdigest(),
    }
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        with database(args.mongod.resolve(), work) as (client, port):
            result["mongodb"] = client.server_info()["version"]
            for name in (
                "control",
                "direct",
                "late",
                "omit",
                "invalid",
                "retry",
                "truncated",
                "nano",
                "usage_probe",
            ):
                db = client["p09_" + name]
                with collector(binary, work, db, port, baseline=name == "control") as ch:
                    if name == "control":
                        result[name] = control(db, ch, defs)
                    else:
                        install_views(db, defs)
                        if name == "direct":
                            canonical(db, ch, defs, args.out, result)
                        else:
                            result[name] = variant(name, db, ch, defs)
                print("PASS", name, flush=True)
    save(args.out / "verification.json", result)
    print("P08 and B agree on all 26 entries, including five unavailable values.")


if __name__ == "__main__":
    main()
