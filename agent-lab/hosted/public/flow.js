"use strict";

// Render the human action next to its owning SDK record. Only JSON already
// returned by the run endpoint is used. Browsing evidence never dispatches a job.
function renderFlow(record, index) {
  const {snapshot,state} = record;
  const {root,steps,unmatched} = correlate(snapshot);
  const html = value => String(value ?? "—").replaceAll("&","&amp;").replaceAll("<","&lt;")
    .replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
  const attr = (row,key) => row?.attributes?.[key];
  const round = span => attr(span,"lab.round");
  const attempt = span => attr(span,"lab.attempt");
  const tool = span => attr(span,"gen_ai.tool.name");
  const evidence = log => attr(log,"lab.evidence.id");
  const count = span => attr(span,"lab.message_count");
  const fmt = n => Number.isFinite(n) ? n.toLocaleString("ko-KR") : "—";
  const code = value => `<code>${html(value)}</code>`;
  const labels = new Map([["run_test","실패 재현"],["read_file","테스트 확인"],
    ["read_spec","사양 조회"],["search_code","구현 검색"]]);
  const nano = value => /^\d{1,20}$/.test(value) ? BigInt(value) : null;
  function elapsed(a,b) {
    const start=nano(a), end=nano(b);
    if (start===null || end===null || end<start) return "—";
    const delta=Number(end-start);
    if (!delta) return "0 ms";
    if (delta<1000) return fmt(delta)+" ns";
    if (delta<1000000) return fmt(Math.round(delta/1000))+" μs";
    return fmt(Math.round(delta/10000)/100)+" ms";
  }
  const duration = span => elapsed(span.start_ns,span.end_ns);
  const json = obj => `<pre tabindex="0">${html(JSON.stringify(obj,null,2))}</pre>`;
  const extra = Object.values(unmatched).reduce((n,rows)=>n+rows.length,0);
  const rest = extra ? `<details class="unmatched"><summary>연결되지 않은 기록 ${extra}개</summary>
    <p>소속을 확인할 수 없거나 중복된 기록은 단계에 배정하지 않았습니다.</p>${json(unmatched)}</details>` : "";
  if(!root) return `<div class="pane">분석의 루트 Span을 식별할 수 없습니다.${rest}</div>`;

  const matches = row => row.trace_id===root.trace_id;
  const spans = snapshot.spans.filter(matches);
  const tally = `<span class="tally">Span ${spans.length} · Event ${spans.reduce((n,s)=>n+s.events.length,0)} · Log ${snapshot.logs.filter(matches).length}</span>`;
  const head = `<details class="rootrow"><summary>
    <span><strong>분석 Trace</strong> ${code(root.trace_id)}</span>${tally}
    <span class="rootname">루트 Span · ${code("invoke_agent")} ${code(root.span_id)}</span>
    <strong>${duration(root)}</strong>
    </summary><p>루트 Span은 에이전트 실행 전체를 감쌉니다. 각 모델과 도구의 부모 Span ID가 이 값과 같습니다.</p>${json(root)}</details>`;
  if(!steps.length) return head+`<div class="pane">연결된 모델 호출이 없습니다.${rest}</div>`;
  const active = steps[index] ?? steps[0];
  const {model,decision,inputEvent,tools,report,evaluation} = active;
  const firstTool = tools[0]?.span;
  const isFinal = attr(decision,"lab.action")==="finish";
  const isError = s => s.status_code===2;
  const action = step => {
    if (isError(step.model)) return "모델 호출 실패";
    if (!step.decision) return "결정 기록 없음";
    if (attr(step.decision,"lab.action")==="finish") return "최종 진단";
    return labels.get(tool(step.tools[0]?.span)) ?? "도구 선택";
  };
  const rail = steps.map((step,i)=>{
    const m=step.model;
    const output = evidence(step.tools.find(entry=>entry.logs.length)?.logs[0]);
    const badge = output ? "결과 "+output : (step.report?"보고서":isError(m)?"오류":step.tools.some(t=>isError(t.span))?"도구 오류":"");
    const retry = attempt(m)>1?" · 재시도 "+(attempt(m)-1):"";
    return `<button data-step="${i}" aria-pressed="${active===step}">
      <strong>${round(m)}차${retry}　${action(step)}</strong>
      <small>입력 ${fmt(count(m))}개${badge?" · "+html(badge):""}</small></button>`;
  }).join("");
  const selected = `<div class="timeline" role="group" aria-label="모델 호출 순서">${rail}</div>`;

  // A reference can be followed only if the corresponding earlier Log was matched.
  const messageId = n => "M"+String(n).padStart(2,"0");
  const inputIds = attr(inputEvent,"lab.evidence.ids") ?? [];
  const messages = inputIds.map((id,i)=>{
    const item=active.inputs.find(x=>evidence(x.log)===id);
    const origin=item ? steps.findIndex(s=>s.tools.some(entry=>entry.span===item.span)) : -1;
    const pair=count(model)===2+2*inputIds.length ? messageId(3+i*2)+"·"+messageId(4+i*2)+" " : "";
    return origin<0?`<span>${html(id)} · 연결 미확인</span>` :
      `<button class="jump" data-step="${origin}" aria-label="${round(item.span)}차 ${html(id)} 근거로 이동">${pair}<b>${html(id)}</b></button>`;
  }).join("");
  const memory = `<div class="memory"><b>입력 Memory · ${fmt(count(model))}개</b>
    ${count(model)>=2?"<span>M01·M02 지침과 질문</span>":""}${messages}</div>`;

  // Each disclosure describes one actual record. Offsets are relative to the
  // analysis root, including for the subsequent independent evaluator.
  function row(kind,obj,owner,title,description,context="") {
    const isSpan=kind==="Span";
    const key=obj.event_name ?? obj.name;
    const mark=elapsed(root.start_ns,isSpan?obj.start_ns:obj.time_ns);
    const identity=isSpan ? `Span ID ${code(owner.span_id)}` :
      `${owner===root?"루트":owner===model?"모델":owner===evaluation?.span?"평가":"도구"} Span ${code(owner.span_id)}`;
    const meta=isSpan && owner.parent_span_id ? `부모 Span ID ${code(owner.parent_span_id)}` : "";
    return `<details class="signal ${kind.toLowerCase()}">
      <summary><span class="point">+${mark}</span>
        <span class="behavior"><strong>${html(title)}</strong><small>${html(description)}</small></span>
        <span class="wire"><span><b>${kind}</b> ${code(key)}</span><small>${identity}</small></span>
      </summary>
      <div class="payload"><div>Trace ID ${code(owner.trace_id)} ${meta}</div>
        ${context?`<p>${html(context)}</p>`:""}${json(obj)}</div>
    </details>`;
  }
  const missing = text => `<p class="gap">${html(text)}</p>`;
  const usage = key => attr(model,"gen_ai.usage."+key);
  const modelStats = Number.isFinite(usage("input_tokens")) ?
    " · 입력 "+fmt(usage("input_tokens"))+" / 출력 "+fmt(usage("output_tokens"))+" 토큰" : "";
  const finish = attr(model,"gen_ai.response.finish_reasons")?.[0];
  const failReason = attr(model,"error.type") ?? finish ?? state.stop_reason;
  let rows = row("Span",model,model,isError(model)?"모델 호출 실패":"모델 호출 시작",
    duration(model)+(isError(model)?" · "+failReason:modelStats),"모델 호출의 시작 시각과 소요 시간입니다. 입력과 출력의 토큰 수는 모델이 보고한 경우에만 표시합니다.");
  rows += inputEvent ?
    row("Event",inputEvent,model,"모델 입력 준비",inputIds.length ? "이전 근거 "+inputIds.join(" · ") : "이전 근거 없이 시작",
      "이 Event는 위 모델 Span 안에서 발생했습니다. lab.evidence.ids가 현재 입력으로 사용한 도구 결과를 가리킵니다.") :
    missing("모델 입력 Event를 찾지 못했습니다.");
  if (decision) {
    rows += row("Event",decision,root,isFinal?"에이전트가 진단 채택":"에이전트가 도구 호출 결정",
      isFinal?"분석을 마치고 보고서를 기록합니다.":tool(firstTool)??"도구 Span 미확인",
      "에이전트의 루트 Span에 기록된 결정입니다. lab.round와 lab.attempt가 모델 호출과 일치합니다.");
  } else {
    rows += missing("이번 시도에 연결된 결정 Event가 없습니다."+(failReason?" · "+failReason:""));
  }

  function meaning(log) {
    const f=log.body?.facts ?? {};
    switch(tool(log)) {
      case "run_test": return "기대 "+fmt(f.expected_minutes)+"분 · 실제 "+fmt(f.actual_minutes)+"분";
      case "read_file": return "PR 생성 "+f.created_at+" · 봇 "+f.first_bot_at+" · 사람 "+f.first_human_at;
      case "read_spec": return f.first_human_only && f.exclude_bot ? "봇을 제외한 첫 사람 리뷰가 기준입니다." : "사양 확인";
      case "search_code": return f.aggregation==="min" && f.reviewer_filter_before_min===false ?
        "리뷰어 유형을 거르기 전에 최솟값을 구합니다." : "구현 확인";
      default: return "도구 결과";
    }
  }
  for (const {span,logs} of tools) {
    const failed=isError(span)||attr(span,"lab.execution_status")==="failed";
    const status=failed?"실행 실패 · "+(attr(span,"error.type")??"원인 미확인"):
      attr(span,"lab.execution_status")==="success"?"실행 성공":"상태 미확인";
    const result=attr(span,"lab.test.status")==="failed"?" · 테스트 실패":"";
    rows += row("Span",span,span,(labels.get(tool(span))??"도구 실행")+(tools.length>1?" · "+attempt(span)+"번째 시도":""),
      status+result+" · "+duration(span),"도구 Span과 모델 Span은 같은 루트의 자식입니다. 도구의 시도 번호는 모델과 별도로 셉니다.");
    if(!logs.length && !failed) rows+=missing("도구에 연결된 근거 Log가 없습니다.");
    for(const log of logs) {
      const id=evidence(log), where=log.body?.lines;
      const source=(log.body?.source_id??"")+(Array.isArray(where)?" · "+[...new Set(where)].join("~")+"행":"");
      const next=steps.findIndex(s=>s.inputs.some(x=>x.log===log));
      const linked=steps.find(step=>step.report)?.report;
      const sources=linked?.body?.cited_sources;
      let citation=state.report || linked ? "인용 여부 미확인" : "보고서 없음";
      if(Array.isArray(sources) && sources.every(c=>typeof c?.evidence_id==="string")) {
        citation=sources.some(c=>c.evidence_id===id) ? "최종 진단에 인용됨" : "최종 진단에 미인용";
      }
      rows+=row("Log",log,span,"근거 "+id+" 저장 · "+source,meaning(log),
        "근거 Log는 위 도구의 Trace ID와 Span ID를 함께 사용합니다.");
      rows+=`<div class="handover">${next>=0?
        `<button class="jump" data-step="${next}">${round(steps[next].model)}차 입력에서 ${html(id)} 보기</button>`:
        "<span>후속 입력에서 확인되지 않음</span>"}<small>${citation}</small></div>`;
    }
  }
  if(report) {
    const r=report.body;
    const cause=r.diagnosis_code==="bot_review_included"?"봇 리뷰를 계산에 포함":r.diagnosis_code==="insufficient_evidence"?"근거 부족":"기타";
    const fix=r.suggestion_code==="filter_humans_before_min"?"사람 리뷰 중 최초 시각 선택":r.suggestion_code==="request_more_evidence"?"추가 근거 요청":"기타";
    rows+=row("Log",report,root,"최종 진단 기록",cause+" · "+fix,
      "보고서는 루트 Span에 속합니다. body.model_span_id가 이번 모델을 가리킵니다. 평가 전 시점의 기록이므로 이후 평가 결과는 별도 Log에서 확인하세요.");
  } else if(isFinal) rows+=missing("최종 결정에 연결된 보고서 Log가 없습니다.");
  if(evaluation) {
    const {span,log}=evaluation;
    const label=attr(log,"gen_ai.evaluation.score.label");
    const status=isError(span)?"평가 오류":label==="correct"?"정답":label==="incorrect"?"오답":"판정 미확인";
    rows+=`<div class="evaltrace"><strong>별도 평가 Trace</strong> ${code(span.trace_id)}
      <small>같은 실행의 모델 Span ${code(model.span_id)}을 참조합니다.</small></div>`;
    rows+=row("Span",span,span,"진단 독립 평가",duration(span));
    rows+=row("Log",log,span,"평가 결과 · "+status,attr(log,"gen_ai.evaluation.name"),
      "평가 Log의 lab.run_id와 lab.eval.model_span_id로 분석과 연결합니다. 이 Log의 Span ID는 평가 Span 소속입니다.");
  } else if(report) rows+=missing("이 보고서에 연결된 평가 Trace가 없습니다.");
  return head+selected+memory+`<div class="signal-list" aria-label="${round(model)}차 동작과 관측 기록">
    <div class="signal-head"><span>시작 후</span><span>에이전트 동작</span><span>OTel 기록 · 눌러서 펼치기</span></div>
    ${rows}</div>`+rest;
}
