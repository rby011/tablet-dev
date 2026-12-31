import assert from "node:assert/strict";
import { test } from "node:test";
import guided from "./samples/guided.json" with {type:"json"};
import autonomous from "./samples/autonomous.json" with {type:"json"};

test("Live requires a fresh opt-in for the second run, including after a poll", async t=>{
  const nodes=new Map(), posts=[], timers=new Map();
  const node=()=>({disabled:false,checked:false,open:false,children:[],
    replaceChildren(...items){this.children=items},append(item){this.children.push(item)},
    setAttribute(k,v){this[k]=v},showModal(){this.open=true},close(){this.open=false}});
  const el=k=>{if(!nodes.has(k))nodes.set(k,node());return nodes.get(k)};
  let pair;
  const original={document:globalThis.document,Option:globalThis.Option};
  globalThis.document={getElementById:el,createElement:node};
  globalThis.Option=class {};
  t.after(()=>Object.assign(globalThis,original));
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{timers.set(fn,ms);return fn});
  t.mock.method(globalThis,"clearTimeout",id=>timers.delete(id));
  t.mock.method(globalThis,"fetch",async(path,request)=>{
    let payload;
    if(request.body) {
      const data=JSON.parse(request.body);
      posts.push({path,data});
      assert.equal(data.consent,true);
      assert.equal(request.headers["X-CSRF-Token"],"test");
      const run=status=>({run:{id:crypto.randomUUID(),status,mode:"live",started:Date.now()}});
      if(posts.length===1)pair={id:data.id,mode:"live",started:Date.now(),order:"BA",
        a:run("waiting"),b:run("queued")};
      else pair.a=run("queued");
      payload={pair};
    } else if(path==="/api/session") payload={remaining:5-posts.length,limit:5,csrf:"test",connected:true};
    else if(path==="/compare-example.json") payload=[guided,autonomous];
    else if(path==="/api/pairs?detail=1") payload={pairs:pair?[pair]:[]};
    else {pair.b.run.status="completed";payload={pair}}
    return {ok:true,json:async()=>structuredClone(payload)};
  });
  await import("./public/pair-ui.mjs");
  await new Promise(resolve=>setImmediate(resolve));
  const start=()=>el("startForm").onsubmit({preventDefault(){}});
  const consent=()=>{el("consent").checked=true;el("consent").onchange()};
  el("new").onclick();
  el("live").onclick();
  await start();
  assert.equal(posts.length,0);
  consent();
  await start();
  assert.equal(posts.length,1);
  assert.equal(posts[0].path,"/api/pairs");
  assert.equal(el("consent").checked,false);
  const [poll]=timers.keys();
  await poll();
  assert.equal(posts.length,1);
  const second=el("progress").children[0].children[0];
  assert.match(second.textContent,/A 안내형/);
  second.onclick();
  assert.equal(el("start").disabled,true);
  await start();
  assert.equal(posts.length,1);
  const expected=pair.a.run.id;
  consent();
  await Promise.all([start(),start()]);
  assert.equal(posts.length,2);
  assert.equal(posts[1].path,"/api/pairs/"+pair.id+"/next");
  assert.deepEqual(posts[1].data,{id:expected,mode:"live",consent:true});
});
