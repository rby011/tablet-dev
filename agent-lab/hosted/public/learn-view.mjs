import {evidenceItems} from "./learn-model.mjs";

export const esc = value => String(value).replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const icons = {
  memory:'<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  model:'<rect x="5" y="5" width="14" height="14" rx="3"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3"/>',
  decision:'<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M6 8v8m0 0c0-7 12-1 12-8"/>',
  tool:'<path d="M14 6l4 4 4-4a6 6 0 0 1-7.7 7.7l-7.6 7.6a2.8 2.8 0 0 1-4-4l7.6-7.6A6 6 0 0 1 18 2z"/>',
  result:'<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="2"/><path d="M8 14l3 3 5-6"/>',
  flow:'<rect x="2" y="3" width="7" height="7" rx="1.5"/><rect x="15" y="14" width="7" height="7" rx="1.5"/><path d="M5 10v5q0 3 3 3h7m3-4V9q0-3-3-3H9"/>',
  data:'<path d="M5 7v12h8M5 12h8"/><rect x="2" y="2" width="6" height="5" rx="1"/><rect x="13" y="9" width="9" height="5" rx="1"/><rect x="13" y="17" width="9" height="5" rx="1"/>',
  system:'<rect x="7" y="2" width="10" height="6" rx="1"/><rect x="1" y="16" width="8" height="6" rx="1"/><rect x="15" y="16" width="8" height="6" rx="1"/><path d="M5 16v-4h14v4m-7-4V8"/>',
  play:'<path d="M6 4l14 8-14 8z" fill="currentColor"/>',
  pause:'<path d="M8 5v14m8-14v14" stroke-width="4"/>'
};
export const icon = (name,size=19) => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
const tail = id=> id?.slice(-7) || "없음";
const fmt = n => n==null ? "미수집" : n.toLocaleString("ko-KR");
const attrs = o=> o?.attributes??{};
const toolName = t=>attrs(t)["gen_ai.tool.name"];
const duration = span => {
  const ns=Number(BigInt(span.end_ns)-BigInt(span.start_ns));
  if(ns>=1e9) return (ns/1e9).toFixed(2)+" s";
  if(ns>=1e6) return (ns/1e6).toFixed(1)+" ms";
  return ns<1000 ? ns+" ns" : (ns/1e3).toFixed(1)+" µs";
};
const items = row=>evidenceItems(row.result);
const ids = xs=>xs?.length ? xs.join(" · ") : "없음";
const covers = (it,lo,hi)=>it.lines && it.lines[0]<=lo && it.lines[1]>=hi;
const why = it=>{
  if(it.kind==="test") return "테스트 기대값 30분, 실행값 3분";
  if(it.source==="KPI-001" || it.source==="review_wait_time.json" && covers(it,3,3))
    return "첫 사람 리뷰까지 계산하고 Bot 리뷰는 제외";
  if(it.source==="test_review.py" && covers(it,16,20)) return "10:00 PR 생성, 10:03 Bot 리뷰, 10:30 사람 리뷰";
  if(it.source==="review.py" && covers(it,9,12)) return "코드는 사람 여부를 거르지 않고 가장 이른 리뷰 시각을 선택";
  return "기록된 범위만 확인 가능";
};
const source = it=>it.source+(it.lines?" · "+it.lines.join("–")+"행":"");
const outcome = r=>({list:"파일 목록",empty:"검색 결과 없음",invalid:"잘못된 입력",content:"자료 조회"})[r.result?.body.outcome];
export function roundLabel(r){
  if (r.report) return "최종 보고";
  if (r.model.status_code===2) return "모델 오류";
  if (!r.tool) return "실행 중단";
  if (r.tool.status_code===2) return "도구 오류";
  if (toolName(r.tool)==="search_text") return "내용 검색";
  const it=items(r)[0];
  if (!it) return outcome(r) || "도구 호출";
  if (it.kind==="test") return "실패 재현";
  return ({"review.py":"구현 조회","test_review.py":"테스트 조회","KPI-001":"사양 조회","review_wait_time.json":"사양 조회"})[it.source] || "자료 조회";
}
const span = (key,role,action,obj,description,sdk)=>({key,role,action,obj,description,sdk,type:"Span",name:obj.name,owner:obj});
const event = (key,role,action,obj,description,sdk,owner)=>({key,role,action,obj,description,sdk,type:"Event",name:obj.name,owner});
const log = (role,action,obj,description,sdk,owner)=>({key:"result",role,action,obj,description,sdk,type:"Log",name:obj.event_name,owner});

export function rootNode(root){
  return span("flow","Controller","전체 실행",root,
    "Controller가 시작한 루트 Span 아래에 모델과 도구의 호출 구간이 각각 매달립니다. 모든 구간은 같은 Trace ID를 공유합니다.",
    'tracer.start_span("invoke_agent …")');
}
export function stages(root,r) {
  const action=attrs(r.decision)["lab.action"];
  const m=attrs(r.model), reason=m["gen_ai.response.finish_reasons"]?.[0];
  const entries=[
    event("memory","Memory","메시지 "+fmt(r.messages)+"개",r.ready,
      (r.messages===2?"개발자 지침과 사용자 질문으로 시작합니다.":"이전 모델의 호출 요청과 도구의 응답을 대화에 누적합니다.")+
      " 모델 Span을 열고, 이번 요청에 포함한 도구 결과의 근거 ID를 그 안의 Event에 기록합니다.",
      'span.add_event("lab.input.ready", …)',r.model),
    span("model","LLM Client",reason==="tool_calls"?"도구 호출 요청":reason==="stop"?"최종 답변 반환":"호출 중단",r.model,
      (r.model.kind==="CLIENT"?"OpenAI":"Mock 모델")+"에 메시지와 도구 정의를 전달합니다. "+
      (reason==="tool_calls"?"모델은 실행할 함수와 인자를 돌려주고, 실제 실행은 에이전트가 담당합니다.":reason==="stop"?"모델은 수집한 자료를 바탕으로 보고서를 반환합니다.":"모델 응답을 정상적으로 처리하지 못했습니다."),
      'tracer.start_span("chat …")  ·  span.end()')
  ];
  if(r.decision) entries.push(event("decision","Controller",action==="finish"?"종료 결정":"도구로 전달",r.decision,
    "응답 형식과 요청을 검증한 뒤 "+(action==="finish"?"종료를 선택합니다.":"도구 실행을 선택합니다.")+
    " 선택은 루트 Span의 Event로 기록하고 차수와 시도 번호를 모델 Span에 맞춥니다.",
    'root.add_event("decision", …)',root));
  for(const tool of r.tools) {
    const name=toolName(tool);
    entries.push(span("tool","Tool Manager",name,tool,
      (tool.status_code===2?"도구 실행에 실패했습니다.":attrs(tool)["lab.test.status"]==="failed"?"도구는 정상 실행됐고 테스트에서 실패를 관찰했습니다.": "요청한 함수를 실행해 결과를 돌려줍니다.")+
      " 모델과 도구는 같은 루트 아래의 별도 Span입니다."+(r.tools.length>1?" 도구 시도 "+attrs(tool)["lab.attempt"]+"회차입니다.":""),
      'tracer.start_span("execute_tool …")'));
  }
  const accepted=r.nextMessages===r.messages+2;
  if(r.result) entries.push(log(accepted?"Memory":"Tool Manager",!accepted?"결과 기록":r.added.length ? (r.added.length>2?"근거 "+r.added.length+"건":r.added.join(", "))+" 추가" : "결과 반영",r.result,
    "도구가 끝날 때 정제된 결과를 도구 Span에 연결해 Log로 남깁니다." + (!accepted ? " 대화에 추가되기 전에 실행이 중단됐습니다." : " 이어서 에이전트가 도구 응답을 대화에 넣습니다.")+
    (r.added.length?" E 번호는 이 실행에서 근거를 추적하는 식별자입니다.":" 근거 ID가 없어도 대화는 늘어날 수 있습니다."),
    `logger.emit(event_name="${r.result.event_name}", …)`,r.tool));
  if(r.report) entries.push(log("Report","보고서 기록",r.report,
    "최종 보고서는 루트 Span에 연결한 Log입니다. body.model_span_id가 답변을 만든 모델 호출을 가리킵니다. 인용 근거는 같은 실행의 E 번호로 찾습니다.",
    'logger.emit(event_name="lab.report", …)',root));
  return entries;
}

const badge = type=>`<span class="tag ${type}">${type}</span>`;
const sub = (s,r)=>({memory:"입력 근거 "+r.before.length+"건",model:duration(r.model),decision:"lab.action = "+attrs(r.decision)["lab.action"],tool:s.key==="tool"?duration(s.obj):"",result:r.report?"루트에 연결":"도구에 연결"})[s.key];
export function flowView(t,i,k) {
  const r=t.rounds[i], nodes=stages(t.root,r);
  return `<section class="board">
    <div class="legend-line"><b>Agent</b><span>실행 순서</span><small>각 단계를 눌러 계측값을 확인하세요.</small></div>
    <div class="tracks" style="--count:${nodes.length}">
    ${nodes.map((s,j)=>`<button data-step="${j}" aria-pressed="${j===k}" class="stage">
      <span class="node"><span class="medal">${icon(s.key,24)}</span><span class="node-label">${s.role}</span><strong>${esc(s.action)}</strong></span>
      <span class="drop" aria-hidden="true"></span>
      <span class="signal">${badge(s.type)}<code>${esc(s.name)}</code><span>${esc(sub(s,r))}</span></span>
    </button>`).join("")}</div>
    <div class="legend-line bottom"><b>OTel</b><span>Trace · …${tail(t.root.trace_id)}</span><small>Span은 구간 · Event는 그 안의 순간 · Log는 연결된 내용</small></div>
  </section>
  ${focusView(nodes[k],r)}
  ${memoryView(t,i)}
  `;
}
function fields(s,r) {
  const a=attrs(s.obj);
  switch(s.key) {
    case "memory":return [["모델 Span · lab.message_count",r.messages],["Event · lab.evidence.ids",ids(r.before)]];
    case "model":return [["gen_ai.request.model",a["gen_ai.request.model"]],["gen_ai.usage.input_tokens",fmt(a["gen_ai.usage.input_tokens"])],["gen_ai.usage.output_tokens",fmt(a["gen_ai.usage.output_tokens"])],["gen_ai.usage.cache_read.input_tokens",fmt(a["gen_ai.usage.cache_read.input_tokens"])]];
    case "decision":return [["lab.round",a["lab.round"]],["lab.attempt",a["lab.attempt"]],["lab.action",a["lab.action"]]];
    case "tool":return [["gen_ai.tool.name",toolName(s.obj)],["lab.execution_status",a["lab.execution_status"]],["lab.attempt",a["lab.attempt"]]];
    case "result":return r.report?[["body.model_span_id",s.obj.body.model_span_id],["body.cited_sources",ids(s.obj.body.cited_sources.map(x=>x.evidence_id))]]:
      items(r).map(it=>[it.id+" · "+source(it),why(it)]).concat(items(r).length?[]:[["body.outcome",r.result.body.outcome+" · "+outcome(r)]]);
    default:return [["lab.model_attempts",a["lab.model_attempts"]],["lab.tool_attempts",a["lab.tool_attempts"]]];
  }
}

const factRows = rows=>rows.map(([key,v])=>`<div><code>${esc(key)}</code><b>${esc(v)}</b></div>`).join("");
function focusView(s,r) {
  return `<section class="focus-panel">
    <div><div class="focus-title">${badge(s.type)}<strong>${esc(s.name)}</strong></div><p>${esc(s.description)}</p>
    <button class="inspect" data-view="data">데이터 구조 보기</button></div>
    <div class="values">${s.obj.event_name==="lab.tool.result"&&items(r).length?'<small>기록된 출처와 행 번호에 따른 실습 자료 해설</small>':""}${factRows(fields(s,r))}
    <code class="snippet"><span>계측 예시</span> ${esc(s.sdk)}</code></div>
  </section>`;
}
function memoryView(t,i) {
  const r=t.rounds[i], next=t.rounds[i+1];
  const chips = (xs,active=[])=>xs.length ? xs.map(x=>{
    const ri=t.rounds.findIndex(row=>row.added.includes(x));
    return `<button class="eid ${active.includes(x)?"new":""}" data-origin="${ri}" title="${esc(x)} 수집 단계">${esc(x)}</button>`;
  }).join(""):"<span>근거 없음</span>";
  const diff=r.nextMessages==null ? null : r.nextMessages-r.messages;
  const last=r.report?.body.cited_sources.map(x=>x.evidence_id);
  return `<section class="memory-card"><div class="legend-line"><b>Memory</b><span>메시지와 근거</span><small>E 번호는 실행마다 새로 매깁니다. 누르면 수집 단계로 이동합니다.</small></div>
    <div class="evolution">
      <div><strong>${r.round}차 입력 · ${fmt(r.messages)}개</strong><div>${chips(r.before)}</div></div>
      <div class="delta">${diff===2?"모델 요청 + 도구 응답":r.report?"모델의 최종 답변":next?"다음 모델 시도":"기록 종료"}<b>${diff!=null?"메시지 "+(diff>=0?"+":"")+diff:""}</b></div>
      <div><strong>${next?next.round+"차 입력":r.report?"종료 시 집계":"마지막 상태"} · ${fmt(r.nextMessages)}개</strong><div>${last?"인용 "+chips(last):next?chips(next.before,r.added):"다음 입력 없음"}</div></div>
      ${next?`<button data-round="${i+1}" class="next-call">다음 입력 보기</button>`:""}
    </div>
    <details><summary>어떤 메시지가 쌓였나요?</summary>
      <p>첫 요청은 개발자 지침과 사용자 질문으로 시작합니다. 실습 코드에 정의된 질문은 “PR 리뷰 대기시간을 계산하는 테스트가 실패하고 있어. 원인을 분석하고 수정 방향을 알려줘.”입니다.</p>
      <p> 도구 호출 요청과 도구 응답을 한 쌍씩 추가합니다. 마지막 답변은 종료 시 집계에 포함합니다.</p>
      <div class="messages">${Array.from({length:r.nextMessages??r.messages},(_,j)=>`<span class="${j>=r.messages?"inserted":""}">M${String(j+1).padStart(2,"0")} · ${j===0?"지침":j===1?"질문":j%2?"도구 응답":r.report&&j===r.messages?"최종 답변":"호출 요청"}</span>`).join("")}</div>
      <p>역할과 M 번호는 실행 방식과 메시지 수로 복원한 표시입니다. 도구 목록은 메시지와 별도로 전달합니다. E 번호는 관측 기록을 연결하는 키입니다.</p>
    </details></section>`;
}

// Estimate only horizontal bar width. Parentage and links always use validated IDs.
function bar(root,s) {
  const origin=BigInt(root.start_ns),total=Number(BigInt(root.end_ns)-origin);
  if(total<=0)return "";
  const pct=n=>Math.min(100,Math.max(0,Number(n)*100/total));
  const start=pct(BigInt(s.start_ns)-origin), width=pct(BigInt(s.end_ns)-BigInt(s.start_ns));
  return `<span class="axis"><i style="left:${start}%;width:${width}%"></i></span>`;
}
const treeNode=(s,k,selected)=>`<button class="leaf ${s.type} ${s.key}" data-step="${k}" aria-pressed="${k===selected}">
  ${badge(s.type)}<span>${esc(s.name)}</span><small>${s.type==="Span"?duration(s.obj):s.type==="Log"?"연결":"포함"}</small>
</button>`;
export function dataView(t,i,k){
  const r=t.rounds[i],a=stages(t.root,r), root=rootNode(t.root), s=k===-1?root:a[k];
  const child=n=>treeNode(a[n],n,k);
  const owner=s.owner;
  const label=s.type==="Event"?"포함하는 Span":s.type==="Log"?"연결된 Span":"이 Span";
  const links=[
    ["span.trace_id",owner.trace_id],
    ["span.span_id",owner.span_id],
    ...(s.type==="Span" ? [["parent_span_id",owner.parent_span_id??"없음 · 루트"]] : []),
    ...(s.type==="Log" ? [["log.trace_id",s.obj.trace_id],["log.span_id",s.obj.span_id]]:[])
  ];
  const array=s.type==="Log"?"snapshot.logs[]":s.type==="Span"?"snapshot.spans[]":"snapshot.spans[].events[]";
  const entries=Object.entries(attrs(s.obj)).map(([key,v])=>[key,JSON.stringify(v)]);
  const body=s.type==="Log" ? `<h3>Body · 기록한 내용</h3><pre>${esc(JSON.stringify(s.obj.body,null,2))}</pre>`:"";
  const total=t.rounds.reduce((n,row)=>n+1+row.tools.length,1);
  return `<div class="data-grid">
    <section class="tree">
      <div class="legend-line"><b>Trace</b><span>분석 Span ${total}개 중 ${r.round}차 상세</span></div>
      ${treeNode(root,-1,k)}
      <div class="children">
        ${child(1)}
        <div class="nested">${child(0)}</div>
        ${r.decision?child(2):""}
        ${r.tools.map((tool,j)=>child(j+3)).join("")}
        ${r.result?`<div class="nested">${child(a.length-1)}</div>`:""}
        ${r.report?child(a.length-1):""}
      </div>
      <p class="explain">모델과 도구의 부모는 모두 <code>invoke_agent</code>입니다. <code>decision</code>은 루트에, <code>lab.input.ready</code>는 모델 Span에 들어갑니다.</p>
      <h3>전체 실행 시간 · ${duration(t.root)}</h3>
      <div class="scale"><span>0</span><span>모델</span><span>도구</span><span>${duration(t.root)}</span></div>
      ${t.rounds.map((row,n)=>[row.model,...row.tools].map((obj,j)=>`<button class="water ${j?"tool":""}" data-jump="${n}" data-part="${j?j+2:1}" aria-pressed="${obj===owner}">
        <span>${row.round}차 ${esc(toolName(obj)??"chat")}</span>${bar(t.root,obj)}<span>${duration(obj)}</span>
      </button>`).join("")).join("")}
      <small>루트 시작 시각 기준입니다. 짧은 구간은 최소 너비로 표시합니다.</small>
    </section>
    <section class="inspector">
      <div class="focus-title">${badge(s.type)}<strong>${esc(s.name)}</strong><button data-view="flow">동작 보기</button></div>
      <code class="path">${array}</code>
      <p>${esc(s.description)}</p>
      <h3>${label} · ${esc(owner.name)}</h3>
      <div class="key-links">${factRows(links)}</div>
      <div class="key-rule">${s.type==="Log"?"두 ID가 모두 일치해 이 Log를 연결합니다.":s.type==="Event"?"Event는 이 Span의 events 배열에 들어갑니다.":owner.parent_span_id?"부모 ID가 루트 Span의 ID인 …"+tail(t.root.span_id)+"와 같습니다.":"이 Span이 Trace의 시작입니다."}</div>
      ${body}
      <h3>Attributes · 속성값</h3>
      <div class="key-links attrs">${factRows(entries)}</div>
      <details><summary>Resource · 실행 환경과 계측 범위</summary>
        <div class="key-links">${factRows([...Object.entries(owner.resource),["scope_name",owner.scope_name],["scope_version",owner.scope_version]])}</div>
      </details>
      <details><summary>정제된 SDK 기록 JSON</summary><pre>${esc(JSON.stringify(s.obj,null,2))}</pre></details>
    </section>
  </div>
  <div class="instrument">
    <div><strong>SDK가 자동으로 채우는 값</strong><p>Trace ID, Span ID, 시작·종료 시각, Event 시각을 채웁니다. 코드에서 전달한 부모 컨텍스트로 자식 Span과 Log를 연결합니다.</p></div>
    <div><strong>에이전트 코드가 직접 넣는 값</strong><p>Span의 시작과 종료를 지정하고 호출 차수, 모델의 사용량, 도구 이름, 근거 ID를 기록합니다. SDK가 업무의 의미를 추측하지는 않습니다.</p><code>${esc(s.sdk)}</code></div>
  </div>`;
}
