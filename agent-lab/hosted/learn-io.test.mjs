import test from "node:test";
import assert from "node:assert/strict";
import {timeline} from "./public/learn-model.mjs";
import {ioFor} from "./public/learn-io.mjs";
import {stages,rootNode} from "./public/learn-view.mjs";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};
import live from "./samples/sample7.json" with {type:"json"};

const a=timeline(guided,"A"),b=timeline(autonomous,"B");
const read=(t,i,key)=>ioFor(t,i,stages(t.root,t.rounds[i]).find(s=>s.key===key));

test("every stage has compact plain-text input and output from the same trace",()=>{
  for(const t of [a,b,timeline(live,"A")]){
    const original=structuredClone(t);
    for(const [i,r] of t.rounds.entries()){
      for(const s of [rootNode(t.root),...stages(t.root,r)]){
        const {input,output}=ioFor(t,i,s);
        for(const side of [input,output]){
          for(const value of [side.label,side.value,side.note]){
            assert.equal(typeof value,"string");
            assert.ok(value.length>0);
            assert.doesNotMatch(value,/undefined|NaN|[<>\n]/);
          }
        }
      }
    }
    assert.deepEqual(t,original);
  }
});

test("a specification result flows into the next request, not the current one",()=>{
  const memory=read(a,2,"memory"), model=read(a,2,"model"), decision=read(a,2,"decision");
  const tool=read(a,2,"tool"),log=read(a,2,"result");
  assert.equal(memory.output.value,model.input.value);
  assert.match(model.input.value,/6개.*E01 E02$/);
  assert.match(model.output.value,/read_spec/);
  assert.match(decision.output.value,/read_spec/);
  assert.match(tool.input.note,/review_wait_time/);
  assert.match(tool.output.value,/E03 · KPI-001/);
  assert.match(tool.output.note,/사람.*Bot 제외/);
  assert.deepEqual(log.input,tool.output);
  assert.match(log.output.label,/4차/);
  assert.equal(log.output.value,read(a,3,"model").input.value);
  assert.match(log.output.value,/8개.*E03/);
});

test("B file listing, source-range commentary and unknown report remain distinguishable",()=>{
  assert.match(read(b,0,"result").input.note,/ID 없음/);
  assert.match(read(b,0,"result").output.value,/4개.*근거 없음/);
  const changed=structuredClone(b);
  const file=read(changed,3,"result").input;
  assert.match(file.value,/review_wait_time.json/);
  assert.match(file.note,/원본 해설.*Bot/);
  changed.rounds[3].result.body.items[0].lines=[1,2];
  assert.doesNotMatch(read(changed,3,"result").input.note,/Bot/);
  const body=changed.rounds.at(-1).report.body;
  body.diagnosis_code=body.suggestion_code="unknown";
  assert.match(read(changed,5,"result").output.value,/분류 보류/);
  assert.match(read(changed,5,"result").input.value,/E02 E03/);
});

test("failed attempts do not present a later success or a next request that never happened",()=>{
  const t=structuredClone(a),row=t.rounds[2];
  const failed=structuredClone(row.tool);
  failed.status_code=2;
  failed.attributes["error.type"]="startup_transient";
  row.tools.unshift(failed);
  const io=read(t,2,"tool");
  assert.match(io.output.value,/startup_transient/);
  assert.doesNotMatch(JSON.stringify(io),/E03/);
  row.model.status_code=2;
  row.model.attributes["error.type"]="503";
  assert.equal(read(t,2,"model").output.value,"503");
  t.rounds.length=3;
  row.nextMessages=row.messages;
  const result=read(t,2,"result");
  assert.match(result.output.note,/반영 전 중단/);
  assert.doesNotMatch(result.output.label,/4차/);
});
