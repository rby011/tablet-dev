import assert from "node:assert/strict";
import test from "node:test";
import {timeline} from "./public/learn-model.mjs";
import {dataView,flowView,roundLabel,stages} from "./public/learn-view.mjs";
import {systemView} from "./public/learn-system.mjs";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};
import live from "./samples/sample7.json" with {type:"json"};

const a=timeline(guided,"A"), b=timeline(autonomous,"B");
const clean=html=>assert.doesNotMatch(html,/undefined|NaN|\[object Object\]|<script\b/i);

test("the guided specification step connects the two sibling spans and their signals",()=>{
  const r=a.rounds[2], nodes=stages(a.root,r);
  assert.deepEqual(nodes.map(s=>s.type),["Event","Span","Event","Span","Log"]);
  assert.deepEqual(nodes.map(s=>s.obj),[r.ready,r.model,r.decision,r.tool,r.result]);
  assert.deepEqual(nodes.map(s=>s.owner),[r.model,r.model,a.root,r.tool,r.tool]);
  assert.equal(nodes[3].action,"read_spec");
  assert.equal(roundLabel(r),roundLabel(b.rounds[3]));
  assert.notEqual(roundLabel(r),roundLabel(b.rounds[2]));
  const html=flowView(a,2,4);
  assert.match(html,/lab\.evidence/);
  assert.match(html,/KPI-001/);
  assert.match(html,/data-origin="2"[^>]*>E03</);
  assert.match(html,/data-round="3"/);
  assert.match(html,/M07[\s\S]*M08/);
  assert.doesNotMatch(html,/M09|E04/);
  assert.match(flowView(a,3,0),/lab\.evidence\.ids[\s\S]*E03/);
});

test("a file listing has a log and a longer conversation with no new evidence ID",()=>{
  const html=flowView(b,0,4);
  assert.match(html,/list_files/);
  assert.match(html,/lab\.tool\.result/);
  assert.match(html,/body\.outcome/);
  assert.match(html,/M03[\s\S]*M04/);
  assert.doesNotMatch(html,/data-origin=|E01|M05/);
  assert.match(flowView(b,3,4),/review_wait_time\.json/);
});

test("the final report attaches to the root and references its originating model",()=>{
  for (const t of [a,b]) {
    const i=t.rounds.length-1, row=t.rounds[i], nodes=stages(t.root,row);
    assert.deepEqual(nodes.map(s=>s.key),["memory","model","decision","result"]);
    assert.equal(nodes.at(-1).owner,t.root);
    assert.equal(nodes.at(-1).obj,row.report);
    const html=flowView(t,i,nodes.length-1);
    assert.match(html,/lab\.report/);
    assert.match(html,/body\.cited_sources/);
    assert.ok(html.includes(row.model.span_id));
    assert.doesNotMatch(html,/data-round=|execute_tool/);
  }
});

test("each flow step and data focus renders for both agents and a real usage snapshot",()=>{
  for (const t of [a,b,timeline(live,"A")]) {
    for (const [i,r] of t.rounds.entries()) {
      assert.ok(roundLabel(r));
      const root=dataView(t,i,-1);
      clean(root);
      assert.ok(root.includes(t.root.trace_id));
      assert.ok(root.includes(t.root.span_id));
      for (const [k,s] of stages(t.root,r).entries()) {
        const flow=flowView(t,i,k), data=dataView(t,i,k);
        clean(flow);
        clean(data);
        assert.ok(flow.includes(s.name));
        assert.ok(data.includes(s.name));
        const path={Span:"snapshot.spans[]",Event:"snapshot.spans[].events[]",Log:"snapshot.logs[]"};
        assert.ok(data.includes(path[s.type]));
        assert.ok(data.includes(s.owner.span_id));
        if (s.type==="Log") {
          assert.match(data,/log\.span_id/);
          assert.match(data,/log\.trace_id/);
        }
        const selected=flow.match(/<button[^>]*data-step="\d+"[^>]*aria-pressed="true"[^>]*>/g);
        assert.equal(selected?.length,1);
        assert.ok(selected[0].includes('data-step="'+k+'"'));
      }
    }
  }
});

test("a failed model attempt has no decision or downstream tool in the active trace tree",()=>{
  const record=structuredClone(autonomous), previous=timeline(record,"B");
  const {root,rounds:[first]}=previous;
  const failed=structuredClone(first.model);
  failed.span_id="e".repeat(16);
  failed.status_code=2;
  failed.attributes["error.type"]="503";
  delete failed.attributes["gen_ai.response.finish_reasons"];
  first.model.attributes["lab.attempt"]=first.decision.attributes["lab.attempt"]=2;
  record.snapshot.spans.push(failed);
  root.attributes["lab.model_attempts"]=++record.state.llm_call_count;
  root.attributes["lab.retry_count"]=++record.state.retry_count;
  const t=timeline(record,"B");
  assert.deepEqual(stages(t.root,t.rounds[0]).map(n=>n.key),["memory","model"]);
  assert.doesNotMatch(flowView(t,0,1),/execute_tool|lab\.tool\.result/);
  assert.match(dataView(t,0,1),/503/);
  assert.match(dataView(t,1,3),/execute_tool list_files/);
});

test("the detail panel escapes dynamic names even after validation",()=>{
  const t=structuredClone(a);
  t.rounds[2].tool.name='</code><script>"unsafe" &</script>';
  for (const render of [flowView,dataView]) {
    const html=render(t,2,3);
    clean(html);
    assert.match(html,/&lt;script&gt;/);
    assert.match(html,/&amp;/);
  }
});

test("hosted SDK snapshots and local OTLP export have separate, selectable pipelines",()=>{
  const hosted=systemView(), local=systemView("local");
  for (const html of [hosted,local]) {
    clean(html);
    assert.match(html,/trace_id \+ span_id/);
    assert.match(html,/OTel SDK/);
  }
  assert.match(hosted,/data-lane="hosted" aria-pressed="true"/);
  assert.match(hosted,/GitHub Actions[\s\S]*TABLET_PART[\s\S]*runs\.record/);
  assert.doesNotMatch(hosted,/otel_traces|otel_logs/);
  assert.match(local,/data-lane="local" aria-pressed="true"/);
  assert.match(local,/OTLP[\s\S]*gRPC[\s\S]*MongoDB Exporter[\s\S]*otel_traces[\s\S]*otel_logs/);
  assert.doesNotMatch(local,/runs\.record|TABLET_PART/);
});
