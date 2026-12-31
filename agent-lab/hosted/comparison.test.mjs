import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {analyze,aggregate,compare,validateB} from "./public/comparison.mjs";

const sample=file=>JSON.parse(readFileSync(new URL("./samples/"+file+".json",import.meta.url)));
const spanRoot=r=>r.snapshot.spans.find(x=>x.attributes["gen_ai.operation.name"]==="invoke_agent");
const models=r=>r.snapshot.spans.filter(x=>x.attributes["gen_ai.operation.name"]==="chat");
const report=r=>r.snapshot.logs.find(l=>l.event_name==="lab.report");
function adjust(r,edit) {
  edit(r.state.report);
  report(r).body={...structuredClone(r.state.report),model_span_id:report(r).body.model_span_id};
}
function slot(record) {
  return {run:{status:"completed",mode:record.mode,id:record.request_id},record,sha:"1".repeat(40)};
}
function makePair(mode="mock") {
  const a=sample("guided"), b=sample("autonomous");
  for (const r of [a,b]) {
    r.request_id=crypto.randomUUID();
    // Each fixture copy represents a separate analysis and model history.
    const tid=crypto.randomUUID().replaceAll("-",""), run=crypto.randomUUID().replaceAll("-","");
    for (const x of [...r.snapshot.spans,...r.snapshot.logs]) {
      if (x.scope_name!=="agent-lab.evaluator") x.trace_id=tid;
      if ("lab.run_id" in x.attributes) x.attributes["lab.run_id"]=run;
    }
    if (mode!=="live") continue;
    r.mode=mode;
    r.http_status=200;
    r.state.external_requests=r.state.llm_call_count;
    spanRoot(r).attributes["lab.external_requests"]=r.state.external_requests;
    spanRoot(r).attributes["lab.mode"]=mode;
    for (const m of models(r)) {
      m.kind="CLIENT";
      Object.assign(m.attributes,{"gen_ai.response.model":"gpt-5.4-mini-2026-03-17",
        "gen_ai.usage.input_tokens":100,"gen_ai.usage.output_tokens":12,
        "gen_ai.usage.cache_read.input_tokens":30});
    }
    for (const s of r.snapshot.spans) delete s.attributes["gen_ai.tool.call.id"];
  }
  return {id:crypto.randomUUID(),a:slot(a),b:slot(b),sameRevision:true,mode};
}

test("real A records retain native grade while core and open policy separate",()=>{
  for (const [name,full,input,output] of [["sample7","pass",8493,243],["sample8","fail",8478,234]]) {
    const r=sample(name), before=structuredClone(r), a=analyze(r,"A");
    assert.deepEqual(r,before);
    assert.equal(a.phase,"completed");
    assert.equal(a.core,"pass");
    assert.equal(a.full,full);
    assert.equal(a.checks.question,full);
    assert.equal(a.steps.specification.round,3);
    assert.equal(a.steps.specification.firstInput,4);
    assert.equal(a.metrics.total,input+output);
    assert.equal(a.metrics.cacheRate,5888/input);
    assert.equal(a.evaluation.logs[0].attributes["gen_ai.evaluation.name"],"comparison_v1");
    assert.equal(a.evaluation.logs[0].attributes["lab.eval.model_span_id"],report(r).body.model_span_id);
    assert.notEqual(a.evaluation.spans[0].trace_id,a.traceId);
  }
});

test("mock pair links semantic milestones, not shared E numbers, with no usage inferred",()=>{
  const p=makePair(), result=compare(p);
  assert.ok(validateB(p.b.record));
  assert.ok(result.eligible);
  assert.equal(result.deltaTokens,null);
  assert.equal(result.b.metrics.cacheRate,null);
  assert.equal(result.a.steps.reproduction.round,1);
  assert.equal(result.b.steps.reproduction.round,5);
  assert.equal(result.b.steps.test.round,2);
  assert.deepEqual(result.b.steps.test.ids,["E01"]);
  assert.equal(result.b.steps.specification.cited,true);
  assert.equal(result.b.metrics.models,6);
  assert.equal(result.b.metrics.tools,5);
  assert.equal(aggregate([p]).both,1);
});

test("a correct claim with no spec, an uncited spec, and lost observations differ",()=>{
  const b=sample("autonomous");
  adjust(b,r=>{r.cited_sources=r.cited_sources.filter(c=>c.evidence_id!=="E03");});
  let x=analyze(b,"B");
  assert.equal(x.core,"fail");
  assert.equal(x.claims,"pass");
  assert.equal(x.steps.specification.inFinal,true);
  assert.equal(x.steps.specification.cited,false);
  const spec=b.snapshot.logs.find(l=>l.body.items?.[0]?.source_id==="review_wait_time.json");
  spec.body.items[0].lines=[1,2];
  x=analyze(b,"B");
  assert.equal(x.steps.specification.round,null);
  assert.equal(x.checks.specification,"fail");
  b.snapshot.logs.splice(b.snapshot.logs.indexOf(spec),1);
  x=analyze(b,"B");
  assert.equal(x.core,"unknown");
  assert.equal(x.steps.specification.inFinal,null);
  assert.equal(x.evaluation,null);
});

test("a search returning the definition counts, filenames and empty results do not",()=>{
  const b=sample("autonomous");
  const l=b.snapshot.logs.find(l=>l.body.items?.[0]?.source_id==="review_wait_time.json");
  const s=b.snapshot.spans.find(s=>s.span_id===l.span_id);
  s.name="execute_tool search_text";
  s.attributes["gen_ai.tool.name"]=l.attributes["gen_ai.tool.name"]="search_text";
  l.body.items[0].lines=[3,3];
  assert.equal(analyze(b,"B").checks.specification,"pass");
  const list=b.snapshot.logs.find(l=>l.body.outcome==="list");
  const tool=b.snapshot.spans.find(s=>s.span_id===list.span_id);
  tool.name="execute_tool search_text";
  tool.attributes["gen_ai.tool.name"]=list.attributes["gen_ai.tool.name"]="search_text";
  list.body.outcome="empty";
  assert.equal(analyze(b,"B").steps.specification.round,4);
});

test("continuous code citations combine for both agents, gaps or bare references do not",()=>{
  for (const [variant,file,id] of [["A","guided","E04"],["B","autonomous","E02"]]) {
    const r=sample(file);
    for (const [ranges,expected] of [[[[8,10],[11,13]],"pass"],[[[9,11],[10,12]],"pass"],
      [[[9,10],[12,13]],"fail"],[[null],"fail"],[[[7,12]],"unknown"]]) {
      adjust(r,rep=>{
        rep.cited_sources=rep.cited_sources.filter(c=>c.evidence_id!==id);
        for (const lines of ranges) rep.cited_sources.push({evidence_id:id,...(lines?{lines}:{})});
      });
      assert.equal(analyze(r,variant).checks.cause,expected);
    }
  }
});

test("unclear classifier output is never an affirmative observation",()=>{
  const p=makePair(), r=p.b.record;
  adjust(r,x=>{x.open_question="unknown";});
  assert.equal(compare(p).b.core,"pass");
  assert.equal(compare(p).b.full,"unknown");
  assert.equal(aggregate([p]).b.fullValid,0);
  adjust(r,x=>{x.diagnosis_code="unknown";});
  assert.equal(compare(p).reason,"ungraded");
  assert.equal(aggregate([p]).b.semanticUnknown,1);
  adjust(r,x=>{x.suggestion_code="request_more_evidence";});
  assert.equal(compare(p).b.core,"fail");
  assert.equal(aggregate([p]).aOnly,1);
});

test("B wire rejects raw content, unregistered values, broken parentage and counter mismatches",()=>{
  for (const mutate of [
    r=>{r.extra="free text";},r=>{r.state.report.extra="free text";},
    r=>{r.snapshot.logs[0].body.input="query";},
    r=>{r.snapshot.logs[1].body.items[0].source_id="secrets";},
    r=>{r.snapshot.logs[1].body.items[0].facts={query:"query"};},
    r=>{r.snapshot.logs[1].attributes["lab.round"]=4;},
    r=>{r.snapshot.spans[0].attributes["gen_ai.response.model"]="private";},
    r=>{r.snapshot.spans[0].events[0].attributes["lab.evidence.ids"]=["E01"];},
    r=>{r.snapshot.spans[0].events[0].extra="raw";},
    r=>{r.snapshot.spans[0].parent_span_id=null;},
    r=>{r.snapshot.logs[0].trace_id="f".repeat(32);},
    r=>{report(r).body.model_span_id=models(r)[0].span_id;},
    r=>{r.state.retry_count+=1;},
    r=>{spanRoot(r).attributes["lab.source.revision"]="f".repeat(40);},
    r=>{spanRoot(r).events[0].attributes["lab.attempt"]=2;},
    r=>{r.snapshot.spans.at(-1).scope_version="1.1.0";},
    r=>{r.snapshot.logs.pop();}
  ]) {
    const b=sample("autonomous"); mutate(b);
    assert.equal(validateB(b),false,String(mutate));
    assert.equal(analyze(b,"B").phase,"pending");
  }
});

test("exact retransmission collapses, conflicting logs and mismatched evaluation are pending",()=>{
  const pair=makePair(), b=pair.b.record;
  b.snapshot.logs.push(structuredClone(b.snapshot.logs[0]));
  b.snapshot.spans.push(structuredClone(b.snapshot.spans[0]));
  const x=analyze(b,"B");
  assert.equal(x.core,"pass");
  assert.equal(x.metrics.models,6);
  pair.b.evaluation=x.evaluation;
  assert.deepEqual(compare(pair).b.evaluation,x.evaluation);
  pair.b.evaluation.logs[0].attributes["lab.run_id"]="0".repeat(32);
  assert.equal(compare(pair).reason,"telemetry");
  b.snapshot.logs.at(-1).body.truncated=true;
  assert.equal(validateB(b),false);
});

test("503 then success keeps time delta and partial usage but suppresses token delta",()=>{
  const pair=makePair("live"), a=pair.a.record;
  const orig=models(a)[0], retry=structuredClone(orig);
  retry.span_id="f".repeat(16);
  retry.attributes["lab.attempt"]=2;
  for (const k of Object.keys(orig.attributes)) {
    if (k.startsWith("gen_ai.usage.") || k.startsWith("gen_ai.response.")) delete orig.attributes[k];
  }
  orig.attributes["error.type"]="503";
  orig.status_code=2;
  spanRoot(a).events[0].attributes["lab.attempt"]=2;
  a.snapshot.spans.push(retry);
  for (const [key,attr] of [["llm_call_count","lab.model_attempts"],["external_requests","lab.external_requests"],
    ["retry_count","lab.retry_count"]]) spanRoot(a).attributes[attr]=++a.state[key];
  const s=aggregate([pair]);
  assert.equal(s.msPairs,1);
  assert.equal(s.tokenPairs,0);
  assert.equal(s.a.models,6);
  assert.equal(s.a.input,500);
  assert.equal(s.a.partialTokens,560);
  assert.equal(s.a.usageKnown,5);
  assert.equal(s.a.perSuccess,null);
  assert.equal(s.a.usageExcluded,1);
  assert.equal(s.b.perSuccess,672);
  assert.equal(s.b.usageExcluded,0);
});

test("cache weights matched attempts and distinguishes zero from missing",()=>{
  const pair=makePair("live"), a=models(pair.a.record);
  delete a[0].attributes["gen_ai.usage.cache_read.input_tokens"];
  a[1].attributes["gen_ai.usage.cache_read.input_tokens"]=0;
  a[1].attributes["gen_ai.usage.input_tokens"]=200;
  const s=aggregate([pair]);
  assert.equal(s.a.cacheKnown,4);
  assert.equal(s.a.cacheRate,90/500);
  assert.equal(s.medianTokens,12);
  assert.equal(s.a.perSuccess,660);
});

test("pairing never crosses versions, modes or duplicate assignments",()=>{
  const pair=makePair("live");
  assert.equal(compare({...pair,sameRevision:false}).reason,"revision");
  assert.throws(()=>aggregate([pair,pair]));
  assert.throws(()=>aggregate([pair,makePair()]));
  models(pair.b.record)[2].attributes["gen_ai.response.model"]="gpt-5.4-mini-2026-04-01";
  assert.equal(compare(pair).reason,"model");
  delete models(pair.b.record)[2].attributes["gen_ai.response.model"];
  assert.equal(compare(pair).reason,"model");
  pair.a.run.id=pair.b.run.id;
  assert.equal(compare(pair).reason,"invalid");
});

test("unknown receipt stays in assigned denominator and costs are not falsely complete",()=>{
  const pairs=Array.from({length:4},()=>makePair("live"));
  pairs[3].b={run:{status:"unknown"}};
  const s=aggregate(pairs);
  assert.equal(s.b.assigned,4);
  assert.equal(s.b.started,3);
  assert.equal(s.b.success,3);
  assert.equal(s.b.unconfirmed,1);
  assert.equal(s.b.perSuccess,null);
  assert.equal(s.b.partialTokens,3*672);
  assert.equal(s.excluded,1);
  assert.equal(s.both,3);
  assert.equal(s.a.success,4);
  assert.equal(aggregate([]).medianTokens,null);
});

test("disjoint reads may supply contiguous proof but an execution result cannot fill source gaps",()=>{
  const b=sample("autonomous");
  const list=b.snapshot.logs.find(l=>l.body.outcome==="list");
  const first=b.snapshot.spans.find(s=>s.span_id===list.span_id);
  first.name="execute_tool read_file";
  first.attributes["gen_ai.tool.name"]=list.attributes["gen_ai.tool.name"]="read_file";
  list.body.outcome="content";
  list.body.items.push({kind:"lines",source_id:"review.py",evidence_id:"E01",lines:[8,10],facts:{}});
  const input=b.snapshot.logs.find(l=>l.body.items?.[0]?.kind==="lines" &&
    l.body.items[0].source_id==="test_review.py").body.items[0];
  const code=b.snapshot.logs.find(l=>l!==list && l.body.items?.[0]?.source_id==="review.py").body.items[0];
  code.lines=[11,13];
  const refs=[];
  for (const l of b.snapshot.logs) {
    if (!l.body.items) continue;
    l.body.items[0].evidence_id="E0"+(refs.length+1);
    refs.push(l.body.items[0].evidence_id);
  }
  for (const m of models(b)) {
    m.events[0].attributes["lab.evidence.ids"]=refs.slice(0,m.attributes["lab.round"]-1);
  }
  adjust(b,r=>{r.cited_sources=[
    {evidence_id:"E01",lines:[8,10]}, {evidence_id:"E03",lines:[11,13]},
    {evidence_id:"E04",lines:[3,3]}
  ];});
  assert.equal(analyze(b,"B").core,"pass");
  input.lines=[15,23];
  assert.equal(analyze(b,"B").checks.reproduction,"fail");
  adjust(b,r=>{r.cited_sources[1].lines=[12,13]});
  assert.equal(analyze(b,"B").checks.cause,"fail");
  assert.equal(analyze(b,"B").steps.implementation.partialCitation,true);
});

test("a failed billable analysis contributes usage and no score",()=>{
  const pair=makePair("live"), b=pair.b.record;
  const root=spanRoot(b), last=models(b).at(-1);
  Object.assign(root.attributes,{"lab.phase":"failed","lab.stop_reason":"output_truncated",
    "error.type":"output_truncated"});
  root.status_code=2;
  root.events.pop();
  last.attributes["gen_ai.response.finish_reasons"]=["length"];
  b.snapshot.logs=b.snapshot.logs.filter(l=>l.event_name!=="lab.report");
  b.grade={status:"ineligible"};
  Object.assign(b.state,{phase:"failed",stop_reason:"output_truncated",report:null,message_count:12});
  pair.b.run.status="failed";
  assert.equal(validateB(b),true);
  assert.equal(compare(pair).reason,"failed");
  assert.equal(compare(pair).b.evaluation,null);
  const group=aggregate([pair]);
  assert.equal(group.b.started,1);
  assert.equal(group.b.failed,1);
  assert.equal(group.b.reports,0);
  assert.equal(group.b.partialTokens,672);
  assert.equal(group.b.perSuccess,null);
  assert.equal(group.both,0);
});
