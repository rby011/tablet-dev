import { compare, aggregate } from "./comparison.mjs";

const html = value => String(value ?? "—").replaceAll("&","&amp;").replaceAll("<","&lt;")
  .replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
const fmt = v => Number.isFinite(v) ? v.toLocaleString("ko-KR",{maximumFractionDigits:2}) : "—";
const rate = v => Number.isFinite(v) ? fmt(100*v)+"%" : "—";
const diff = (v,unit) => Number.isFinite(v) ? (v>0?"+":"")+fmt(v)+" "+unit : "미산출";
const label = (obj,k) => Object.hasOwn(obj,k) ? obj[k] : "미확인";
const row = (title,a,b) => `<tr><th scope="row">${html(title)}</th><td>${html(a)}</td><td>${html(b)}</td></tr>`;
const table = rows => `<table><thead><tr><th>비교 항목</th><th>A · 안내형</th><th>B · 자율형</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
const attr = (x,k) => x?.attributes?.[k];
const rnd = s => attr(s,"lab.round");
const op = s => attr(s,"gen_ai.operation.name");
const only = xs => xs.length===1 ? xs[0] : null;
const marks = {pass:"충족",fail:"미달",unknown:"보류"};
const pill = mark => `<span class="rating ${mark==="pass"?"good":mark==="fail"?"bad":"hold"}">${label(marks,mark)}</span>`;
const steps = {reproduction:"실패 재현",test:"테스트 입력",specification:"업무 기준",implementation:"구현 코드",finish:"최종 진단"};
const codes = {bot_review_included:"Bot 리뷰가 포함됨",filter_humans_before_min:"사람 리뷰를 먼저 거른 뒤 최솟값 선택",
  no_human_review:"사람 리뷰가 없을 때의 정책 미정",request_more_evidence:"추가 근거 필요",
  insufficient_evidence:"근거 부족으로 유보",other:"기타",unknown:"의미 판정 보류"};
export const names = {A:"안내형",B:"자율형"};
export const states = {waiting:"시작 전",starting:"접수 중",running:"분석 중",queued:"대기 중",unknown:"접수 확인 중",completed:"완료",failed:"실행 실패"};
const reasons = {incomplete:"실행이 끝나면 두 결과를 비교합니다.",failed:"실패한 실행이 있어 쌍별 성과 차이를 계산하지 않습니다.",
  telemetry:"관측 기록이 불완전합니다.",model:"응답 모델 버전이 다르거나 확인되지 않습니다.",revision:"배포 버전이 다르거나 확인되지 않습니다.",
  invalid:"실행의 연결 정보를 확인할 수 없습니다.",ungraded:"핵심 진단의 판정이 보류됐습니다."};
const yn = x => x===true ? "예" : x===false ? "아니요" : "미확인";
const raw = (title,data) => `<details><summary>${html(title)}</summary><pre tabindex="0">${html(JSON.stringify(data,null,2))}</pre></details>`;
const agentKey = v => `<span class="agentKey">${v}</span>${names[v]}`;
const cols = fn => `<div class="dual">${["a","b"].map(k=>`<div class="agent ${k}">${fn(k,k.toUpperCase())}</div>`).join("")}</div>`;
const tools = {run_test:"실패 재현",run_tests:"실패 재현",read_file:"파일 읽기",read_spec:"사양 조회",
  list_files:"파일 목록",search_text:"문자열 탐색",search_code:"구현 검색"};
const subjects = {"review.py":"구현 코드","test_review.py":"테스트 입력","review_wait_time.json":"업무 기준","KPI-001":"업무 기준"};
const status = slot => label(states,slot?.run?.status);
const link = slot => Number.isSafeInteger(slot?.run?.ghid) ?
  `<a target="_blank" rel="noopener noreferrer" href="https://github.com/rby011/tablet-dev/actions/runs/${slot.run.ghid}">Actions</a>` : "";
const valid = a => !!a?.traceId && !!a?.metrics && a.phase!=="pending";

function header(slot,a,variant){
  const spec=a?.steps?.specification;
  const report = a?.phase==="completed" && valid(a);
  const fact = !report ? slot.run.status==="completed"?"관측 확인 필요":status(slot)
    : !spec?.round ? "업무 기준 미조회" : `업무 기준 ${spec.round}차 조회 · ${spec.cited ? "직접 인용" : spec.cited===false ? "미인용":"인용 미확인"}`;
  return `<div class="agentTop"><div class="row"><h3>${agentKey(variant)}</h3><span class="spacer"></span>${link(slot)}</div>
    <div class="row outcome">핵심 진단 ${report ? pill(a.core) : "· "+status(slot)}</div>
    <span>${html(fact)}</span>
    <small>${variant==="A"?"네 가지 조사 항목과 답변 후보 제공":"조사 순서와 범위, 종료 시점을 직접 선택"}</small>
  </div>`;
}

// Keep unverified records available as raw data only. Cross-run E numbers
// and adjacent timestamps never establish an evidence or model relationship.
function path(record,a){
  if(!record || !valid(a))return [];
  const {spans,logs}=record.snapshot;
  const root=only(spans.filter(s=>s.trace_id===a.traceId && op(s)==="invoke_agent"));
  if(!root)return [];
  const children=spans.filter(s=>s.trace_id===root.trace_id && s.parent_span_id===root.span_id);
  return children.filter(s=>op(s)==="chat").sort((x,y)=>rnd(x)-rnd(y)||attr(x,"lab.attempt")-attr(y,"lab.attempt")).map((model,index)=>{
    const n=rnd(model), attempt=attr(model,"lab.attempt");
    const decision=only(root.events.filter(e=>e.name==="decision" && rnd(e)===n && attr(e,"lab.attempt")===attempt));
    const input=only(model.events.filter(e=>e.name==="lab.input.ready"));
    const action=attr(decision,"lab.action");
    const runs=action==="tool" ? children.filter(s=>op(s)==="execute_tool" && rnd(s)===n)
      .sort((x,y)=>attr(x,"lab.attempt")-attr(y,"lab.attempt")):[];
    const results=logs.filter(l=>l.trace_id===root.trace_id && runs.some(t=>t.span_id===l.span_id) &&
      ["lab.evidence","lab.tool.result"].includes(l.event_name));
    const report=only(logs.filter(l=>l.trace_id===root.trace_id && l.span_id===root.span_id &&
      l.event_name==="lab.report" && l.body.model_span_id===model.span_id));
    const items=results.flatMap(l=>l.event_name==="lab.evidence" ? [{...l.body,evidence_id:attr(l,"lab.evidence.id")}]:l.body.items);
    const tool=attr(runs[0],"gen_ai.tool.name");
    const title=action==="finish" ? "최종 진단" : !decision ? "미채택" : tool==="read_file" && items[0] ?
      label(subjects,items[0].source_id) : label(tools,tool);
    return {index,model,n,attempt,root,decision,input,runs,results,report,items,tool,title,action};
  });
}

function explainItem(item){
  const {source_id:id,lines:l,evidence_id:e,facts:f}=item;
  let summary=id+(l && l[0]===l[1] ? " "+l[0]+"행" : l ? ` ${l[0]}–${l[1]}행`:"");
  if(f?.actual_minutes!==undefined) summary+=` · 기대 ${f.expected_minutes}분, 실제 ${f.actual_minutes}분`;
  else if(id==="KPI-001" || (id==="review_wait_time.json" && l?.[0]<=3 && l?.[1]>=3))
    summary+=" · 첫 사람 리뷰까지 측정, Bot 제외";
  else if(id==="review.py" && l?.[0]<=9 && l?.[1]>=12)summary+=" · 전체 리뷰의 최솟값";
  else if(id==="test_review.py" && l?.[0]<=16 && l?.[1]>=19)summary+=" · 생성 10:00, Bot 10:03, 사람 10:30";
  return `<div class="piece"><b>${html(e)}</b> ${html(summary)}</div>`;
}

function track(slot,a,k,focus,idx){
  const turns=path(slot.record,a);
  if(!turns.length)return `<div class="railBody"><p>${status(slot)} · 연결된 모델 호출이 없습니다.</p>
    ${slot.record?raw("수집 기록",slot.record.snapshot):""}</div>`;
  const step=a.steps?.[focus];
  const chosen=Number.isInteger(idx)?turns[idx]:focus==="finish"?turns.find(t=>t.report):
      turns.find(t=>t.n===step?.round && t.decision);
  const rail=turns.map(t=>`<button data-slot="${k}" data-turn="${t.index}" aria-pressed="${t===chosen}">
    <span>${t.n}차${t.attempt>1?" 재시도":""}</span>${html(t.title)}</button>`).join("");
  const info=!Number.isInteger(idx) && step?.round ? `<div class="trail"><b>${steps[focus]}</b>
    <span>조회 ${step.round}차</span><span>다음 입력 ${step.nextRound?step.nextRound+"차":"없음"}</span>
    <span>최종 입력 ${yn(step.inFinal)}</span><span>인용 ${step.partialCitation?"일부 행":yn(step.cited)}</span></div>`:"";
  const body=chosen ? turnDetails(chosen,turns,k,a) :
    `<p>${a.phase==="failed"?"분석이 중단됐습니다.":focus==="finish"?"최종 진단이 없습니다.":step?.partial?"근거의 일부만 조회했습니다.":"이 근거를 확인한 기록이 없습니다."} 다른 차수를 선택할 수 있습니다.</p>`;
  return `<div class="railBody"><div class="rail">${rail}</div>${info}${body}
    ${raw("전체 SDK 기록 · "+a.traceId,slot.record.snapshot)}
    ${a.evaluation?raw("공통 평가 Trace · comparison_v1",a.evaluation):""}</div>`;
}
function turnDetails(t,turns,k,a){
  const {model,input,decision,runs,results,report}=t;
  const ids=attr(input,"lab.evidence.ids")||[];
  const buttons=ids.map(id=>{
    const source=turns.find(s=>s.items.some(it=>it.evidence_id===id));
    return source ? `<button class="jumpPair" data-slot="${k}" data-turn="${source.index}">${html(id)} · ${source.n}차</button>` : "";
  }).join("");
  const signal=(type,key,title,obj)=>`<details class="record"><summary><span class="badge">${type}</span>
    <span>${html(title)}<small>${html(key)}</small></span></summary><pre tabindex="0">${html(JSON.stringify(obj,null,2))}</pre></details>`;
  const content=t.items.map(explainItem).join("");
  const how=label({list:"파일 목록 반환 · 근거 0개",empty:"검색 결과 없음",invalid:"유효하지 않은 입력",content:"근거 "+t.items.length+"개 반환"},results[0]?.body.outcome??"content");
  return `<h4>${t.n}차 · ${html(t.title)}</h4>
    <div class="mem">입력 메시지 ${fmt(attr(model,"lab.message_count"))}개　${buttons||"이전 근거 없음"}</div>
    ${content}
    ${report?`<p>직접 인용 · ${html(report.body.cited_sources.map(c=>c.evidence_id).join(", ")||"없음")}</p>`:""}
    <div class="signals">
      ${signal("Span",model.name,"모델 호출 · "+fmt((Number(model.end_ns)-Number(model.start_ns))/1e6)+" ms",model)}
      ${input?signal("Event",input.name,"입력에 담은 근거 "+ids.length+"개",input):""}
      ${decision?signal("Event","decision",t.action==="finish"?"보고서 채택":"도구 선택 · "+t.tool,decision):""}
      ${runs.map(s=>signal("Span",s.name,s.status_code===2?"도구 오류":"도구 실행 · "+t.tool,s)).join("")}
      ${results.map(s=>signal("Log",s.event_name,how,s)).join("")}
      ${report?signal("Log","lab.report","진단과 인용 기록",report):""}
      ${report && a.evaluation?signal("평가","gen_ai.evaluation.result","공통 평가 결과",a.evaluation):""}
    </div>`;
}

const checks={reproduction:"재현과 입력",specification:"업무 기준 인용",cause:"원인과 코드 인용",suggestion:"수정 방향",question:"미정 정책 식별"};
function diagnosis(pair,c){
  const rows={...checks,core:"핵심 진단 · 앞 4개",full:"전체 5개",claims:"원인·수정 내용만"};
  return `<div class="pagePad"><h3>근거를 갖춘 진단인가요?</h3>
    ${table(Object.entries(rows).map(([key,name])=>row(name,...[c.a,c.b].map(a=>label(marks,a?.checks?.[key]??a?.[key])))))}
    <p>첫 사람 리뷰를 기준으로 하면 30분입니다. 현재 코드는 Bot까지 포함해 가장 이른 3분을 고릅니다. 사람이 한 명도 없을 때의 정책은 미정입니다.</p>
    ${cols((k,v)=>{
      const r=valid(c[k]) && pair[k].record?.state.report;
      return `<div class="report"><h3>${agentKey(v)}</h3>${r?`<p>원인 · ${label(codes,r.diagnosis_code)}</p><p>수정 · ${label(codes,r.suggestion_code)}</p>
        <p>남은 질문 · ${r.open_question?label(codes,r.open_question):"없음"}</p>${raw("보고서 Log",r)}${raw("공통 평가",c[k].evaluation)}`:"보고서 확인 불가"}</div>`;
    })}
    <p>각 주장은 허용된 코드로 요약해 표시합니다. B의 표현을 분류할 수 없으면 해당 항목을 보류합니다. 사양 미조회와 수집 누락은 구분합니다.</p></div>`;
}
function cost(pair,c){
  const rows={"모델 차수":m=>fmt(m.rounds),"모델 시도":m=>fmt(m.models),"외부 요청":m=>fmt(m.external),
    "도구 시도":m=>fmt(m.tools),"재시도":m=>fmt(m.retries),"활성 시간 (ms)":m=>fmt(m.activeMs),
    "입력 토큰":m=>fmt(m.input),"출력 토큰":m=>fmt(m.output),"캐시 읽기":m=>fmt(m.cached),
    "캐시 재사용률":m=>rate(m.cacheRate),"사용량 수집":m=>m.usageKnown+" / "+m.models,"입력 + 출력":m=>fmt(m.total)};
  return `<div class="pagePad"><h3>자율형과 안내형의 차이 · B − A</h3><p>활성 시간 ${diff(c.deltaMs,"ms")}　·　입력과 출력 합계 ${diff(c.deltaTokens,"토큰")}</p>
    ${table(Object.entries(rows).map(([name,fn])=>row(name,...[c.a,c.b].map(a=>a?.metrics?fn(a.metrics):"—"))))}
    <p>두 핵심 진단이 모두 충족되고 측정치가 완전할 때만 차이를 계산합니다. 캐시는 입력에 포함됩니다. 누락 시 부분합은 하한이며, —는 미확인입니다.</p>
    ${pair.mode==="mock"?"<p>Mock의 시간은 모의 실행 환경의 측정값이며 OpenAI 토큰은 사용하지 않습니다.</p>":""}
    ${cols((k,v)=>{
      const turns=path(pair[k].record,c[k]);
      return `<div class="report"><h3>${agentKey(v)}</h3><small>${html(c[k]?.model)}</small><table>
        <thead><tr><th>차수·시도</th><th>입력</th><th>출력</th><th>캐시</th></tr></thead>
        <tbody>${turns.map(t=>`<tr><td>${t.n}·${t.attempt}</td>${["input_tokens","output_tokens","cache_read.input_tokens"].map(x=>`<td>${fmt(attr(t.model,"gen_ai.usage."+x))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    })}</div>`;
}

export function render(pair,{tab="actions",focus="specification",picks={}}={}){
  const c=compare(pair);
  const buttons=Object.entries(steps).map(([key,name])=>`<button data-focus="${key}" aria-pressed="${focus===key && !Object.keys(picks).length}">${name}</button>`).join("");
  const tabs={actions:"동작 · Trace",diagnosis:"진단 근거",cost:"시간 · 토큰"};
  const section=tab==="diagnosis"?diagnosis(pair,c):tab==="cost"?cost(pair,c):
    `<div class="align"><p>같은 작업을 선택하면 각자 수행한 차수로 이동합니다.</p><div class="focus">${buttons}</div></div>
    ${cols((k,v)=>track(pair[k],c[k],k,focus,picks[k]))}`;
  return `${pair.id==="sample"?'<p class="explain">저장된 Mock 예시입니다. 두 경로는 모의 모델로 재현했으며 Live 성과 집계에서 제외됩니다.</p>':""}
    ${c.reason?`<p class="hint">${label(reasons,c.reason)}</p>`:""}
    <section class="board">
    ${cols((k,v)=>header(pair[k],c[k],v))}
    <nav aria-label="비교 항목">${Object.entries(tabs).map(([key,title])=>`<button data-tab="${key}" aria-pressed="${tab===key}">${title}</button>`).join("")}</nav>
    ${section}</section>`;
}
export function totals(all){
  return ["live","mock"].map(mode=>{
    const pairs=all.filter(p=>p.mode===mode && p.id!=="sample");
    if(!pairs.length) return `<p>${mode==="live"?"Live":"Mock"} 비교 기록이 없습니다.</p>`;
    const group=aggregate(pairs);
    const stats={"배정 대비 핵심 성공":s=>s.success+" / "+s.assigned,"시작 대비 핵심 성공":s=>s.success+" / "+s.started,
      "판정 대비 핵심 성공":s=>s.success+" / "+s.valid,"평가 완료":s=>s.valid+" / "+s.reports,
      "전체 5개 충족":s=>s.fullSuccess+" / "+s.fullValid,"사양 조회":s=>s.specRead+" / "+s.specKnown,"사양 인용":s=>s.specCited+" / "+s.specKnown,
      "실행 실패":s=>fmt(s.failed),"접수 미확인":s=>fmt(s.unconfirmed),"표현 판정 보류":s=>fmt(s.semanticUnknown),"사용량 누락으로 제외":s=>fmt(s.usageExcluded),
      "관측 입력 토큰":s=>fmt(s.input),"관측 출력 토큰":s=>fmt(s.output),"사용량 수집":s=>s.usageKnown+" / "+s.models,
      "성공당 토큰":s=>fmt(s.perSuccess),"캐시 재사용률":s=>rate(s.cacheRate)};
    return `<h3>${mode==="live"?"Live":"Mock"} · ${group.assigned}쌍</h3>
      <p>둘 다 충족 ${group.both}　A만 ${group.aOnly}　B만 ${group.bOnly}　둘 다 미달 ${group.neither}　비교 제외 ${group.excluded}</p>
      ${table(Object.entries(stats).map(([name,fn])=>row(name,fn(group.a).replace(/^[0-9]+ \/ 0$/,"—"),fn(group.b).replace(/^[0-9]+ \/ 0$/,"—"))))}
      <p>B − A 중앙값 · 시간 ${diff(group.medianMs,"ms")} (${group.msPairs}쌍), 토큰 ${diff(group.medianTokens,"개")} (${group.tokenPairs}쌍)</p>
      ${raw("지표와 비교 제외 사유",group)}`;
  }).join("")+"<p>최근 30쌍 기준입니다. 예시는 제외합니다. 토큰이 누락된 경우 관측 합계는 하한입니다.</p>";
}
