import {replay} from "./comparison.mjs";

const roundOf = row => row.attributes["lab.round"];
const attemptOf = row => row.attributes["lab.attempt"];
const order = (a,b) => roundOf(a)-roundOf(b) || attemptOf(a)-attemptOf(b);
const inputs = model => model.events[0].attributes["lab.evidence.ids"];

// Keep the original source and fact keys. A's rule has no numbered lines.
export function evidenceItems(result) {
  if (result?.event_name==="lab.evidence") {
    const {source_id:source,lines=null,facts}=result.body;
    const kind=source==="KPI-001" ? "spec" :
      result.attributes["gen_ai.tool.name"]==="run_test" ? "test" : "lines";
    return [{id:result.attributes["lab.evidence.id"],source,lines,facts,kind}];
  }
  if (result?.event_name==="lab.tool.result") {
    return result.body.items.map(({evidence_id:id,source_id:source,lines,facts,kind})=>
      ({id,source,lines,facts,kind}));
  }
  return [];
}

export function timeline(record,variant) {
  const empty={root:null,rounds:[]};
  if (variant!=="A" && variant!=="B") return empty;
  let graph;
  try {
    // Validate and deduplicate before selecting raw rows. Do not create an
    // evaluator trace, combine runs or use the exporter's arrival order.
    graph=replay(record,variant==="B");
  } catch {
    return empty;
  }
  const {root,models,tools}=graph;
  const logs=new Map(record.snapshot.logs
    .filter(log=>log.scope_name===root.scope_name && log.trace_id===root.trace_id)
    .map(log=>[log.span_id,log]));
  const finalLog=logs.get(root.span_id);
  const rounds=models.sort(order).map((model,i)=>{
    const round=roundOf(model), attempt=attemptOf(model);
    const decision=root.events.find(e=>roundOf(e)===round && attemptOf(e)===attempt)??null;
    // A tool has its own attempt counter, independent of the chosen model's.
    const calls=decision?.attributes["lab.action"]==="tool" ?
      tools.filter(t=>roundOf(t)===round).sort(order) : [];
    const tool=calls.at(-1)??null;
    const result=tool ? logs.get(tool.span_id)??null : null;
    const report=finalLog?.body.model_span_id===model.span_id ? finalLog : null;
    const next=models[i+1], messages=model.attributes["lab.message_count"];
    const nextMessages=next?.attributes["lab.message_count"]??record.state.message_count;
    const before=inputs(model), added=evidenceItems(result).map(item=>item.id);
    // On early failure a tool can emit a result before Memory accepts it.
    // Prefer the following request's observed input, then the terminal count.
    const after=next ? inputs(next) : nextMessages===messages+2 ? before.concat(added) : before;
    return {round,attempt,model,ready:model.events[0],decision,tools:calls,tool,result,
      report,before,after,added,messages,nextMessages};
  });
  return {root,rounds};
}
