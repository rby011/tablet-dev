import test from "node:test";
import assert from "node:assert/strict";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};
import {drawMap,stages} from "./public/codespace-map.mjs";

function trace(record){
  const {spans,logs}=record.snapshot;
  const root=spans.find(s=>s.name.startsWith("invoke_agent "));
  const models=spans.filter(s=>s.name.startsWith("chat "));
  const steps=[];
  for(const span of models){
    const round=span.attributes["lab.round"];
    const common={round,attempt:1,messages:span.attributes["lab.message_count"],
      evidence:span.events[0].attributes["lab.evidence.ids"],status:"verified",trace_id:span.trace_id};
    steps.push({...common,kind:"model",name:span.name,span_id:span.span_id,span,logs:[]});
    const event=root.events.find(e=>e.attributes["lab.round"]===round);
    steps.push({...common,kind:"decision",name:event.attributes["lab.action"],span_id:root.span_id,event,logs:[]});
    const tool=spans.find(s=>s.name.startsWith("execute_tool ")&&s.attributes["lab.round"]===round);
    const target=tool??root;
    steps.push({...common,kind:tool?"tool":"root",name:tool?.attributes["gen_ai.tool.name"]??root.name,
      span_id:target.span_id,span:target,logs:logs.filter(l=>l.trace_id===span.trace_id&&l.span_id===target.span_id)});
  }
  const evaluation=spans.find(s=>s.name==="lab.evaluate");
  if(evaluation)steps.push({...steps.at(-1),kind:"evaluation",trace_id:evaluation.trace_id,
    span_id:evaluation.span_id,span:evaluation,logs:logs.filter(l=>l.trace_id===evaluation.trace_id)});
  return {run_id:root.attributes["lab.run_id"],root_id:root.span_id,
    revision:20,agent:record===guided?"A":"B",phase:"completed",storage:"verified",steps};
}

test("guided and autonomous actions, memory, signal type and DB route share one selection",()=>{
  for(const record of [guided,autonomous]){
    const state=trace(record);
    for(const [i,row] of state.steps.entries()){
      for(const [part,s] of stages(row).entries()){
        const html=drawMap(state,i,part);
        assert.match(html,new RegExp('data-pick="'+i+'" data-part="'+part+'"[^>]+aria-pressed="true"'));
        assert.ok(html.includes(row.span_id));
        assert.ok(html.includes(s.type==="Log"?"otel_logs":s.type==="Event"?"otel_traces.events[]":"otel_traces"));
        assert.doesNotMatch(html,/undefined/);
        if(row.kind==="evaluation")assert.doesNotMatch(html,/invoke_agent/);
      }
    }
  }
});

test("in-progress decisions cannot claim storage and all dynamic names are text",()=>{
  const state=trace(guided);
  state.steps.length=3;
  state.steps[1].status="pending";
  Object.assign(state.steps[2],{span:null,logs:[],status:"running",name:"<img src=x>"});
  assert.match(drawMap(state,1,0),/루트 종료 대기/);
  const html=drawMap(state,2,0);
  assert.doesNotMatch(html,/<img|class="verified"/);
  assert.match(html,/&lt;img src=x&gt;/);
});

test("tablet starts once, follows steps, freezes the cursor, inspects MongoDB and replays locally",async t=>{
  const events=new Map(), timers=new Map(), posts=[], urls=[];
  const makeEl=()=>({dataset:{},setAttribute(){},addEventListener(k,fn){this[k]=fn},
    replaceChildren(...children){this.children=children}});
  const el=id=>{if(!events.has(id))events.set(id,makeEl());return events.get(id)};
  const start=Object.assign(el("A"),{dataset:{agent:"A"}});
  const dom={...makeEl(),getElementById:el,querySelectorAll:()=>[start],createElement:makeEl};
  const original={document:globalThis.document,Option:globalThis.Option};
  globalThis.document=dom;
  globalThis.Option=class {};
  t.after(()=>Object.assign(globalThis,original));
  t.mock.method(globalThis,"setTimeout",fn=>{timers.set("poll",fn);return fn});
  t.mock.method(globalThis,"setInterval",fn=>{timers.set("replay",fn);return fn});
  t.mock.method(globalThis,"clearInterval",()=>timers.delete("replay"));
  const completed=trace(guided);
  let state={revision:0,run_id:null,phase:"idle",storage:"idle",steps:[]};
  t.mock.method(globalThis,"fetch",async(path,options)=>{
    urls.push(path);
    if(options.method==="POST"){
      posts.push(options);
      state={...completed,revision:1,phase:"running",storage:"pending",steps:completed.steps.slice(0,1)};
    }
    const result=path==="/api/history"?[]:path.startsWith("/api/document?")?{span:{name:"from-db"}}:state;
    return {ok:true,json:async()=>result};
  });
  await import("./public/codespace.mjs?test");
  await new Promise(r=>setImmediate(r));
  assert.equal(start.disabled,false);
  await start.click();
  assert.equal(start.disabled,true);
  assert.equal(posts[0].headers["X-Lab-Request"],"run");
  const click=id=>dom.click({target:{closest:()=>({id,dataset:{}})}});
  click("play");
  state=completed;
  await timers.get("poll")();
  assert.match(el("map").innerHTML,/1차 동작/);
  click("latest");
  assert.match(el("map").innerHTML,/평가 Trace/);
  click("play");
  timers.get("replay")();
  el("detail").open=true;
  el("detail").toggle();
  await new Promise(r=>setImmediate(r));
  assert.equal(timers.has("replay"),false);
  assert.ok(urls.at(-1).endsWith("span_id="+state.root_id));
  assert.ok(urls.at(-1).includes("run_id="+state.run_id));
  assert.match(el("mongo").textContent,/from-db/);
  el("history").value=completed.run_id;
  await el("history").change();
  assert.equal(start.disabled,true);
  await start.click();
  assert.equal(posts.length,1);
});

test("Live requires a configured key, a fresh nonce and separate approval for each run",async t=>{
  const els=new Map(), requests=[], questions=[];
  const make=()=>({dataset:{},setAttribute(){},addEventListener(k,fn){this[k]=fn},replaceChildren(){}});
  const el=id=>{if(!els.has(id))els.set(id,make());return els.get(id)};
  const button=Object.assign(el("B"),{dataset:{agent:"B"}});
  let poll, granted=false, available=false;
  const original={document:globalThis.document,Option:globalThis.Option,window:globalThis.window};
  globalThis.document={...make(),getElementById:el,querySelectorAll:()=>[button],createElement:make};
  globalThis.Option=class {};
  globalThis.window={confirm(q){questions.push(q);return granted}};
  t.after(()=>Object.assign(globalThis,original));
  t.mock.method(globalThis,"setTimeout",fn=>{poll=fn;return fn});
  t.mock.method(globalThis,"fetch",async(path,options)=>{
    if(options.method==="POST"){
      requests.push(JSON.parse(options.body));
      return {ok:false,status:429};
    }
    return {ok:true,json:async()=>path==="/api/history"?[]:{revision:0,phase:"idle",steps:[],
      mode:"mock",fixture:true,live_available:available,nonce:available?"current":null}};
  });
  await import("./public/codespace.mjs?paid");
  await new Promise(r=>setImmediate(r));
  assert.equal(el("live").disabled,true);
  assert.match(el("mode-note").textContent,/OPENAI_API_KEY/);
  el("mode").value="live";
  await button.click();
  assert.equal(questions.length,0);
  available=true;
  await poll();
  assert.equal(el("live").disabled,false);
  el("mode").value="live";
  await button.click();
  assert.equal(requests.length,0);
  assert.match(questions[0],/B 자율형.*\n.*review-wait-v1.*OpenAI.*gpt-5.4-mini.*10회.*비용.*\n.*pytest/);
  granted=true;
  await button.click();
  assert.equal(questions.length,2);
  assert.deepEqual(requests,[{agent:"B",mode:"live",consent:true,nonce:"current"}]);
  assert.equal(el("mode").value,"mock");
  await poll();
  assert.equal(requests.length,1);
  assert.match(el("notice").textContent,/하루 5회/);
});

test("provider token counts remain visible even if they arrive after other model fields",()=>{
  const state=trace(guided);
  const row=structuredClone(state.steps[0]);
  state.steps[0]=row;
  assert.doesNotMatch(drawMap(state,0,0),/gen_ai.usage/);
  Object.assign(row.span.attributes,{"gen_ai.usage.input_tokens":420,"gen_ai.usage.output_tokens":66,
    "gen_ai.usage.cache_read.input_tokens":0});
  const html=drawMap(state,0,0);
  assert.match(html,/input_tokens<\/code><b>420/);
  assert.match(html,/output_tokens<\/code><b>66/);
  assert.match(html,/cache_read.input_tokens<\/code><b>0/);
});
