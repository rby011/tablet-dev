import assert from "node:assert/strict";
import test from "node:test";
import {timeline} from "./public/learn-model.mjs";
import {ioFor} from "./public/learn-io.mjs";
import {esc,mapView,rootNode,roundLabel,stages} from "./public/learn-view.mjs";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};
import live from "./samples/sample7.json" with {type:"json"};

const a=timeline(guided,"A"), b=timeline(autonomous,"B");
const clean=html=>assert.doesNotMatch(html,/undefined|NaN|\[object Object\]|<script\b/i);
function between(html,start,end){
  const pos=html.indexOf(start), stop=html.indexOf(end,pos+start.length);
  assert.ok(pos>=0 && stop>pos,start);
  return html.slice(pos,stop);
}
function panels(t,i,k,options){
  const html=mapView(t,i,k,options);
  clean(html);
  assert.ok(html.includes('data-selected="'+k+'" data-round-index="'+i+'"'));
  const section=cls=>between(html,'<section class="'+cls+'"','</section>');
  return {
    board:section("board"), input:section("pane inputs"), signal:section("pane telemetry"),
    tree:section("pane structure"), memory:section("memory-card"),
    route:between(html,'<section class="route"','<details id="systems"'),
    raw:between(html,'<details id="raw"','</details>'),
    waterfall:between(html,'<details id="waterfall"','</details>')
  };
}
const buttons=html=>html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)??[];
const active=html=>buttons(html).filter(button=>button.includes('aria-pressed="true"'));
const contains=(html,value)=>assert.ok(html.includes(esc(value)),"Missing "+value);

test("the guided specification step connects sibling spans, result log and next request",()=>{
  const r=a.rounds[2], nodes=stages(a.root,r);
  assert.deepEqual(nodes.map(s=>s.type),["Event","Span","Event","Span","Log"]);
  assert.deepEqual(nodes.map(s=>s.obj),[r.ready,r.model,r.decision,r.tool,r.result]);
  assert.deepEqual(nodes.map(s=>s.owner),[r.model,r.model,a.root,r.tool,r.tool]);
  assert.equal(nodes[3].action,"read_spec");
  assert.equal(roundLabel(r),roundLabel(b.rounds[3]));
  assert.notEqual(roundLabel(r),roundLabel(b.rounds[2]));
  const {signal,input,memory}=panels(a,2,4);
  assert.match(signal,/lab\.evidence/);
  assert.match(signal,/body\.source_id[\s\S]*KPI-001/);
  assert.match(input,/E03[\s\S]*KPI-001/);
  assert.match(memory,/data-origin="2"[^>]*>E03</);
  assert.match(memory,/data-round="3"/);
  assert.match(memory,/M07[\s\S]*M08/);
  assert.doesNotMatch(memory+input+signal,/M09|E04/);
  assert.match(panels(a,3,0).signal,/lab\.evidence\.ids[\s\S]*E03/);
});

test("a file listing has a log and a longer conversation with no new evidence ID",()=>{
  const {board,signal,input,memory}=panels(b,0,4);
  assert.match(board,/list_files/);
  assert.match(signal,/lab\.tool\.result/);
  assert.match(signal,/body\.outcome[\s\S]*list/);
  assert.match(memory,/M03[\s\S]*M04/);
  assert.doesNotMatch(memory+signal+input,/data-origin=|E01|M05/);
  assert.match(panels(b,3,4).signal,/review_wait_time\.json/);
});

test("the final report attaches to the root and references its originating model",()=>{
  for (const t of [a,b]) {
    const i=t.rounds.length-1, row=t.rounds[i], nodes=stages(t.root,row);
    assert.deepEqual(nodes.map(s=>s.key),["memory","model","decision","result"]);
    assert.equal(nodes.at(-1).owner,t.root);
    assert.equal(nodes.at(-1).obj,row.report);
    const {signal,memory,tree,board}=panels(t,i,nodes.length-1);
    assert.match(signal,/lab\.report/);
    assert.match(signal,/body\.cited_sources/);
    contains(signal,row.model.span_id);
    assert.doesNotMatch(memory+tree+board,/data-round=|execute_tool/);
  }
});

test("one selection synchronizes action, input, output, telemetry, trace owner and exporter for every step",()=>{
  for (const t of [a,b,timeline(live,"A")]) {
    assert.ok(t.rounds.length);
    for (const [i,r] of t.rounds.entries()) {
      assert.ok(roundLabel(r));
      const nodes=stages(t.root,r);
      for (const [k,s] of [[-1,rootNode(t.root)],...nodes.entries()]) {
        const {board,input,signal,tree,route,raw,waterfall}=panels(t,i,k);
        const actions=active(board), leaves=active(tree);
        assert.equal(actions.length,k===-1?0:1);
        if(k!==-1){
          assert.ok(actions[0].includes('data-step="'+k+'"'));
          contains(actions[0],s.role);
          contains(actions[0],s.action);
        }
        assert.match(board,/role="status"/);
        contains(board,s.description);
        assert.equal(leaves.length,1);
        assert.ok(leaves[0].includes('data-tree="'+k+'"'));
        contains(leaves[0],s.name);
        contains(leaves[0],s.type);
        const owners=buttons(tree).filter(btn=>btn.includes("leaf owner"));
        assert.equal(owners.length,k===-1?0:1);
        if(k!==-1)contains(owners[0],s.type==="Span"?t.root.name:s.owner.name);
        contains(tree,s.type==="Span"&&k!==-1?t.root.span_id:s.owner.span_id);
        const io=ioFor(t,i,s);
        for(const [box,values] of [[between(input,'class="io in"','class="transfer"'),io.input],
            [input.slice(input.indexOf('class="io out"')),io.output]]){
          for(const value of Object.values(values))contains(box,value);
        }
        contains(signal,s.type);
        contains(signal,s.name);
        contains(signal,s.sdk);
        const path={Span:"snapshot.spans[]",Event:"snapshot.spans[].events[]",Log:"snapshot.logs[]"}[s.type];
        contains(raw,path);
        contains(raw,t.root.trace_id);
        contains(raw,s.owner.span_id);
        contains(raw,JSON.stringify(s.obj,null,2));
        if(s.type==="Log"){
          assert.match(raw,/log\.span_id/);
          assert.match(raw,/log\.trace_id/);
          assert.equal(s.obj.span_id,s.owner.span_id);
          assert.equal(s.obj.trace_id,t.root.trace_id);
        }
        contains(route,s.name);
        contains(route,path);
        contains(route,"runs.record");
        contains(route,s.type==="Log"?"SimpleLogRecordProcessor":"SimpleSpanProcessor");
        contains(route,s.type==="Log"?"InMemoryLogRecordExporter":"InMemorySpanExporter");
        const bars=active(waterfall);
        assert.equal(bars.length,s.owner===t.root?0:1);
        if(s.owner!==t.root){
          assert.ok(bars[0].includes('data-jump="'+i+'"'));
          const j=nodes.findIndex(n=>n.obj===s.owner);
          assert.ok(bars[0].includes('data-part="'+j+'"'));
        }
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
  const {tree,board,input,signal,waterfall}=panels(t,0,1);
  assert.doesNotMatch(tree+board+input+signal,/execute_tool|lab\.tool\.result|list_files/);
  assert.match(waterfall,/list_files/);
  assert.match(signal,/error\.type[\s\S]*503/);
  assert.match(input,/503/);
  assert.match(panels(t,1,1).tree,/모델 시도 2/);
  assert.match(panels(t,1,3).tree,/execute_tool list_files/);
  assert.match(panels(t,1,3).tree,/도구 시도 1/);
  assert.match(panels(t,1,4).tree,/도구 시도 1/);
});

test("the synchronized panels escape dynamic names even after validation",()=>{
  const t=structuredClone(a);
  t.rounds[2].tool.name='</code><script>"unsafe" &</script>';
  const {signal,tree,route,raw}=panels(t,2,3);
  for(const panel of [signal,tree,route,raw]){
    assert.match(panel,/&lt;script&gt;/);
    assert.match(panel,/&amp;/);
  }
});

test("local OTLP explanation stays separate from the selected hosted snapshot path",()=>{
  for(const lane of ["hosted","local"]){
    const html=mapView(a,2,4,{lane,example:true});
    clean(html);
    const details=between(html,'<details id="systems"','</section>');
    assert.match(details,/trace_id \+ span_id/);
    assert.match(details,/OTel SDK/);
    assert.ok(details.includes('data-lane="'+lane+'" aria-pressed="true"'));
    if(lane==="hosted"){
      assert.match(details,/GitHub Actions[\s\S]*TABLET_PART[\s\S]*runs\.record/);
      assert.doesNotMatch(details,/otel_traces|otel_logs/);
    }else{
      assert.match(details,/OTLP[\s\S]*gRPC[\s\S]*MongoDB Exporter[\s\S]*otel_traces[\s\S]*otel_logs/);
      assert.doesNotMatch(details,/runs\.record|TABLET_PART/);
    }
    const {route}=panels(a,2,4,{lane,example:true});
    assert.match(route,/lab\.evidence[\s\S]*snapshot\.logs\[\][\s\S]*runs\.record/);
    assert.doesNotMatch(route,/otel_traces|otel_logs/);
  }
});
