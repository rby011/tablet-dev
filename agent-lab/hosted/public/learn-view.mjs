import {ioFor} from "./learn-io.mjs";
import {systemView} from "./learn-system.mjs";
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
function memoryView(t,i,s) {
  const r=t.rounds[i], next=t.rounds[i+1];
  const chips = (xs,active=[])=>xs.length ? xs.map(x=>{
    const ri=t.rounds.findIndex(row=>row.added.includes(x));
    return `<button class="eid ${active.includes(x)?"new":""}" data-origin="${ri}" title="${esc(x)} 수집 단계">${esc(x)}</button>`;
  }).join(""):"<span>근거 없음</span>";
  const diff=r.nextMessages==null ? null : r.nextMessages-r.messages;
  const last=r.report?.body.cited_sources.map(x=>x.evidence_id);
  const applied=s.key==="result";
  const highlighted=s.key==="model"||s.key==="memory";
  return `<section class="memory-card"><div class="panel-top">${icon("memory")}<h2>Memory</h2><small>근거 번호를 누르면 수집 단계로 이동합니다.</small></div>
    <div class="evolution">
      <div class="bucket ${highlighted?"active":""}"><strong>${r.round}차 입력 · ${fmt(r.messages)}개</strong><div>${chips(r.before)}</div></div>
      <div class="delta ${s.key==="tool"||s.key==="decision"?"active":""}">${diff===2?"모델 요청 + 도구 응답":r.report?"모델의 최종 답변":next?"다음 모델 시도":"기록 종료"}<b>${diff!=null?"메시지 "+(diff>=0?"+":"")+diff:""}</b></div>
      <div class="bucket ${applied?"active":""}"><strong>${next?next.round+"차 입력":r.report?"종료 시 집계":"마지막 상태"} · ${fmt(r.nextMessages)}개</strong><div>${last?"인용 "+chips(last):next?chips(next.before,r.added):"다음 입력 없음"}</div></div>
      ${next?`<button data-round="${i+1}" class="next-call">다음 입력 보기</button>`:""}
    </div>
    <details id="messages"><summary>어떤 메시지가 쌓였나요?</summary>
      <p>첫 요청은 개발자 지침과 사용자 질문으로 시작합니다. 실습 코드에 정의된 질문은 “PR 리뷰 대기시간을 계산하는 테스트가 실패하고 있어. 원인을 분석하고 수정 방향을 알려줘.”입니다.</p>
      <p>도구 호출 요청과 도구 응답을 한 쌍씩 추가합니다. 마지막 답변은 종료 시 집계에 포함합니다.</p>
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

// A single selection drives the action, data, signal, containing span and storage path.
const pathFor=s=>s.type==="Log"?"snapshot.logs[]":s.type==="Span"?"snapshot.spans[]":"snapshot.spans[].events[]";
const pathLabel=s=>s.key==="flow"?"전체 분석":s.key==="model"?"모델 호출":s.key==="memory"?"입력 준비":
  s.key==="decision"?"행동 선택":s.key==="tool"?"도구 실행":s.name==="lab.report"?"최종 보고":"결과 기록";
const renderValue=(key,value)=>`<div class="kv"><code>${esc(key)}</code><b>${esc(value)}</b></div>`;
function signalFacts(s,r){
  const a=attrs(s.obj);
  switch(s.key){
    case "memory":return [["lab.evidence.ids",JSON.stringify(r.before)],["모델 Span · lab.message_count",r.messages]];
    case "decision":return [["lab.action",a["lab.action"]],["lab.round",r.round],["lab.attempt",r.attempt]];
    case "model":return [
      ["gen_ai.response.finish_reasons",a["gen_ai.response.finish_reasons"]?.join(", ")??"미수집"],
      ["gen_ai.usage.input_tokens",fmt(a["gen_ai.usage.input_tokens"])],
      ["gen_ai.usage.output_tokens",fmt(a["gen_ai.usage.output_tokens"])],
      ["gen_ai.usage.cache_read.input_tokens",fmt(a["gen_ai.usage.cache_read.input_tokens"])]
    ];
    case "tool":return [["gen_ai.tool.name",toolName(s.obj)],["lab.execution_status",a["lab.execution_status"]],
      ["lab.attempt",a["lab.attempt"]],...["lab.test.status","lab.evidence.id"].filter(key=>Object.hasOwn(a,key)).map(key=>[key,a[key]])];
    case "result":{
      const body=s.obj.body;
      if(r.report)return [["body.model_span_id",body.model_span_id],
        ["body.cited_sources",ids(body.cited_sources.map(c=>c.evidence_id))],["body.diagnosis_code",body.diagnosis_code]];
      if(s.name==="lab.tool.result")return [["body.outcome",body.outcome],["body.items[].evidence_id",ids(r.added)],
        ...(body.items.length?[["body.items[0].source_id",body.items[0].source_id],["body.items[0].lines",JSON.stringify(body.items[0].lines)]]:[])];
      return [["lab.evidence.id",a["lab.evidence.id"]],["body.source_id",body.source_id],
        ...Object.entries(body.facts).map(([key,val])=>["body.facts."+key,val])];
    }
    default:return [["gen_ai.agent.name",a["gen_ai.agent.name"]],["lab.model_attempts",a["lab.model_attempts"]],["lab.tool_attempts",a["lab.tool_attempts"]]];
  }
}
const ioBox=(item,kind)=>`<div class="io ${kind}"><div><span>${kind==="in"?"IN":"OUT"}</span>${esc(item.label)}</div>
    <strong>${esc(item.value)}</strong><p>${esc(item.note)}</p></div>`;
function ioView(t,i,s){
  const data=ioFor(t,i,s);
  return `<section class="pane inputs" aria-label="입력과 출력">
    <div class="panel-top">${icon("flow")}<h2>입력과 출력</h2><small>${esc(pathLabel(s))}</small></div>
    <div class="io-chain">${ioBox(data.input,"in")}<div class="transfer" aria-hidden="true"></div>${ioBox(data.output,"out")}</div>
  </section>`;
}
function telemetry(s,r){
  const signal=s.type==="Span"?"실행 구간":s.type==="Log"?"결과 기록":"발생 시점";
  const facts=signalFacts(s,r);
  if(s.type!=="Event") facts.push(["span_id",s.obj.span_id]);
  const error=attrs(s.obj)["error.type"];
  if(error)facts.unshift(["error.type",error]);
  return `<section class="pane telemetry" aria-label="선택된 텔레메트리">
    <div class="panel-top">${icon("model")}<h2>텔레메트리</h2><small>${signal}${s.type==="Span"?" · "+duration(s.obj):""}</small></div>
    <div class="signal-name">${badge(s.type)}<strong>${esc(s.name)}</strong></div>
    <div class="fields">${facts.map(([key,value])=>renderValue(key,value)).join("")}</div>
    <div class="emit"><span>SDK 계측 예시</span><code>${esc(s.sdk)}</code></div>
  </section>`;
}
function toolAttempt(node,row){
  if(node.key!=="tool" || row.tools.length<2)return "";
  const failed=node.obj.status_code===2;
  return `<span class="tool-attempt${failed?" failed":""}">시도 ${attrs(node.obj)["lab.attempt"]} · ${failed?"실패":"성공"}</span>`;
}
function traceView(t,i,nodes,k,s){
  const r=t.rounds[i];
  const branch=(node,j)=>{
    const selected=k===j;
    const parent=!selected&&node.type==="Span"&&node.obj===(s.type==="Span"?t.root:s.owner);
    const name=node.key==="flow"?"invoke_agent":node.name;
    return `<button class="leaf${parent?" owner":""}" data-tree="${j}" aria-pressed="${selected}" title="${esc(node.name)}">
      ${badge(node.type)}<span class="leaf-label"><code>${esc(name)}</code>${toolAttempt(node,r)}</span>${node.type==="Span"?`<small>${duration(node.obj)}</small>`:""}</button>`;
  };
  const child=n=>branch(nodes[n],n);
  const owner=s.owner;
  // Tool retries have an independent counter. Their result log shares the tool span.
  const heading=k===-1?"전체 실행":r.round+"차 · "+(toolName(owner)?
    "도구 시도 "+attrs(owner)["lab.attempt"]:"모델 시도 "+r.attempt);
  const context=s.type==="Log"?"같은 Trace ID와 Span ID로 연결":s.type==="Event"?"이 Span의 events[]에 포함":k===-1?"분석의 루트 Span":"루트와 parent_span_id로 연결";
  return `<section class="pane structure" aria-label="텔레메트리 구조">
    <div class="panel-top">${icon("data")}<h2>Trace 구조</h2><small>${heading}　<code title="${esc(owner.trace_id)}">ID …${esc(tail(owner.trace_id))}</code></small></div>
    <div class="tree">${branch(rootNode(t.root),-1)}
      <div class="children">
        ${child(1)}
        <div class="children">${child(0)}</div>
        ${r.decision?child(2):""}
        ${r.tools.map((_,j)=>child(j+3)).join("")}
        ${r.result?`<div class="children">${child(nodes.length-1)}</div>`:""}
        ${r.report?child(nodes.length-1):""}
      </div>
    </div>
    <div class="parent-id">${context}<code>${esc(s.type==="Span"&&k!==-1?"parent_span_id · "+owner.parent_span_id:"span_id · "+owner.span_id)}</code></div>
  </section>`;
}
function technical(t,s){
  const owner=s.owner, obj=s.obj;
  const links=[["span.trace_id",owner.trace_id],["span.span_id",owner.span_id],
    ["parent_span_id",owner.parent_span_id??"없음 · 루트"],
    ...(s.type==="Log"?[["log.trace_id",obj.trace_id],["log.span_id",obj.span_id]]:[])];
  return `<details id="raw" class="extra"><summary>${badge(s.type)} ${esc(s.name)} · 속성과 JSON</summary>
    <div class="raw-grid">
      <div>
        <h3>${s.type==="Event"?"Event를 담은 Span":s.type==="Log"?"Log에 연결된 Span":"선택한 Span"} · ${esc(owner.name)}</h3>
        ${links.map(entry=>renderValue(...entry)).join("")}
        <h3>Resource · 계측 범위</h3>
        ${[...Object.entries(owner.resource),["scope_name",owner.scope_name],["scope_version",owner.scope_version]].map(entry=>renderValue(...entry)).join("")}
        <p>컨텍스트를 전달하면 SDK가 ID와 시각을 채웁니다. 에이전트가 Span을 열고 닫으며 호출 차수, 모델 사용량, 도구 이름과 근거 ID를 직접 기록합니다.</p>
      </div>
      <div><h3>정제된 SDK 기록 · ${pathFor(s)}</h3><pre>${esc(JSON.stringify(obj,null,2))}</pre></div>
    </div></details>
    <details id="waterfall" class="extra"><summary>전체 Span 타임라인 · ${duration(t.root)}</summary>
      ${t.rounds.map((row,n)=>[row.model,...row.tools].map((span,j)=>`<button class="water ${j?"tool":""}" data-jump="${n}" data-part="${j?j+2:1}" aria-pressed="${span===owner}">
        <span>${row.round}차 ${esc(toolName(span)??"chat")}</span>${bar(t.root,span)}<span>${duration(span)}</span>
      </button>`).join("")).join("")}
      <small>루트 시작 시각 기준입니다. 짧은 구간은 최소 너비로 표시합니다.</small>
    </details>`;
}
function transport(s,lane,example) {
  const log=s.type==="Log";
  const writer=log?"SimpleLogRecordProcessor":"SimpleSpanProcessor";
  const buffer=log?"InMemoryLogRecordExporter":"InMemorySpanExporter";
  const source=log?"Log 발행":s.type==="Span"?"Span 종료":"소속 Span 종료";
  return `<section class="route" aria-label="선택 기록의 처리 경로">
    <div class="panel-top">${icon("system")}<h2>수집 경로</h2><small>${example?"내장 예시 · 태블릿 실행 시 경로 설명":"태블릿 실행 · SDK 스냅샷"}</small></div>
    <div class="pipeline">
      <div><b>${source}</b><code>${esc(s.name)}</code></div>
      <div><b>SDK 처리</b><code>${writer}</code></div>
      <div><b>메모리 내보내기</b><code>${buffer}</code></div>
      <div><b>Actions 작업 로그</b><code>${pathFor(s)}</code></div>
      <div><b>Worker · D1</b><code>runs.record</code></div>
    </div>
    <details id="systems"><summary>시스템 구성과 로컬 OTLP 실험</summary>${systemView(lane)}</details>
  </section>`;
}

export function mapView(t,i,k,{lane="hosted",example=false}={}){
  const row=t.rounds[i], nodes=stages(t.root,row), s=k===-1?rootNode(t.root):nodes[k];
  const pos=k<0?"전체 실행":(k+1)+" / "+nodes.length;
  return `<section class="board">
    <div class="panel-top">
      ${icon("flow")}<h2>에이전트 동작</h2><span class="counter">${pos}</span>
      <small>동작이나 Trace 항목을 누르면 같은 기록이 함께 표시됩니다.</small>
    </div>
    <div class="tracks" style="--count:${nodes.length}">
      ${nodes.map((node,n)=>`<button class="stage" data-step="${n}" aria-pressed="${n===k}">
        <span class="medal">${icon(node.key,22)}</span>
        <span class="role">${node.role}</span><strong>${esc(node.action)}</strong>${toolAttempt(node,row)}
      </button>`).join("")}
    </div>
    <div class="narration" role="status">${badge(s.type)}<p>${esc(s.description)}</p></div>
  </section>
  <div class="linked" data-selected="${k}" data-round-index="${i}">
    ${ioView(t,i,s)}${telemetry(s,row)}${traceView(t,i,nodes,k,s)}
  </div>
  ${memoryView(t,i,s)}
  ${transport(s,lane,example)}
  ${technical(t,s)}`;
}
