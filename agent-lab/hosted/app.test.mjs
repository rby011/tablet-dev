import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("receipt updates quota immediately but waits one poll before fetching fresh GitHub metadata", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id,{
      setAttribute(){}, removeAttribute(){}, replaceChildren(){}, checked:false
    });
    return elements.get(id);
  };
  const requests = [], timers = new Map();
  let row;
  const fetch = async (path,options) => {
    requests.push(path);
    let body;
    if (path==="/api/session") body={csrf:"test",runs:row?[row]:[],remaining:row?4:5,limit:5,connected:true};
    else if (path==="/api/runs") {
      const {id,mode,consent}=JSON.parse(options.body);
      assert.equal(consent,true);
      row={id,mode,started:Date.now(),status:"queued",ghid:42};
      body={run:row};
    } else body={run:{...row,status:"running"}};
    return {ok:true,json:()=>body};
  };
  runInNewContext(readFileSync(new URL("./public/app.js",import.meta.url),"utf8"), {
    window:{addEventListener(){}},document:{querySelector:get,querySelectorAll:()=>[],addEventListener(){}},
    Option:class {},sessionStorage:{getItem(){return null},setItem(){},removeItem(){}},crypto,AbortSignal,fetch,
    setTimeout(fn,ms){timers.set(fn,ms);return fn},clearTimeout(id){timers.delete(id)}
  });
  await new Promise(resolve=>setImmediate(resolve));
  get("#live").onclick();
  assert.ok(get("#start").disabled);
  get("#consent").checked=true;
  get("#consent").onchange();
  assert.equal(get("#start").disabled,false);
  await get("#start").onclick();
  assert.deepEqual(requests,["/api/session","/api/runs","/api/session"]);
  assert.ok(get("#start").disabled);
  assert.equal(get("#consent").checked,false);
  assert.match(get("#quota").textContent,/4\/5/);
  assert.equal(timers.size,1);
  const [[poll,ms]] = timers;
  assert.equal(ms,5000);
  await poll();
  assert.equal(requests.at(-1),"/api/runs/"+row.id);
  assert.equal(requests.filter(path=>path==="/api/runs").length,1);
  assert.match(get("#activity").innerHTML,/분석 중/);
});
