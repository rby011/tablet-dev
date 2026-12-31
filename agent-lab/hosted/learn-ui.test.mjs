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
