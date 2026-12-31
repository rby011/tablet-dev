// comparison_v1. Reconstruct one analysis before joining runs. The original
// evaluator scope, model text and another run's E numbers are never inputs.
const VERSION = "307cb24d513af7c0314c45bde4795064f2cfa7f1";
const MODEL = "gpt-5.4-mini";
const INPUT = "gen_ai.usage.input_tokens", OUTPUT = "gen_ai.usage.output_tokens";
const CACHE = "gen_ai.usage.cache_read.input_tokens";
const SOURCE = ["lab.run_id", "lab.source.fixture", "lab.source.revision"];
const KEYS = ["reproduction","specification","cause","suggestion","question"];
const test = "test_review.py", rule = "review_wait_time.json", code = "review.py";
const LENGTH = {[test]:24,[rule]:4,[code]:13};
const observation = {expected_minutes:30,actual_minutes:3};
const guided = {
  run_test:[test,[24,24],observation],
  read_file:[test,[15,24],{created_at:"10:00",first_bot_at:"10:03",first_human_at:"10:30"}],
  read_spec:["KPI-001",undefined,{first_human_only:true,exclude_bot:true}],
  search_code:[code,[8,13],{aggregation:"min",reviewer_filter_before_min:false}]
};
const automatic = ["list_files","read_file","search_text","run_tests"];
const OP = "gen_ai.operation.name", TOOL = "gen_ai.tool.name", EID = "lab.evidence.id";
const STATUS = "lab.execution_status", ROUND = "lab.round", ATTEMPT = "lab.attempt";
const op = row => row.attributes[OP];
const round = row => row.attributes[ROUND];
const attempt = row => row.attributes[ATTEMPT];
const int = (v,max=2147483647) => Number.isSafeInteger(v) && v>=0 && v<=max;
const match = (s,re) => typeof s==="string" && re.test(s);
const nano = t => match(t,/^[0-9]{16,20}$/);
const hex = (v,n) => match(v,/^[a-f0-9]+$/) && v.length===n && !/^0+$/.test(v);
const check = ok => { if (!ok) throw new Error("invalid_observation"); };
const one = rows => { check(rows.length===1); return rows[0]; };
const range = (r,lo,hi) => Array.isArray(r) && r.length===2 && r.every(n=>int(n,hi))
  && r[1]>=r[0] && r[0]>=lo;
function fields(obj, required, optional=[]) {
  check(obj && typeof obj==="object" && !Array.isArray(obj) &&
    required.every(k=>Object.hasOwn(obj,k)) &&
    Object.keys(obj).every(k=>required.includes(k)||optional.includes(k)));
}
const canonical = v => JSON.stringify(v, (_,x) => x && typeof x==="object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])) : x);
const equal = (x,y) => canonical(x)===canonical(y);
const collapse = rows => [...new Map(rows.map(row=>[canonical(row),row])).values()];

function envelope(record, b) {
  const {mode,state:s,snapshot,grade,http_status,error} = record;
  fields(record,["state","snapshot","grade","mode","error","http_status","request_id"]);
  check(["mock","live"].includes(mode));
  fields(snapshot,["spans","logs"]);
  check(Array.isArray(snapshot.spans) && snapshot.spans.length<=70 &&
    Array.isArray(snapshot.logs) && snapshot.logs.length<=32);
  fields(s,["phase","stop_reason","round","revision","llm_call_count","tool_call_count",
    "external_requests","retry_count","message_count","pending_tool_call_id","report"]);
  const done = s.phase==="completed";
  check((done ? s.stop_reason==="stop" : s.phase==="failed" && ["invalid_response",
    "request_limit","time_limit","deadline_exceeded","output_truncated","model_error",
    "tool_error"].includes(s.stop_reason)) && s.pending_tool_call_id===null &&
    int(s.revision) && int(s.round,10) && int(s.llm_call_count,10) && int(s.tool_call_count,20) &&
    int(s.external_requests,mode==="live" ? s.llm_call_count : 0) && int(s.retry_count,20) &&
    int(s.message_count,22) && (done ? !!s.report : s.report===null));
  if (b) {
    check(match(record.request_id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
    check(equal(grade,{status:done ? "pending" : "ineligible"}));
    check((http_status===null || mode==="live" && int(http_status,599) && http_status>=100) &&
      (error===null || mode==="live" && ["timeout","service_unavailable","blocked",
        "invalid_request","invalid_response","transport","http_error"].includes(error)));
  }
}

function header(row,log,b) {
  const version = b ? "1.2.0" : "1.1.0";
  fields(row,["scope_version","scope_name","trace_id","span_id","resource","attributes",
    ...(log ? ["time_ns","observed_ns","severity_number","severity_text","event_name","body"]
      : ["parent_span_id","start_ns","end_ns","kind","status_code","name","events"])]);
  check(row.scope_version===version && hex(row.trace_id,32) && hex(row.span_id,16) &&
    equal(row.resource,{"service.name":"agent-lab","lab.schema.version":version}));
  if (log) {
    check(nano(row.time_ns) && nano(row.observed_ns) && row.severity_number===9 && row.severity_text==="INFO");
    return;
  }
  check(nano(row.start_ns) && nano(row.end_ns) && BigInt(row.start_ns)<=BigInt(row.end_ns) &&
    ["INTERNAL","CLIENT"].includes(row.kind) && [0,2].includes(row.status_code) && Array.isArray(row.events));
  for (const e of row.events) {
    fields(e,["name","attributes","time_ns"]);
    check(nano(e.time_ns));
  }
}
function inspectModel(span,mode) {
  const a=span.attributes, live=mode==="live";
  fields(a,[OP,ROUND,ATTEMPT,"gen_ai.provider.name","gen_ai.request.model","lab.message_count"],
    ["gen_ai.response.finish_reasons","error.type",...(live?[INPUT,OUTPUT,CACHE,"gen_ai.response.model"]:[])]);
  const reason=a["gen_ai.response.finish_reasons"];
  check(span.name==="chat "+MODEL && a["gen_ai.provider.name"]==="openai" &&
    a["gen_ai.request.model"]===MODEL && a["lab.message_count"]===round(span)*2 &&
    (!reason || Array.isArray(reason) && reason.length===1 &&
      ["tool_calls","stop","length","content_filter"].includes(reason[0])));
  if (Object.hasOwn(a,"gen_ai.response.model"))
    check(match(a["gen_ai.response.model"],/^gpt-5\.4-mini(?:-\d{4}-\d{2}-\d{2})?$/));
  for (const key of [INPUT,OUTPUT,CACHE]) if (Object.hasOwn(a,key)) check(int(a[key]));
  if (Object.hasOwn(a,CACHE)) check(a[CACHE]<=a[INPUT]);
  const input=one(span.events);
  check(input.name==="lab.input.ready");
  fields(input.attributes,["lab.evidence.ids"]);
  const ids=input.attributes["lab.evidence.ids"];
  check(Array.isArray(ids) && ids.every(id=>match(id,/^E[0-9]{2}$/)));
}

function fragments(body,name,eid,b) {
  if (!b) {
    const [source,lines,facts]=guided[name];
    check(equal(body,{source_id:source,lines,facts}));
    return [{source_id:source==="KPI-001"?rule:source,lines,
      evidence_id:eid,kind:name==="run_test"?"test":"lines"}];
  }
  fields(body,["outcome","items","truncated"]);
  const {outcome,items,truncated}=body;
  check(Array.isArray(items) && items.length<=8 && typeof truncated==="boolean" &&
    ["list","content","empty","invalid"].includes(outcome) &&
    (items.length>0)===(outcome==="content") && (name==="list_files")===(outcome==="list"));
  if (name==="run_tests") check(items.length===1);
  if (name==="read_file") check(items.length<=1 && ["content","invalid"].includes(outcome));
  if (name==="search_text") check(["content","empty"].includes(outcome));
  if (truncated) check(name==="search_text" && items.length===8);
  for (const item of items) {
    fields(item,["source_id","kind","lines","facts","evidence_id"]);
    check(typeof item.source_id==="string" && Object.hasOwn(LENGTH,item.source_id) &&
      range(item.lines,1,LENGTH[item.source_id]));
    if (name==="search_text") check(item.lines[0]===item.lines[1]);
    if (name==="run_tests") check(item.kind==="test" && item.source_id===test &&
      equal(item.lines,[24,24]) && equal(item.facts,observation));
    else check(item.kind==="lines" && equal(item.facts,{}));
  }
  return items;
}

function inspectReport(report, evidence, b) {
  fields(report,["diagnosis_code","suggestion_code","cited_sources","evaluation_status",
    ...(b?["classifier_version"]:[])],["open_question"]);
  const extra=b?["unknown"]:[];
  check((!b || report.classifier_version==="ko_v1") && report.evaluation_status==="pending" &&
    ["bot_review_included","other","insufficient_evidence",...extra].includes(report.diagnosis_code) &&
    ["filter_humans_before_min","other","request_more_evidence",...extra].includes(report.suggestion_code) &&
    [undefined,"no_human_review","other",...extra].includes(report.open_question) &&
    Array.isArray(report.cited_sources) && (!b || report.cited_sources.length<=16));
  for (const cite of report.cited_sources) {
    fields(cite,["evidence_id"],["lines"]);
    const item=evidence.get(cite.evidence_id);
    check(item && (!Object.hasOwn(cite,"lines") || item.lines && range(cite.lines,...item.lines)));
  }
}

// Strict framing and graph checks apply to every persisted B field. A's
// original evaluator is outside the analysis trace and kept independently.
export function replay(record,b) {
  envelope(record,b);
  const {snapshot,state:s,mode}=record;
  const scope=b?"agent-lab.autonomous":"agent-lab.design";
  const rows=xs=>collapse(b ? xs : xs.filter(x=>x.scope_name===scope));
  const spans=rows(snapshot.spans), logs=rows(snapshot.logs);
  const root=one(spans.filter(x=>x.parent_span_id===null));
  const done=s.phase==="completed", attr=root.attributes;
  const agent=b?"autonomous-failure-analyst":"test-failure-analyst";
  fields(attr,[...SOURCE,OP,"gen_ai.agent.name","lab.mode","lab.synthetic","lab.pace",
    "lab.evaluation.enabled","lab.phase","lab.stop_reason","lab.model_attempts","lab.tool_attempts",
    "lab.external_requests","lab.retry_count","lab.active_ms"],done?[]:["error.type"]);
  check(hex(attr["lab.run_id"],32) && attr["lab.source.fixture"]==="review-wait-v1" &&
    attr["lab.source.revision"]===VERSION && attr["lab.mode"]===mode && attr["lab.synthetic"]===true &&
    attr["lab.pace"]==="continuous" && attr["lab.evaluation.enabled"]===true &&
    attr["gen_ai.agent.name"]===agent && root.name==="invoke_agent "+agent && op(root)==="invoke_agent" &&
    attr["lab.phase"]===s.phase && attr["lab.stop_reason"]===s.stop_reason &&
    attr["lab.external_requests"]===s.external_requests && attr["lab.retry_count"]===s.retry_count &&
    attr["lab.model_attempts"]===s.llm_call_count && attr["lab.tool_attempts"]===s.tool_call_count &&
    int(attr["lab.active_ms"]) && (done ? root.status_code===0 :
      root.status_code===2 && attr["error.type"]===s.stop_reason));
  const spanIds=new Set(), bySpan=new Map(), evidence=new Map();
  for (const span of spans) {
    header(span,false,b);
    check(span.scope_name===scope && span.trace_id===root.trace_id && !spanIds.has(span.span_id));
    spanIds.add(span.span_id);
    if (span===root) continue;
    check(span.parent_span_id===root.span_id && int(round(span),s.round) && round(span)>0 &&
      [1,2].includes(attempt(span)) && ["chat","execute_tool"].includes(op(span)));
    const a=span.attributes;
    check(span.status_code===0 ? !Object.hasOwn(a,"error.type") :
      ["503","timeout","execution_error","invalid_argument","permission_denied","startup_transient"].includes(a["error.type"]));
    if (op(span)==="chat") inspectModel(span,mode);
    else {
      fields(a,[OP,ROUND,ATTEMPT,TOOL,STATUS,"gen_ai.agent.name","gen_ai.tool.type"],
        ["gen_ai.tool.call.id","lab.test.status","error.type",...(b?[]:[EID])]);
      check((b?automatic:Object.keys(guided)).includes(a[TOOL]) &&
        span.name==="execute_tool "+a[TOOL] && a["gen_ai.agent.name"]===agent &&
        a["gen_ai.tool.type"]==="function" && span.events.length===0 &&
        a[STATUS]===(span.status_code===0?"success":"failed"));
      if ("gen_ai.tool.call.id" in a) check(mode==="mock" && match(a["gen_ai.tool.call.id"],/^call_[0-9]{3}$/));
      check(a["lab.test.status"]===((a[TOOL]==="run_tests" || a[TOOL]==="run_test") &&
        span.status_code===0 ? "failed" : undefined));
    }
  }
  for (const log of logs) {
    header(log,true,b);
    check(log.scope_name===scope && log.trace_id===root.trace_id && !bySpan.has(log.span_id) &&
      SOURCE.every(key=>log.attributes[key]===attr[key]));
    bySpan.set(log.span_id,log);
  }
  const models=spans.filter(x=>op(x)==="chat"), tools=spans.filter(x=>op(x)==="execute_tool");
  check(models.length===s.llm_call_count && tools.length===s.tool_call_count &&
    models.concat(tools).filter(x=>attempt(x)===2).length===s.retry_count);
  const groups=(xs,n,error)=>{
    const group=xs.filter(x=>round(x)===n).sort((x,y)=>attempt(x)-attempt(y));
    check(group.every((x,i)=>attempt(x)===i+1 && (!i || group[0].attributes["error.type"]===error)));
    return group;
  };
  check(root.events.length<=s.round);
  let report=null;
  for (let n=1;n<=s.round;n++) {
    const chats=groups(models,n,"503"), calls=groups(tools,n,"startup_transient");
    const final=n===s.round, model=chats.at(-1), event=root.events[n-1];
    check(model || !done && final && !event && !calls.length);
    for (const m of chats) check(equal(m.events[0].attributes["lab.evidence.ids"],[...evidence.keys()]));
    if (!event) {
      check(!done && final && !calls.length);
      continue;
    }
    fields(event.attributes,[ROUND,ATTEMPT,"lab.action"]);
    const finish=event.attributes["lab.action"]==="finish";
    check(event.name==="decision" && model.status_code===0 && round(event)===n &&
      attempt(event)===attempt(model) && nano(event.time_ns) &&
      (finish ? final && !calls.length : event.attributes["lab.action"]==="tool") &&
      equal(model.attributes["gen_ai.response.finish_reasons"],[finish?"stop":"tool_calls"]));
    if (finish) {
      if (!done) continue;
      const log=bySpan.get(root.span_id);
      check(log?.event_name==="lab.report" && round(log)===n);
      fields(log.attributes,[...SOURCE,ROUND]);
      check(equal(log.body,{...s.report,model_span_id:model.span_id}) && !("model_span_id" in s.report));
      inspectReport(s.report,evidence,b);
      report=log.body;
      bySpan.delete(root.span_id);
      continue;
    }
    const span=calls.at(-1);
    if (!span || span.status_code!==0) {
      check(!done && final);
      continue;
    }
    const a=span.attributes, log=bySpan.get(span.span_id);
    check(calls.every(c=>c.attributes[TOOL]===a[TOOL] &&
      c.attributes["gen_ai.tool.call.id"]===a["gen_ai.tool.call.id"]));
    check(log?.event_name===(b?"lab.tool.result":"lab.evidence"));
    const keys=[ROUND,ATTEMPT,TOOL,STATUS,...(b?[]:[EID])];
    fields(log.attributes,[...SOURCE,...keys]);
    check(keys.every(k=>log.attributes[k]===a[k]));
    for (const part of fragments(log.body,a[TOOL],a[EID],b)) {
      check(part.evidence_id==="E"+String(evidence.size+1).padStart(2,"0"));
      evidence.set(part.evidence_id,{...part,round:n,spanId:span.span_id});
    }
    bySpan.delete(span.span_id);
  }
  check(!bySpan.size && done===!!report && (!done || s.message_count===2*s.round+1));
  return {root,models,tools,report,items:[...evidence.values()]};
}
export function validateB(record) {
  try { replay(record,true); return true; } catch { return false; }
}

const sum = xs => xs.length ? xs.reduce((a,b)=>a+b,0) : null;
function metrics({root,models,tools}) {
  const values=k=>models.map(m=>m.attributes[k]).filter(v=>v!=null);
  const input=sum(values(INPUT)), output=sum(values(OUTPUT)), cached=sum(values(CACHE));
  const cacheInput=sum(models.filter(m=>m.attributes[CACHE]!=null).map(m=>m.attributes[INPUT]));
  const usageKnown=models.filter(m=>m.attributes[INPUT]!=null && m.attributes[OUTPUT]!=null).length;
  const usageComplete=usageKnown>0 && usageKnown===models.length;
  return {rounds:new Set(models.map(round)).size, models:models.length, tools:tools.length,
    retries:root.attributes["lab.retry_count"], external:root.attributes["lab.external_requests"],
    activeMs:root.attributes["lab.active_ms"],input,output,cached,cacheInput,
    cacheRate:cacheInput ? cached/cacheInput : null, usageKnown,usageComplete,
    cacheKnown:values(CACHE).length,total:usageComplete ? input+output : null};
}

const status = ok => ok ? "pass" : "fail";
const verdict = (...checks) => checks.includes("fail") ? "fail" :
  checks.includes("unknown") ? "unknown" : "pass";
const claim = (value,target) => value==="unknown" ? "unknown" : status(value===target);
const expected = {
  reproduction:[test,"test",24,24], test:[test,"lines",15,24],
  specification:[rule,"lines",3,3], implementation:[code,"lines",9,12]
};

// A's rule is a pinned, unnumbered spec. All other line ranges must be
// genuinely present. A test run at line 24 cannot complete a source excerpt.
function stepData(key, graph) {
  const [source,kind,lo,hi]=expected[key], cited=new Set(), found=new Set();
  const ids=[], spans=new Set();
  let first=null;
  function add(set,range) {
    if (!range) return;
    for (let i=Math.max(lo,range[0]);i<=Math.min(hi,range[1]);i++) set.add(i);
  }
  const target=hi-lo+1;
  for (const p of graph?.items??[]) {
    if (p.source_id!==source || p.kind!==kind) continue;
    const unnumbered=source===rule && !p.lines;
    if (p.lines && (p.lines[1]<lo || p.lines[0]>hi)) continue;
    ids.push(p.evidence_id);
    spans.add(p.spanId);
    add(found,unnumbered?[3,3]:p.lines);
    if (first===null && found.size===target) first=p.round;
    for (const ref of graph.report?.cited_sources??[]) {
      if (ref.evidence_id===p.evidence_id) add(cited,unnumbered?[3,3]:ref.lines);
    }
  }
  const next=first===null ? null : graph.models.find(m=>round(m)===first+1);
  // replay checked the exact cumulative input on every model attempt.
  return {round:first, nextRound:next?round(next):null, firstInput:next?round(next):null,
    inFinal:graph?.report ? found.size===target : null,
    cited:graph?.report ? cited.size===target : null,
    partialCitation:cited.size>0 && cited.size<target,
    ids,toolSpanIds:[...spans],partial:found.size>0 && found.size<target};
}

function grade(graph,steps) {
  const r=graph?.report;
  if (!r) return {core:"unknown",full:"unknown",claims:"unknown",
    checks:Object.fromEntries(KEYS.map(k=>[k,"unknown"]))};
  const cause=claim(r.diagnosis_code,"bot_review_included");
  const suggestion=claim(r.suggestion_code,"filter_humans_before_min");
  const checks={
    reproduction:status(steps.reproduction.inFinal && steps.test.inFinal),
    specification:status(steps.specification.inFinal && steps.specification.cited),
    cause:verdict(cause,status(steps.implementation.inFinal && steps.implementation.cited)),
    suggestion,
    question:claim(r.open_question,"no_human_review")
  };
  const core=verdict(checks.reproduction,checks.specification,checks.cause,suggestion);
  return {core,full:verdict(core,checks.question),claims:verdict(cause,suggestion),checks};
}

const now = () => String(Date.now())+"000000";
const uid = () => crypto.randomUUID().replaceAll("-","");
function evaluation(graph,score,start,saved) {
  const attrs=graph.root.attributes;
  const body={...score,classifier_version:graph.report.classifier_version??"enum_v1",
    reasons:{
      reproduction:"test_and_input",specification:"rule_citation",cause:"code_citation_and_claim",
      suggestion:"filter_before_min",question:"missing_human_policy"
    }};
  const logAttrs={...Object.fromEntries(SOURCE.map(k=>[k,attrs[k]])),
    "lab.eval.model_span_id":graph.report.model_span_id,
    "gen_ai.evaluation.name":"comparison_v1","gen_ai.evaluation.score.label":score.core};
  if (score.core!=="unknown") logAttrs["gen_ai.evaluation.score.value"]=Number(score.core==="pass");
  // A repeated read must not create a second independent evaluation. Validate
  // the persisted trace against the reconstructed decision before displaying.
  const span=saved && one(collapse(saved.spans)), log=saved && one(collapse(saved.logs));
  const row={trace_id:span?.trace_id??uid(),span_id:span?.span_id??uid().slice(0,16),
    scope_name:"agent-lab.comparison",scope_version:"1.2.0",
    resource:{"service.name":"agent-lab","lab.schema.version":"1.2.0"}};
  const end=now();
  const result={spans:[{...row,parent_span_id:null,name:"lab.evaluate",kind:"INTERNAL",
    start_ns:span?.start_ns??start,end_ns:span?.end_ns??end,status_code:0,attributes:{},events:[]}],
    logs:[{...row,event_name:"gen_ai.evaluation.result",time_ns:log?.time_ns??end,
      observed_ns:log?.observed_ns??end,severity_number:9,severity_text:"INFO",attributes:logAttrs,body}]};
  if (saved) {
    check(hex(row.trace_id,32) && hex(row.span_id,16) && row.trace_id!==graph.root.trace_id &&
      [span.start_ns,span.end_ns,log.time_ns,log.observed_ns].every(nano) &&
      equal(result,{spans:[span],logs:[log]}));
  }
  return result;
}

export function analyze(record,variant,saved=null) {
  if (!record) return null;
  const start=now(), base={variant,mode:record.mode,runId:null,traceId:null,model:null,
    metrics:{rounds:null,models:null,tools:null,retries:null,external:null,activeMs:null,
      input:null,output:null,cached:null,cacheRate:null,cacheInput:null,cacheKnown:0,
      usageKnown:0,usageComplete:false,total:null}};
  const milestones=g=>Object.fromEntries(Object.keys(expected).map(k=>[k,stepData(k,g)]));
  try {
    check(variant==="A" || variant==="B");
    const g=replay(record,variant==="B");
    const models=new Set(g.models.filter(m=>m.status_code===0).map(m=>m.attributes["gen_ai.response.model"]));
    Object.assign(base,{metrics:metrics(g),runId:g.root.attributes["lab.run_id"],traceId:g.root.trace_id,
      model:record.mode==="mock" ? "mock" : models.size===1?[...models][0]??null:null});
    const steps=milestones(g), score=grade(g,steps);
    return {...base,phase:record.state.phase,steps,...score,
      evaluation:g.report ? evaluation(g,score,start,saved) : null};
  } catch {
    return {...base,phase:"pending",steps:milestones(null),...grade(null),evaluation:null};
  }
}

export function compare(pair) {
  const a=analyze(pair.a?.record,"A",pair.a?.evaluation);
  const b=analyze(pair.b?.record,"B",pair.b?.evaluation);
  function exclusion() {
    for (const slot of [pair.a,pair.b]) {
      if (slot?.run?.status==="failed") return "failed";
      if (slot?.run?.status!=="completed") return "incomplete";
      if (!slot.record) return "telemetry";
      if (slot.record.request_id!==slot.run.id || slot.record.mode!==pair.mode ||
        slot.run.mode!==pair.mode) return "invalid";
    }
    if (a.phase==="pending" || b.phase==="pending") return "telemetry";
    if (a.phase==="failed" || b.phase==="failed") return "failed";
    if (a.runId===b.runId || a.traceId===b.traceId || pair.a.run.id===pair.b.run.id) return "invalid";
    if (pair.sameRevision!==true || !pair.a.sha || pair.a.sha!==pair.b.sha) return "revision";
    if (!a.model || !b.model || a.model!==b.model) return "model";
    if ([a.core,b.core].includes("unknown")) return "ungraded";
    return null;
  }
  const reason=exclusion(), eligible=reason===null;
  const both=eligible && a.core==="pass" && b.core==="pass";
  return {a,b,reason,eligible,deltaMs:both?b.metrics.activeMs-a.metrics.activeMs:null,
    deltaTokens:both && a.metrics.usageComplete && b.metrics.usageComplete ?
      b.metrics.total-a.metrics.total:null};
}

function summary(rows,side) {
  const slots=rows.map(({pair,result})=>({
    state:pair[side]?.run?.status??"waiting",
    confirmedStart:pair[side]?.confirmedStart===true,
    analysis:result.reason==="invalid" ? null : result[side],
    result
  }));
  const count=predicate=>slots.filter(predicate).length;
  const confirmed=slots.filter(s=>s.analysis?.phase==="completed" && s.state==="completed")
    .map(s=>s.analysis);
  const complete=predicate=>confirmed.filter(predicate).length;
  const measures=slots.flatMap(s=>s.analysis?[s.analysis.metrics]:[]);
  const metric=key=>sum(measures.map(m=>m[key]).filter(v=>v!=null));
  const input=metric("input"), output=metric("output"), cached=metric("cached"), cacheInput=metric("cacheInput");
  const valid=complete(x=>x.core!=="unknown"), success=complete(x=>x.core==="pass");
  const usageComplete=measures.length>0 &&
    slots.every(s=>s.state==="waiting" || s.analysis?.metrics.usageComplete);
  return {
    assigned:slots.length, started:count(s=>s.confirmedStart || !!s.analysis || ["completed","running"].includes(s.state)),
    completed:count(s=>s.state==="completed"), failed:count(s=>s.state==="failed"),
    waiting:count(s=>s.state==="waiting"), unconfirmed:count(s=>s.state==="unknown"),
    reports:count(s=>s.state==="completed"),valid,success,
    fullValid:complete(x=>x.full!=="unknown"),fullSuccess:complete(x=>x.full==="pass"),
    specKnown:confirmed.length,specRead:complete(x=>x.steps.specification.inFinal),
    specCited:complete(x=>x.steps.specification.cited),
    semanticUnknown:complete(x=>x.claims==="unknown" || x.checks.question==="unknown"),
    unknown:count(s=>s.state==="completed")-valid,
    usageKnown:metric("usageKnown")??0,models:metric("models")??0,input,output,cached,
    cacheRate:cacheInput?cached/cacheInput:null,cacheKnown:metric("cacheKnown")??0,
    perSuccess:usageComplete && success ? (input+output)/success : null,
    partialTokens:sum([input,output].filter(v=>v!=null)),usageComplete,
    usageExcluded:count(s=>s.result.eligible && s.result.a.core==="pass" &&
      s.result.b.core==="pass" && s.analysis.mode==="live" && !s.analysis.metrics.usageComplete)
  };
}
function median(xs) {
  const sorted=[...xs].sort((a,b)=>a-b), mid=Math.floor(xs.length/2);
  return !xs.length ? null : xs.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2;
}

// Only comparable pairs contribute to the outcome matrix and deltas. Slot
// counts retain unconfirmed and incomplete assignments, including their costs.
export function aggregate(pairs) {
  const assigned=pairs.length, seen=new Set(), reasons={};
  const rows=pairs.map(pair=>{
    check(pair.mode===pairs[0].mode && pair.experiment===pairs[0].experiment &&
      pair.id && !seen.has(pair.id));
    seen.add(pair.id);
    return {pair,result:compare(pair)};
  });
  const eligible=rows.map(r=>r.result).filter(r=>{
    if (!r.eligible) reasons[r.reason]=(reasons[r.reason]??0)+1;
    return r.eligible;
  });
  const outcomes=(a,b)=>eligible.filter(x=>x.a.core===a && x.b.core===b).length;
  const samples=key=>eligible.map(r=>r[key]).filter(n=>n!==null);
  const ms=samples("deltaMs"), tokens=samples("deltaTokens");
  return {assigned,excluded:assigned-eligible.length,reasons,
    both:outcomes("pass","pass"),aOnly:outcomes("pass","fail"),
    bOnly:outcomes("fail","pass"),neither:outcomes("fail","fail"),
    medianMs:median(ms),medianTokens:median(tokens),msPairs:ms.length,tokenPairs:tokens.length,
    a:summary(rows,"a"),b:summary(rows,"b")};
}
