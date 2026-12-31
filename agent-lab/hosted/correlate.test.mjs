import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {runInNewContext} from "node:vm";

const read = path => readFileSync(new URL(path,import.meta.url),"utf8");
const correlate = runInNewContext(read("./public/correlate.js")+"\ncorrelate");
const sample = (n=7) => JSON.parse(read("./samples/sample"+n+".json")).snapshot;
const checkComplete = result => {
  for (const rows of Object.values(result.unmatched)) assert.equal(rows.length,0);
};

test("both Live snapshots pair actual objects across traces, independent of SDK export order",()=>{
  for (const n of [7,8]) {
    const snapshot = sample(n);
    const {spans,logs} = snapshot;
    const [model,tool] = spans;
    const [root,evaluator] = spans.slice(-2);
    const [report,score] = logs.slice(-2);
    const evidence = logs.slice(0,4);
    spans.reverse();
    logs.reverse();
    const original = structuredClone(snapshot);
    const result = correlate(snapshot);
    const {steps} = result;
    assert.deepEqual(snapshot,original);
    assert.equal(result.root,root);
    assert.equal(steps.length,5);
    assert.equal(steps[0].model,model);
    assert.equal(steps[0].inputEvent,model.events[0]);
    assert.equal(steps[0].tools[0].span,tool);
    assert.equal(steps[0].tools[0].logs[0],evidence[0]);
    steps.forEach((step,i)=>{
      assert.equal(step.decision,root.events[i]);
      assert.equal(step.inputs.length,i);
      step.inputs.forEach((input,j)=>assert.equal(input.log,evidence[j]));
      assert.equal(step.report,i===4 ? report : null);
      assert.equal(step.evaluation?.log,i===4 ? score : undefined);
    });
    assert.equal(steps[4].evaluation.span,evaluator);
    assert.notEqual(evaluator.trace_id,root.trace_id);
    checkComplete(result);
  }
});

test("model and tool retries have independent counters and keep nanosecond order",()=>{
  const snapshot = sample();
  const [model,tool] = snapshot.spans;
  const root = snapshot.spans.at(-2);
  const failure = (span,id) => ({...structuredClone(span),span_id:id,status_code:2,
    start_ns:String(BigInt(span.start_ns)-1n),end_ns:span.start_ns});
  const unavailable = failure(model,"00000000000000ab");
  const transient = failure(tool,"00000000000000ac");
  transient.attributes["lab.execution_status"]="failed";
  delete transient.attributes["lab.evidence.id"];
  snapshot.spans.push(unavailable);
  model.attributes["lab.attempt"]=2;
  root.events[0].attributes["lab.attempt"]=2;
  let result = correlate(snapshot);
  assert.equal(result.steps[0].model,unavailable);
  assert.equal(result.steps[0].decision,null);
  assert.equal(result.steps[0].tools.length,0);
  assert.equal(result.steps[1].decision,root.events[0]);
  assert.equal(result.steps[1].tools[0].span,tool);
  checkComplete(result);
  snapshot.spans.push(transient);
  tool.attributes["lab.attempt"]=2;
  snapshot.logs[0].attributes["lab.attempt"]=2;
  result = correlate(snapshot);
  const [first,second] = result.steps[1].tools;
  assert.equal(first.span,transient);
  assert.equal(first.logs.length,0);
  assert.equal(second.logs[0],snapshot.logs[0]);
  assert.equal(result.steps[2].inputs[0].span,tool);
  checkComplete(result);
});

test("a missing or mismatched decision never lends a tool to a different model",()=>{
  for (const change of [d=>d.attributes["lab.attempt"]++, d=>delete d.attributes["lab.round"],
    d=>d.name="other"]) {
    const snapshot = sample();
    const decision = snapshot.spans.at(-2).events[0];
    change(decision);
    const {steps,unmatched} = correlate(snapshot);
    assert.equal(steps[0].decision,null);
    assert.equal(steps[0].tools.length,0);
    assert.ok(unmatched.events.includes(decision));
    assert.ok(unmatched.spans.includes(snapshot.spans[1]));
    assert.ok(unmatched.logs.includes(snapshot.logs[0]));
  }
});

test("cross-trace, foreign run and inconsistent evidence never populate subsequent inputs",()=>{
  for (const change of [
    l=>l.trace_id="a".repeat(32), l=>l.span_id="b".repeat(16),
    l=>delete l.attributes["lab.run_id"], l=>l.attributes["lab.run_id"]="c".repeat(32),
    l=>l.attributes["lab.round"]++, l=>l.attributes["lab.attempt"]++,
    l=>l.attributes["gen_ai.tool.name"]="other", l=>l.attributes["lab.evidence.id"]="other"
  ]) {
    const snapshot = sample();
    change(snapshot.logs[0]);
    const {steps,unmatched} = correlate(snapshot);
    assert.equal(steps[0].tools[0].logs.length,0);
    assert.equal(steps[1].inputs.length,0);
    assert.equal(steps[4].inputs.length,3);
    assert.equal(unmatched.logs[0],snapshot.logs[0]);
  }
});

test("duplicate keys and future evidence cannot manufacture a causal link",()=>{
  const snapshot = sample();
  snapshot.spans[0].events[0].attributes["lab.evidence.ids"]=["E03"];
  snapshot.logs.push(structuredClone(snapshot.logs[0]));
  snapshot.spans.push(structuredClone(snapshot.spans[3]));
  const {steps,unmatched} = correlate(snapshot);
  assert.equal(steps[0].inputs.length,0);
  assert.equal(steps[0].tools[0].logs.length,0);
  assert.equal(steps[1].tools.length,0);
  assert.equal(unmatched.spans.length,2);
  assert.equal(unmatched.logs.length,3);
});

test("evaluation requires the accepted report and matching run, trace, span and model references",()=>{
  for (const change of [
    (r,l)=>l.attributes["lab.eval.model_span_id"]="e".repeat(16),
    (r,l)=>l.attributes["lab.run_id"]="d".repeat(32),
    (r,l)=>l.trace_id=r.trace_id, (r,l)=>l.span_id=r.span_id,
    r=>delete r.body.model_span_id, r=>r.attributes["lab.round"]--
  ]) {
    const snapshot = sample();
    const [report,score] = snapshot.logs.slice(-2);
    change(report,score);
    const {steps,unmatched} = correlate(snapshot);
    assert.equal(steps[4].evaluation,null);
    assert.ok(unmatched.logs.includes(score));
    assert.ok(unmatched.spans.includes(snapshot.spans.at(-1)));
  }
});

test("wrong parent or absent root keeps unmatched data visible, never silently linked",()=>{
  const snapshot = sample();
  snapshot.spans[0].parent_span_id=null;
  const result = correlate(snapshot);
  assert.equal(result.steps.length,4);
  assert.ok(result.unmatched.spans.includes(snapshot.spans[0]));
  assert.ok(result.unmatched.events.includes(snapshot.spans[0].events[0]));
  snapshot.spans.splice(-2,1);
  const orphaned = correlate(snapshot);
  assert.equal(orphaned.root,null);
  assert.equal(orphaned.steps.length,0);
  assert.equal(orphaned.unmatched.logs.length,snapshot.logs.length);
  assert.equal(orphaned.unmatched.spans.length,snapshot.spans.length);
});
