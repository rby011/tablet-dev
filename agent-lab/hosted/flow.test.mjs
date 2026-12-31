import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {test} from "node:test";
import assert from "node:assert/strict";

const read = path => readFileSync(new URL(path,import.meta.url),"utf8");
const render = runInNewContext(read("public/correlate.js")+"\n"+read("public/flow.js")+"\nrenderFlow");
const sample = (number=7) => JSON.parse(read("samples/sample"+number+".json"));
const rows = page => page.split('class="signal-list"')[1];

test("each tool turn has two spans, two events, a paired log and a link to its first input",()=>{
  const data=sample();
  const {spans,logs}=data.snapshot;
  for(let i=0;i<4;i++) {
    const page=render(data,i);
    const names=Array.from(rows(page).matchAll(/class="signal (\w+)"/g),m=>m[1]);
    assert.deepEqual(names,["span","event","event","span","log"]);
    assert.match(page,/Span 10 · Event 10 · Log 5/);
    assert.ok(rows(page).includes(spans[2*i].span_id));
    assert.ok(rows(page).includes(spans[2*i+1].span_id));
    assert.ok(rows(page).includes(spans.at(-2).span_id));
    assert.ok(rows(page).includes((i+2)+"차 입력에서 "+logs[i].attributes["lab.evidence.id"]+" 보기"));
    assert.doesNotMatch(page,/별도 평가 Trace|gen_ai.evaluation.result|undefined|NaN/);
  }
  const first=render(data,0);
  assert.match(first,/입력 2개 · 결과 E01/);
  assert.match(first,/기대 30분 · 실제 3분/);
  assert.match(first,/실행 성공 · 테스트 실패/);
});

test("the final turn identifies four earlier inputs, root report and independent evaluation",()=>{
  for(const number of [7,8]) {
    const record=sample(number);
    const page=render(record,4);
    const {spans}=record.snapshot;
    for(let i=1;i<=4;i++) assert.ok(page.includes('aria-label="'+i+'차 E0'+i+' 근거로 이동"'));
    assert.ok(page.includes(spans.at(-1).trace_id));
    assert.ok(page.includes(spans.at(-2).trace_id));
    assert.ok(rows(page).includes(spans.at(-3).span_id));
    assert.ok(rows(page).includes("lab.report"));
    assert.ok(rows(page).includes("gen_ai.evaluation.result"));
    assert.ok(rows(page).includes(number===7?"평가 결과 · 정답":"평가 결과 · 오답"));
    assert.doesNotMatch(rows(page),/execute_tool|미확인/);
  }
});

test("mismatched telemetry stays unmatched and untrusted SDK labels render as text",()=>{
  const record=sample();
  record.snapshot.logs[0].trace_id="b".repeat(32);
  record.snapshot.spans[0].name='<img onerror="x">';
  const first=render(record,0);
  assert.match(first,/연결되지 않은 기록 1개/);
  assert.match(first,/&lt;img onerror=/);
  assert.doesNotMatch(first,/<img|입력에서 E01 보기/);
  const second=render(record,1);
  assert.match(second,/E01 · 연결 미확인/);
  assert.doesNotMatch(second,/E01 근거로 이동/);
});

test("missing decisions do not borrow an earlier report",()=>{
  const data=sample();
  data.snapshot.spans.at(-2).events.pop();
  const page=render(data,4);
  assert.match(page,/연결된 결정 Event가 없습니다/);
  assert.doesNotMatch(page,/별도 평가 Trace|최종 진단 기록/);
});

test("missing, duplicated or unrelated report logs never imply a negative citation",()=>{
  for(const change of [
    logs=>logs.splice(-2,1),
    logs=>logs.push(structuredClone(logs.at(-2))),
    logs=>logs.at(-2).body.model_span_id="f".repeat(16),
    logs=>delete logs.at(-2).body.cited_sources,
  ]) {
    const data=sample();
    assert.ok(data.state.report.cited_sources.some(c=>c.evidence_id==="E01"));
    assert.match(render(data,0),/최종 진단에 인용됨/);
    change(data.snapshot.logs);
    const html=render(data,0);
    assert.match(html,/인용 여부 미확인/);
    assert.doesNotMatch(html,/최종 진단에 미인용/);
  }
  const data=sample();
  data.snapshot.logs.at(-2).body.cited_sources=data.snapshot.logs.at(-2).body.cited_sources.slice(1);
  assert.match(render(data,0),/최종 진단에 미인용/);
});
