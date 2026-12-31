"""Run Stage C through the local OTLP Collector and verify the MongoDB read path."""

import json
import subprocess
from contextlib import closing
from pathlib import Path

import verify as legacy
from bson import json_util

from agent_lab.controller import Controller
from agent_lab.evaluation import assess, evidence_shapes
from agent_lab.facts import REVISION
from agent_lab.otlp import capture, send
from agent_lab.outcomes import evaluation_counts
from agent_lab.telemetry import RULE, Telemetry

HERE = Path(__file__).resolve().parent


def definitions(rule=RULE):
    """Only generate pipeline descriptions in Node. MongoDB evaluates them."""
    code = """
      const mapping = {...require("../../examples/review-wait/mongo/mapping.json"),
                       ...require("./mapping-v11.json")}
      const views = require("./views.js").versioned(mapping)
      const queries = require("./stage-d.js")(process.argv[1], process.argv[2], JSON.parse(process.argv[3]))
      console.log(JSON.stringify({mapping, views, queries}))
    """
    args = ["node", "-e", code, REVISION, rule, json.dumps(evidence_shapes())]
    return json.loads(subprocess.check_output(args, cwd=HERE))


def query(db, defs, name="kpis", trace_id=None):
    # Resolve service/run collisions before filtering a single trace.
    stages = list(defs["queries"]["kpis" if name == "summary" else name])
    if trace_id is not None:
        stages.append({"$match": {"trace_id": trace_id}})
    if name == "summary":
        stages.extend(defs["queries"]["summary"])
    return list(db.spans_v11.aggregate(stages, maxTimeMS=15000))


def readback(db, defs, analysis_id):
    """Rebuild Stage C's observation graph using only the four Mongo views."""
    names = {short: key for key, short in defs["mapping"].items()}

    def restore(fields):
        return {names[key]: value for key, value in fields.items()}

    def read(view, condition):
        for row in db[view].find(condition, {"_id": 0, "flags": 0}):
            row["resource"] = restore(row["resource"])
            row["attributes"] = restore(row.pop("a"))
            if "kind" in row:
                row["kind"] = {1: "INTERNAL", 3: "CLIENT"}[row["kind"]]
                for event in row["events"]:
                    event["attributes"] = restore(event.pop("a"))
            yield row

    where = {"trace_id": analysis_id}
    spans = list(read("spans_v11", where))
    logs = list(read("logs_v11", where))
    (root,) = [s for s in spans if s["parent_span_id"] is None]
    run_id = root["attributes"]["lab.run_id"]
    for log in read("eval_logs_v11", {"a.run_id": run_id}):
        logs.append(log)
        spans.extend(
            read("eval_spans_v11", {"trace_id": log["trace_id"], "span_id": log["span_id"]})
        )
    # BSON Int64 becomes int (including epoch ns); booleans and doubles stay distinct.
    return json.loads(json.dumps({"spans": spans, "logs": logs}, allow_nan=False))


def compare(db, defs, trace_id, original):
    """Every field exposed by Stage C must survive; ignore storage and delivery order."""
    stored = readback(db, defs, trace_id)

    def ordered(rows):
        return sorted(json.dumps(x, sort_keys=True, allow_nan=False) for x in rows)

    for key in ("spans", "logs"):
        assert ordered(original[key]) == ordered(stored[key]), key
    assert assess(original) == assess(stored)
    (row,) = query(db, defs, trace_id=trace_id)
    assert row["counts"] == evaluation_counts(original) == evaluation_counts(stored), row
    return row


def execute(model=None, *, evaluation=True):
    with closing(Telemetry(evaluation=evaluation)) as tel:
        run = Controller(model=model, telemetry=tel)
        run.command("go", "continue", 0)
        tel.evaluate()
        snap = tel.snapshot()
        (root,) = [r for r in snap["spans"] if r["name"].startswith("invoke_agent ")]
        return root["trace_id"], snap, capture(tel)


def normal(db, channel, defs):
    trace_id, original, (spans, logs) = execute()
    sizes = {"traces": send(channel, spans), "logs": send(channel, logs)}
    assert legacy.counts(db) == [11, 10, 6]
    row = compare(db, defs, trace_id, original)
    assert row["ready"] and row["grade"] == "correct"
    result = {
        "bytes": sizes,
        "kpis": row,
        "rounds": query(db, defs, "rounds", trace_id),
        "inputs": query(db, defs, "inputLinks", trace_id),
        "citations": query(db, defs, "citationLinks", trace_id),
    }
    for key, collection, time_key in [
        ("spans", db.otel_traces, "lab_start_time_unix_nano"),
        ("logs", db.otel_logs, "lab_time_unix_nano"),
    ]:
        # Keep raw BSON integers in Extended JSON. Never round nanosecond timestamps.
        docs = sorted(collection.find(), key=lambda doc: doc["attributes"][time_key])
        result[key] = json.loads(json_util.dumps(legacy.ejson(docs)))
    (summary,) = query(db, defs, "summary", trace_id)
    result["indicators"] = indicators(result, summary)
    verify_normal(result, original)
    return result, (spans, logs), original


def indicators(data, summary):
    """Read K01–K26 from Mongo results for the single complete Mock case."""
    row = data["kpis"]
    m = row["measures"]
    rounds = data["rounds"]
    assert len(data["logs"]) == 6 and len(data["spans"]) == 11
    return {
        "K01": summary["runs"],
        "K02": summary["completion_pct"],
        "K03": m["total_ms"],
        "K04": [m["models"], m["rounds"]],
        "K05": row["external_requests"],
        "K06": m["tools"],
        "K07": m["retry_pct"],
        "K08": m["model_error_pct"],
        "K09": m["tool_success_pct"],
        "K10": m["test_failure_pct"],
        "K11": [
            m["messages"],
            m["mean_messages"],
            rounds[-1]["message_count"] / rounds[0]["message_count"],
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
        "K20": [m["diagnosis"], m["suggestion"], row["open_question"]],
        "K21": summary["evaluation_pct"],
        "K22": summary["accuracy_pct"],
        "K23": row["log_link_pct"],
        "K24": m["test_gap_minutes"],
        "K25": None,  # No HTTP instrumentation in this Mock.
        "K26": int(m["rule_mismatch"]),
    }


def verify_normal(data, original):
    """Use measured durations and Stage C grade instead of the historical fixture's constants."""
    ns = {}
    for span in original["spans"]:
        op = span["attributes"].get("gen_ai.operation.name")
        if op:
            ns[op] = ns.get(op, 0) + span["end_ns"] - span["start_ns"]
    total = ns["invoke_agent"]
    times = {
        "total_ms": total / 1e6,
        "model_ms": ns["chat"] / 1e6,
        "tool_ms": ns["execute_tool"] / 1e6,
        "other_ms": (total - ns["chat"] - ns["execute_tool"]) / 1e6,
    }
    # Compare the original 43 fields, then account for evaluation in the KPI dictionary.
    measures = legacy.read_p08("query-results.json")["kpis"]["measures"]
    legacy.equal(data["kpis"]["measures"], {**measures, **times}, "43 measures")
    reference = json_util.loads((HERE / "results/verification.json").read_text())["kpis"]
    expected = {key: value["direct"] for key, value in reference.items()}
    counts = evaluation_counts(original)
    expected.update(
        K03=times["total_ms"],
        K13=[times[k] for k in ("model_ms", "tool_ms", "other_ms")],
        K21=legacy.pct(counts["evaluated"], counts["eligible"]),
        K22=legacy.pct(counts["correct"], counts["evaluated"]),
    )
    legacy.equal(data["indicators"], expected, "K01-K26")
    assert len(data["inputs"]) == 10 and len(data["citations"]) == 2
    assert [r["message_count"] for r in data["rounds"]] == [2, 4, 6, 8, 10]
    assert [r["round"] for r in data["rounds"] if "E03" in r["input_ids"]] == [4, 5]
    assert sorted(c["ref"]["eid"] for c in data["citations"]) == ["E03", "E04"]
