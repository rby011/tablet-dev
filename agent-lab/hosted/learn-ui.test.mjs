import assert from "node:assert/strict";
import test from "node:test";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};
import live from "./samples/sample7.json" with {type:"json"};

async function openExplorer(t,search,pairs) {
  const calls=[], timers=new Set(), els=new Map();
  const rounds={clientWidth:840,children:Array.from({length:10},(_,i)=>({offsetLeft:i*150,offsetWidth:150}))};
  const element=()=>({
    addEventListener(name,fn){this[name]=fn},
    replaceChildren(...options){this.options=options},
    scrollIntoView(){},
    querySelectorAll(selector){
      return selector==="details[id][open]"&&els.get("messages")?.open?[els.get("messages")]:[];
    },
    querySelector(selector){
      if(selector===".rounds")return rounds;
      if(selector==="[data-play]")return this.playButton;
      return null;
    }
  });
  const el=id=>{if(!els.has(id))els.set(id,element());return els.get(id)};
  const original={document:globalThis.document,Option:globalThis.Option,location:globalThis.location};
  globalThis.document={...element(),getElementById:el};
  globalThis.location={search};
  globalThis.Option=class {constructor(label,value,def,selected){Object.assign(this,{label,value,selected})}};
  t.after(()=>Object.assign(globalThis,original));
  t.mock.method(globalThis,"setInterval",fn=>{timers.add(fn);return fn});
  t.mock.method(globalThis,"clearInterval",fn=>timers.delete(fn));
  t.mock.method(globalThis,"fetch",async(path,options)=>{
    calls.push([path,options.method??"GET",options.body]);
    const sample=path==="/compare-example.json";
    return {ok:sample||!!pairs,json:async()=>sample?[guided,autonomous]:{pairs}};
  });
  await import("./public/learn.mjs?test="+encodeURIComponent(t.name));
  await new Promise(resolve=>setImmediate(resolve));
  const click=(dataset,cls="")=>{
    const button={dataset,classList:{contains:c=>c===cls},closest:()=>null};
    document.click({target:{closest:selector=>selector==="button"?button:null}});
  };
  return {el,click,html:()=>el("screen").innerHTML,calls,timers};
}

test("saved Live replay, auto play, trace drilldown and sample switching issue only the original reads",async t=>{
  const {el,click,html,calls,timers}=await openExplorer(t,"",[
    {mode:"mock",started:2,a:{record:guided},b:{record:autonomous}},
    {mode:"live",started:1,a:{record:live}}
  ]);
  assert.ok(el("records").options[1].selected);
  assert.match(el("variants").innerHTML,/disabled/);
  assert.match(html(),/data-round="2" aria-pressed="true"/);
  click({move:"first"});
  assert.match(html(),/data-round="0" aria-pressed="true"/);
  click({play:"toggle"});
  assert.equal(timers.size,1);
  [...timers][0]();
  assert.match(html(),/data-step="1" aria-pressed="true"/);
  assert.match(html(),/data-tree="1" aria-pressed="true"/);
  click({tree:"0"});
  assert.equal(timers.size,0);
  assert.match(html(),/snapshot.spans\[\]/);
  click({tree:"-1"});
  assert.match(html(),/data-tree="-1" aria-pressed="true"/);
  click({move:"next"});
  assert.match(html(),/data-step="0" aria-pressed="true"/);
  el("records").change({target:{value:"0"}});
  click({variant:"B"});
  assert.match(html(),/data-round="3" aria-pressed="true"/);
  click({round:"4"},"next-call");
  assert.match(html(),/data-step="0" aria-pressed="true"/);
  assert.match(html(),/lab.evidence.ids[\s\S]*E03/);
  click({origin:"3"});
  assert.match(html(),/data-round="3" aria-pressed="true"/);
  assert.match(html(),/lab.tool.result/);
  click({step:"3"});
  assert.match(html(),/data-tree="3" aria-pressed="true"/);
  click({tree:"4"});
  assert.match(html(),/data-step="4" aria-pressed="true"/);
  click({move:"next"});
  assert.match(html(),/data-round="4" aria-pressed="true"/);
  assert.match(html(),/data-tree="0" aria-pressed="true"/);
  click({move:"back"});
  assert.match(html(),/data-tree="4" aria-pressed="true"/);
  click({lane:"local"});
  assert.match(html(),/otel_traces/);
  assert.deepEqual(calls,[["/api/pairs?detail=1","GET",undefined],["/compare-example.json","GET",undefined]]);
});

test("offline deep link defaults to the requested agent and round without a session",async t=>{
  const {el,html}=await openExplorer(t,"?view=data&agent=B&round=1",null);
  assert.match(el("notice").textContent,/예시/);
  assert.match(html(),/execute_tool list_files/);
  assert.match(html(),/lab.tool.result/);
  assert.doesNotMatch(html(),/execute_tool run_test</);
  assert.equal(el("raw").open,true);
});
test("reading the message details pauses replay and resuming preserves the open disclosure",async t=>{
  const {el,click,timers}=await openExplorer(t,"",[]);
  click({play:"toggle"});
  const screen=el("screen");
  const memory=el("messages");
  Object.assign(memory,{open:false,id:"messages"});
  screen.playButton={};
  document.click({target:{closest:selector=>selector==="summary"?{}:null}});
  assert.equal(timers.size,0);
  assert.match(screen.playButton.innerHTML,/순서 재생/);
  memory.open=true;
  // The new screen loses native disclosure state on every innerHTML swap.
  Object.defineProperty(screen,"innerHTML",{set(){memory.open=false}});
  click({play:"toggle"});
  assert.equal(memory.open,true);
  [...timers][0]();
  assert.equal(memory.open,true);
});

function withToolRetry(record){
  const copy=structuredClone(record);
  const root=copy.snapshot.spans.find(s=>s.name.startsWith("invoke_agent "));
  const tool=copy.snapshot.spans.find(s=>s.name==="execute_tool read_spec");
  const log=copy.snapshot.logs.find(l=>l.span_id===tool.span_id);
  const failed=structuredClone(tool);
  failed.span_id="f".repeat(16);
  failed.status_code=2;
  delete failed.attributes["lab.evidence.id"];
  Object.assign(failed.attributes,{"error.type":"startup_transient","lab.execution_status":"failed"});
  tool.attributes["lab.attempt"]=log.attributes["lab.attempt"]=2;
  root.attributes["lab.tool_attempts"]=++copy.state.tool_call_count;
  root.attributes["lab.retry_count"]=++copy.state.retry_count;
  // Same duration, reversed storage order. Use the validated tool attempt number.
  copy.snapshot.spans.push(failed);
  return {mode:copy.mode,started:1,a:{record:copy}};
}

const control=(html,key,index)=>html.match(new RegExp('<button [^>]*data-'+key+'="'+index+'"[^>]*>[\\s\\S]*?</button>'))?.[0]??"";

test("a retried tool names each attempt and outcome on the map and in the tree",async t=>{
  const {html}=await openExplorer(t,"",[withToolRetry(guided)]);
  for(const key of ["step","tree"]){
    assert.match(control(html(),key,3),/시도 1 · 실패/);
    assert.match(control(html(),key,4),/시도 2 · 성공/);
  }
  assert.match(control(html(),"round",2),/도구 재시도/);
});

test("the Trace heading follows the selected tool attempt and its log independently of the model",async t=>{
  const {click,html}=await openExplorer(t,"",[withToolRetry(guided)]);
  const heading=()=>html().split("<h2>Trace 구조</h2>")[1].split("</small>")[0];
  click({step:"4"});
  assert.match(heading(),/도구 시도 2/);
  click({tree:"5"});
  assert.match(heading(),/도구 시도 2/);
  click({tree:"1"});
  assert.match(heading(),/모델 시도 1/);
  click({step:"3"});
  assert.match(heading(),/도구 시도 1/);
});

test("reselecting the active round keeps the failed tool selected through replay",async t=>{
  const {click,html,timers}=await openExplorer(t,"",[withToolRetry(guided)]);
  click({tree:"3"});
  click({round:"2"});
  for(const key of ["step","tree"])assert.match(control(html(),key,3),/aria-pressed="true"/);
  click({play:"toggle"});
  [...timers][0]();
  assert.match(control(html(),"tree",4),/aria-pressed="true"/);
  [...timers][0]();
  assert.match(control(html(),"tree",5),/aria-pressed="true"/);
  click({move:"back"});
  assert.equal(timers.size,0);
  assert.match(control(html(),"tree",4),/aria-pressed="true"/);
});
