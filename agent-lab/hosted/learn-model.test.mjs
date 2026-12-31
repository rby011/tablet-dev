import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {timeline,evidenceItems} from "./public/learn-model.mjs";

const sample=name=>JSON.parse(readFileSync(new URL("./samples/"+name+".json",import.meta.url)));

test("guided calls connect the actual model, root decision, tool log and following input",()=>{
  for (const name of ["guided","sample7","sample8"]) {
    const record=sample(name), {spans,logs}=record.snapshot;
    spans.reverse();
    logs.reverse();
    const original=structuredClone(record);
    const {root,rounds}=timeline(record,"A");
    assert.deepEqual(record,original);
    assert.equal(root.scope_name,"agent-lab.design");
    assert.deepEqual(rounds.map(r=>r.messages),[2,4,6,8,10]);
    assert.deepEqual(rounds.map(r=>r.nextMessages),[4,6,8,10,11]);
    const third=rounds[2];
    assert.equal(third.model.parent_span_id,root.span_id);
    assert.equal(third.ready,third.model.events[0]);
    assert.equal(third.decision,root.events[2]);
    assert.equal(third.tool.parent_span_id,root.span_id);
    assert.equal(third.result,logs.find(l=>l.span_id===third.tool.span_id));
    assert.deepEqual(third.before,["E01","E02"]);
    assert.deepEqual(third.added,["E03"]);
    assert.deepEqual(evidenceItems(third.result),[{id:"E03",source:"KPI-001",kind:"spec",
      lines:null,facts:{first_human_only:true,exclude_bot:true}}]);
    assert.deepEqual(third.after,["E01","E02","E03"]);
    assert.equal(third.after,rounds[3].ready.attributes["lab.evidence.ids"]);
    const last=rounds.at(-1);
    assert.equal(last.tool,null);
    assert.equal(last.result,null);
    assert.equal(last.report.span_id,root.span_id);
    assert.equal(last.report.body.model_span_id,last.model.span_id);
    assert.deepEqual(last.before,last.after);
    assert.deepEqual(evidenceItems(last.report),[]);
  }
});

test("autonomous list appends messages without evidence, lookups keep original facts",()=>{
  const record=sample("autonomous");
  const {rounds}=timeline(record,"B");
  assert.equal(rounds.length,6);
  const first=rounds[0];
  assert.equal(first.result.body.outcome,"list");
  assert.deepEqual([first.before,first.added,first.after],[[],[],[]]);
  assert.equal(first.nextMessages,4);
  assert.deepEqual(evidenceItems(rounds[1].result),[{id:"E01",kind:"lines",
    source:"test_review.py",lines:[15,24],facts:{}}]);
  assert.deepEqual(evidenceItems(rounds[4].result),[{id:"E04",kind:"test",
    source:"test_review.py",lines:[24,24],facts:{actual_minutes:3,expected_minutes:30}}]);
  assert.equal(rounds.at(-1).nextMessages,13);
  assert.equal(rounds[1].model.attributes["gen_ai.usage.input_tokens"],undefined);
});

test("a single search can insert several evidence IDs at once",()=>{
  const record=sample("autonomous");
  const {rounds}=timeline(record,"B");
  const {tool,result}=rounds[4];
  tool.name="execute_tool search_text";
  tool.attributes["gen_ai.tool.name"]=result.attributes["gen_ai.tool.name"]="search_text";
  delete tool.attributes["lab.test.status"];
  result.body.items=[4,5].map(n=>({evidence_id:"E0"+n,kind:"lines",
    source_id:"review.py",lines:[n,n],facts:{}}));
  rounds[5].ready.attributes["lab.evidence.ids"].push("E05");
  const updated=timeline(record,"B").rounds[4];
  assert.deepEqual(updated.added,["E04","E05"]);
  assert.deepEqual(updated.after,["E01","E02","E03","E04","E05"]);
});

test("model and tool retries are independent and exact retransmissions collapse",()=>{
  const record=sample("sample7");
  const {root,rounds:[first,second]}=timeline(record,"A");
  function retry(span,id,error) {
    const failed=structuredClone(span);
    failed.span_id=id;
    failed.status_code=2;
    failed.attributes["error.type"]=error;
    span.attributes["lab.attempt"]=2;
    record.snapshot.spans.push(failed);
    return failed;
  }
  const model=retry(first.model,"e".repeat(16),"503");
  for (const k of Object.keys(model.attributes))
    if (k.startsWith("gen_ai.usage.") || k.startsWith("gen_ai.response.")) delete model.attributes[k];
  first.decision.attributes["lab.attempt"]=2;
  const tool=retry(second.tool,"f".repeat(16),"startup_transient");
  delete tool.attributes["lab.evidence.id"];
  tool.attributes["lab.execution_status"]="failed";
  second.result.attributes["lab.attempt"]=2;
  root.attributes["lab.model_attempts"]=++record.state.llm_call_count;
  root.attributes["lab.external_requests"]=++record.state.external_requests;
  root.attributes["lab.tool_attempts"]=++record.state.tool_call_count;
  root.attributes["lab.retry_count"]=record.state.retry_count=2;
  record.snapshot.spans.push(structuredClone(first.model));
  record.snapshot.logs.push(structuredClone(first.result));
  const {rounds}=timeline(record,"A");
  assert.equal(rounds.length,6);
  assert.equal(rounds[0].model,model);
  assert.equal(rounds[0].decision,null);
  assert.equal(rounds[0].nextMessages,2);
  assert.equal(rounds[0].tool,null);
  assert.deepEqual(rounds[0].added,[]);
  assert.equal(rounds[1].attempt,2);
  assert.equal(rounds[1].tool,first.tool);
  assert.equal(rounds[2].attempt,1);
  assert.deepEqual(rounds[2].tools,[tool,second.tool]);
  assert.equal(rounds[2].result,second.result);
});

test("a terminal timeout can leave logged evidence out of memory",()=>{
  const record=sample("autonomous");
  const {root,rounds:[,second]}=timeline(record,"B");
  record.snapshot.spans=record.snapshot.spans.filter(s=>s===root || s.attributes["lab.round"]<=2);
  record.snapshot.logs=record.snapshot.logs.filter(l=>l.attributes["lab.round"]<=2);
  root.status_code=2;
  root.events.length=2;
  Object.assign(root.attributes,{"lab.phase":"failed","lab.stop_reason":"time_limit",
    "error.type":"time_limit","lab.model_attempts":2,"lab.tool_attempts":2});
  Object.assign(record.state,{phase:"failed",stop_reason:"time_limit",report:null,
    round:2,llm_call_count:2,tool_call_count:2,message_count:4});
  record.grade={status:"ineligible"};
  const row=timeline(record,"B").rounds.at(-1);
  assert.equal(row.result,second.result);
  assert.deepEqual(row.added,["E01"]);
  assert.deepEqual(row.after,[]);
  assert.equal(row.report,null);
  assert.equal(row.nextMessages,4);
});

test("missing data, wrong variants and mismatched context never become sample steps",()=>{
  for (const [name,variant] of [["guided","A"],["autonomous","B"]]) {
    const record=sample(name), empty={root:null,rounds:[]};
    assert.deepEqual(timeline(null,variant),empty);
    assert.deepEqual(timeline(record,"C"),empty);
    assert.deepEqual(timeline(record,variant==="A"?"B":"A"),empty);
    record.snapshot.logs[0].trace_id="b".repeat(32);
    assert.deepEqual(timeline(record,variant),empty);
  }
});
