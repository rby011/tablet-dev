import assert from "node:assert/strict";
import {test} from "node:test";
import {render,totals} from "./public/pair-view.mjs";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};
const slot=record=>({record,sha:"fixture",run:{id:record.request_id,mode:"mock",status:"completed"}});
const pair={id:"sample",mode:"mock",order:"AB",sameRevision:true,a:slot(guided),b:slot(autonomous)};

test("one milestone opens the right model, evidence and raw SDK records on both sides",()=>{
  const html=render(pair,{focus:"reproduction"});
  assert.match(html,/1차 · 실패 재현/);
  assert.match(html,/5차 · 실패 재현/);
  assert.match(html,/E01<\/b> test_review.py 24행/);
  assert.match(html,/E04<\/b> test_review.py 24행/);
  for(const name of ["lab.input.ready","decision","lab.evidence","lab.tool.result"])
    assert.ok(html.includes(name));
  assert.match(render(pair),/업무 기준 4차 조회 · 직접 인용/);
  assert.match(render(pair,{picks:{b:0}}),/파일 목록 반환 · 근거 0개/);
});
test("the built-in pair has no usage and never counts in the cohort",()=>{
  assert.doesNotMatch(render(pair,{tab:"cost"}),/undefined|NaN/);
  assert.match(render(pair,{tab:"diagnosis"}),/미정 정책 식별/);
  assert.match(totals([pair]),/Mock 비교 기록이 없습니다/);
  assert.match(totals([{...pair,id:"one"}]),/둘 다 충족 1/);
});
test("an unstarted slot has no fabricated grade or time",()=>{
  const p={...pair,id:"test",b:{run:{status:"waiting"}}};
  assert.match(render(p),/시작 전/);
  assert.match(render(p,{tab:"cost"}),/미산출/);
  assert.match(totals([p]),/비교 제외 1/);
});
