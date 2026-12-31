// The controller publishes one entry per action. Row order is stable while its
// SDK span closes and the Collector and MongoDB attest to the same identifiers.
export const esc = value => String(value ?? "").replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const tail = id => id ? "…"+id.slice(-7) : "대기";
const roles = {model:"LLM Client",decision:"Controller",tool:"Tool Manager",root:"Agent",evaluation:"Evaluator"};
const action = row => ({
  model:"모델 호출",decision:row.name==="finish"?"종료 결정":"도구 선택",tool:row.name,
  root:"분석 종료",evaluation:"독립 평가"
})[row.kind];
export const stages = row => [
  ...(row.kind==="decision" ? [{type:"Event",name:"decision",value:row.event}] :
    [{type:"Span",name:row.span?.name ?? row.name,value:row.span}]),
  ...(row.kind==="model" ? (row.span?.events??[]).map(value=>({type:"Event",name:value.name,value})) : []),
  ...row.logs.map(value=>({type:"Log",name:value.event_name,value}))
];
const ids = xs => xs.length ? xs.join(" · ") : "없음";
const labels = {running:"실행 중",pending:"저장 확인 중",verified:"저장 확인",failed:"확인 실패"};
function status(row) {
  return row.kind==="decision" && row.status==="pending" ? "루트 종료 대기" : labels[row.status];
}

function output(row) {
  if (row.status==="running") return ["응답 대기", "실행이 끝나면 Span을 전송합니다."];
  const a=row.span?.attributes ?? {}, log=row.logs[0], body=log?.body;
  if (row.kind==="decision") return [action(row),"선택은 루트 Span의 decision Event입니다."];
  if (row.span?.status_code===2) return ["동작 오류",a["error.type"]];
  if (row.kind==="model") {
    const reason=a["gen_ai.response.finish_reasons"]?.[0];
    return [reason==="tool_calls"?"도구 호출 요청":reason==="stop"?"최종 답변 반환":"응답 정보 없음",
      reason ? "finish_reasons · "+reason : "종료 사유 미수집"];
  }
  if (row.kind==="evaluation") return [log?.attributes["gen_ai.evaluation.score.label"]??"판정 미수집","분석과 별개의 평가 Trace"];
  if (row.kind==="root") return [
    body?.diagnosis_code==="bot_review_included"?"리뷰 대기에 Bot 포함":body?.diagnosis_code??"보고서 없음",
    "인용 근거 · "+ids((body?.cited_sources??[]).map(c=>c.evidence_id))];
  const items=body?.items??(body?[{...body,evidence_id:log.attributes["lab.evidence.id"]}]:[]);
  if (!items.length) return [body?.outcome==="list"?"파일 목록":"새 근거 없음",body?.outcome??"결과 로그 없음"];
  const f=items[0].facts??{};
  const facts=f.expected_minutes!=null ? `기대 ${f.expected_minutes}분 · 실제 ${f.actual_minutes}분` :
    f.first_human_only&&f.exclude_bot ? "첫 사람 리뷰까지 계산 · Bot 제외" :
    f.created_at ? `생성 ${f.created_at} · Bot ${f.first_bot_at} · 사람 ${f.first_human_at}` :
    f.reviewer_filter_before_min===false ? "사람 구분 없이 첫 리뷰 선택" : "조회 범위 기록 · 원문 미저장";
  return [items.map(i=>[i.evidence_id,i.source_id,i.lines?.join("–")].filter(Boolean).join(" ")).join(" · "),facts];
}
function field(k,v) {
  return `<div class="field"><code>${esc(k)}</code><b>${esc(v)}</b></div>`;
}
function signalPanel(row,signal) {
  const attrs=signal.value?.attributes??{};
  const keys=Object.keys(attrs).filter(k=>!["lab.source.revision","lab.run_id","lab.source.fixture"].includes(k));
  // Usage belongs to this provider response. Missing values are not zero.
  const usage=keys.filter(k=>k.startsWith("gen_ai.usage."));
  const fields=[...usage,...keys.filter(k=>!usage.includes(k)).slice(0,5)]
    .map(k=>field(k,JSON.stringify(attrs[k]))).join("");
  return `<section class="telemetry">
    <h2>OTel 신호 <small class="${signal.type}">${signal.type}</small></h2>
    <strong>${esc(signal.name)}</strong>
    ${fields||"<p>단계별 SDK 기록은 아래에서 확인할 수 있습니다.</p>"}
    ${field("span_id",row.span_id)}
    <p>${signal.type==="Event"?"소속 Span의 events[]에 포함":signal.type==="Log"?"두 ID가 같은 Span에 Log 연결":row.kind==="tool"||row.kind==="model"?"parent_span_id로 루트에 연결":"Trace의 루트 Span"}</p>
  </section>`;
}

function tree(state,row,index,part) {
  const evaluation=row.kind==="evaluation";
  const root=state.steps.findIndex(x=>x.kind==="root" && x.trace_id===row.trace_id);
  const leaf=(x,i)=>stages(x).map((s,j)=>
    `<button data-pick="${i}" data-part="${j}" class="leaf${j?" nested":""}" aria-pressed="${index===i&&part===j}">
       <small class="${s.type}">${s.type}</small><code>${esc(s.name)}</code>
     </button>`).join("");
  const branches=state.steps.map((x,i)=>{
    if(x.trace_id!==row.trace_id || x.kind==="root" || x.round!==row.round)return "";
    return leaf(x,i);
  }).join("");
  return `<section class="structure"><h2>${evaluation?"평가":"분석"} Trace <small>${esc(tail(row.trace_id))}</small></h2>
    ${evaluation?branches:
      (root<0?`<p>루트 Span · invoke_agent ${esc(tail(state.root_id))}</p>`:leaf(state.steps[root],root))+
        `<div class="children">${branches}</div>`}
    <p>선택한 차수의 신호를 눌러 속성을 확인하세요.</p></section>`;
}

function memory(state,row,index) {
  const [title,note]=output(row);
  const next=state.steps.findIndex((x,i)=>i>index&&x.kind==="model"&&x.trace_id===row.trace_id);
  const terminal=["root","evaluation"].includes(row.kind);
  const chips=row.evidence.map(id=>{
    const i=state.steps.findIndex((x,j)=>j<index && x.kind==="tool" &&
      x.logs.some(l=>l.attributes["lab.evidence.id"]===id || l.body?.items?.some(y=>y.evidence_id===id)));
    return i<0 ? esc(id) : `<button data-pick="${i}" data-part="1">${esc(id)}</button>`;
  }).join(" ");
  return `<section class="memory"><h2>Memory와 결과</h2>
    <div><small>${terminal?"종료 시":"이번 입력"} · 메시지 ${esc(row.messages)}개</small>
      <b>${row.messages===2?"개발자 지침 + 사용자 질문":"누적 근거"}</b>
      <p>${chips||"근거 없음"}</p></div>
    <div><small>${esc(action(row))}</small><b>${esc(title)}</b><p>${esc(note)}</p></div>
    ${next<0?"":`<button data-pick="${next}">다음 입력 · 메시지 ${esc(state.steps[next].messages)}개 →</button>`}
  </section>`;
}
function pipeline(row,signal) {
  const collection=signal.type==="Log"?"otel_logs":"otel_traces"+(signal.type==="Event"?".events[]":"");
  const verified=row.status==="verified";
  return `<section class="pipeline">
    <div><small>SDK · ${signal.type}</small><b>${esc(signal.name)}</b></div>
    <div><small>OTLP / gRPC</small><b>Collector</b></div>
    <div><small>MongoDB Exporter</small><b>${collection}</b></div>
    <div class="${verified?"verified":"waiting"}"><small>MongoDB</small><b>${esc(status(row))}</b></div>
  </section>`;
}

export function drawMap(state,index,part) {
  const row=state.steps[index];
  if(!row)return `<section class="empty"><small>REVIEW WAIT　/　01</small>
    <h2>${state.phase==="idle"?"첫 사람 리뷰까지 얼마나 걸렸을까요?":state.phase==="failed"?"실행을 시작하지 못했습니다.":"에이전트를 준비하고 있습니다."}</h2>
    <p>안내형은 정해진 절차를 따르고, 자율형은 파일 목록부터 탐색합니다.<br>위에서 실행할 에이전트를 선택하세요.</p>
    <ol><li>Agent</li><li>OTel SDK</li><li>Collector</li><li>MongoDB</li></ol></section>`;
  const signal=stages(row)[part];
  const list=state.steps.map((r,i)=>r.round!==row.round||r.trace_id!==row.trace_id?"":
    `<button class="stage" data-pick="${i}" aria-pressed="${index===i}">
      <small>${esc(roles[r.kind])} · ${esc(status(r))}</small>
      <strong>${esc(action(r))}${r.attempt>1?" · 시도 "+esc(r.attempt):""}</strong></button>`).join("");
  return `<section class="board"><h2>${row.kind==="evaluation"?"독립 평가":esc(row.round)+"차 동작"}
      <small>${index+1} / ${state.steps.length}　·　Trace ${esc(tail(row.trace_id))}</small></h2>
    <div class="tracks">${list}</div></section>
    ${pipeline(row,signal)}
    <div class="panels">${memory(state,row,index)}${signalPanel(row,signal)}${tree(state,row,index,part)}</div>`;
}
