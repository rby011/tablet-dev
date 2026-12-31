"use strict";

// Correlate an SDK snapshot without mutating it. Timestamps order the display;
// they never establish a relationship. Ambiguous records stay inspectable.
function correlate(snapshot) {
  const list = value => Array.isArray(value) ? value : [];
  const attr = (row,key) => row?.attributes?.[key];
  const op = row => attr(row,"gen_ai.operation.name");
  const round = row => attr(row,"lab.round");
  const attempt = row => attr(row,"lab.attempt");
  const evidenceId = row => attr(row,"lab.evidence.id");
  const only = rows => rows.length === 1 ? rows[0] : null;
  const events = span => list(span?.events);
  const spans = list(snapshot?.spans);
  const logs = list(snapshot?.logs);
  const used = new Set();
  const steps = [];
  const result = root => {
    const orphan = row => !used.has(row);
    return {root,steps,unmatched:{
      spans:spans.filter(orphan), logs:logs.filter(orphan),
      events:spans.flatMap(events).filter(orphan)
    }};
  };

  const sameSpan = (a,b) => a?.trace_id === b?.trace_id && a?.span_id === b?.span_id;
  const uniqueSpan = span => /^[a-f0-9]{32}$/.test(span?.trace_id) && !/^0+$/.test(span.trace_id)
    && /^[a-f0-9]{16}$/.test(span.span_id) && !/^0+$/.test(span.span_id)
    && only(spans.filter(s=>sameSpan(s,span)));
  const root = only(spans.filter(s=>op(s)==="invoke_agent" && s.parent_span_id===null));
  if (!root || !uniqueSpan(root) || !attr(root,"lab.run_id")) return result(null);
  used.add(root);

  const sameRun = log => ["lab.run_id","lab.source.fixture","lab.source.revision"].every(
    key => attr(root,key) && attr(root,key)===attr(log,key));
  const logFor = (span,name) => only(logs.filter(l=>l?.event_name===name && sameSpan(l,span)
    && l.scope_name===span.scope_name && sameRun(l)));
  const validTurn = s => Number.isSafeInteger(round(s)) && round(s)>0
    && Number.isSafeInteger(attempt(s)) && attempt(s)>0;
  const sameTurn = (a,b) => round(a)===round(b) && attempt(a)===attempt(b);
  const children = spans.filter(s=>s?.trace_id===root.trace_id && s.parent_span_id===root.span_id
    && s.scope_name===root.scope_name && uniqueSpan(s) && validTurn(s));
  // SDK nanoseconds are strings. Converting them to Number would lose precision.
  const start = s => /^\d{1,20}$/.test(s.start_ns) ? BigInt(s.start_ns) : 0n;
  children.sort((a,b)=>start(a)<start(b) ? -1 : start(a)>start(b) ? 1 : 0);
  const models = children.filter(s=>op(s)==="chat");
  const tools = children.filter(s=>op(s)==="execute_tool");
  const evidence = [];

  for (const model of models) {
    const step = {model,inputEvent:null,decision:null,tools:[],report:null,evaluation:null,inputs:[]};
    steps.push(step);
    used.add(model);
    const input = only(events(model).filter(e=>e?.name==="lab.input.ready"));
    if (Array.isArray(attr(input,"lab.evidence.ids"))) {
      step.inputEvent = input;
      used.add(input);
    }
    if (model.status_code===2 || !only(models.filter(m=>sameTurn(m,model)))) continue;
    const decision = only(events(root).filter(e=>e?.name==="decision" && round(e)===round(model)));
    const action = attr(decision,"lab.action");
    if (!decision || !sameTurn(decision,model) || !["tool","finish"].includes(action)) continue;
    used.add(decision);
    step.decision = decision;
    if (action==="tool") {
      // A tool's attempt counter starts over at 1, even after a model retry.
      const group = tools.filter(t=>round(t)===round(model));
      for (const span of group) {
        if (!only(group.filter(t=>sameTurn(t,span)))) continue;
        used.add(span);
        const entry = {span,logs:[]};
        step.tools.push(entry);
        const log = logFor(span,"lab.evidence");
        if (!log || !sameTurn(log,span) || !evidenceId(span) || evidenceId(log)!==evidenceId(span)
          || !attr(span,"gen_ai.tool.name") || attr(log,"gen_ai.tool.name")!==attr(span,"gen_ai.tool.name")
          || attr(span,"lab.execution_status")!=="success" || attr(log,"lab.execution_status")!=="success") continue;
        entry.logs.push(log);
        evidence.push({span,log});
        used.add(log);
      }
    } else {
      const report = logFor(root,"lab.report");
      if (report?.body?.model_span_id!==model.span_id || round(report)!==round(model)) continue;
      step.report = report;
      used.add(report);
      // Evaluation is a separate trace. Only the evaluation log carries the
      // run and model references; its own span must match BOTH OTel IDs.
      const log = only(logs.filter(l=>l?.event_name==="gen_ai.evaluation.result"
        && sameRun(l) && attr(l,"lab.eval.model_span_id")===model.span_id));
      const span = log && only(spans.filter(s=>s?.name==="lab.evaluate" && s.parent_span_id===null
        && s.scope_name==="agent-lab.evaluator" && s.scope_name===log.scope_name
        && s.trace_id!==root.trace_id && sameSpan(s,log) && uniqueSpan(s)));
      if (span) {
        step.evaluation = {span,log};
        used.add(span);
        used.add(log);
      }
    }
  }
  for (const step of steps) {
    const ids = list(attr(step.inputEvent,"lab.evidence.ids"));
    for (const id of new Set(ids)) {
      const item = only(evidence.filter(e=>evidenceId(e.log)===id));
      if (item && round(item.span)<round(step.model)) step.inputs.push(item);
    }
  }
  return result(root);
}
