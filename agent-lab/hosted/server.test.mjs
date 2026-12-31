import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { handle } from "./server.mjs";

const origin = "https://tablet.example";
const midnight = Date.parse("2027-01-01T00:00:00+09:00");
const token = "github_pat_" + "test_only_".repeat(6);
const analysis = (mode = "live") => ({ id: crypto.randomUUID(), mode, consent: mode === "live" });

// Execute the production D1 statements and schema, including the conditional INSERT.
async function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  const DB = {
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map(s => s.run());
        db.exec("COMMIT");
        return results;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...args) {
          return {
            async first() { return statement.get(...args) ?? null; },
            async all() { return { results: statement.all(...args) }; },
            run() { return { meta: statement.run(...args) }; },
          };
        },
      };
    },
  };
  const env = { DB, LAB_SEAL_KEY: "ab".repeat(32) };
  const client = {
    verify: t.mock.fn(async () => ({ login: "rby011", expires: null })),
    dispatch: t.mock.fn(async () => 123),
    follow: t.mock.fn(async () => ({ status: "completed", ghid: 123, record: { grade: { label: "correct" } } })),
  };
  let csrf;
  async function call(path, data, { user = "owner", headers = {}, now = midnight - 1, status = 200 } = {}) {
    const request = new Request(origin + "/api/" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        "oai-authenticated-user-id": user, origin, "sec-fetch-site": "same-origin",
        "x-csrf-token": csrf ?? "", "content-type": "application/json", ...headers,
      },
      body: JSON.stringify(data),
    });
    const response = await handle(request, env, client, now);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = await response.json();
    assert.ok(!JSON.stringify(body).includes(token));
    assert.equal(response.status, status, path + " " + (body.error ?? ""));
    return body;
  }
  const session = await call("session");
  csrf = session.csrf;
  const connect = options => call("connect", { token }, options);
  return { db, env, client, call, connect, session };
}

test("session requires authenticated user and sealing key, samples need no token", async t => {
  const { session, call, env, client } = await setup(t);
  assert.equal(session.connected, false);
  assert.equal(session.remaining, 5);
  assert.equal(session.limit, 5);
  assert.equal(session.runs.length, 2);
  for (const run of session.runs) {
    const { record } = await call("runs/" + run.id);
    assert.equal(record.request_id, run.id);
    assert.equal(record.mode, "live");
  }
  await call("session", undefined, { user: "", status: 403 });
  await call("runs/sample8", undefined, { user: "", status: 403 });
  assert.equal((await call("runs", analysis(), { status: 409 })).error, "not_connected");
  assert.equal(client.dispatch.mock.callCount(), 0);
  env.LAB_SEAL_KEY = "bad";
  await call("session", undefined, { status: 403 });
});

test("connect and dispatch reject cross-site or unbound POST requests", async t => {
  const { connect, call, client, session } = await setup(t);
  const other = await call("session", undefined, { user: "other" });
  assert.notEqual(other.csrf, session.csrf);
  for (const headers of [{ origin: "https://other.example" }, { origin: "" },
    { "sec-fetch-site": "cross-site" }, { "x-csrf-token": "" }, { "x-csrf-token": other.csrf }]) {
    await connect({ headers, status: 403 });
    await call("runs", analysis(), { headers, status: 403 });
  }
  await connect({ headers: { "content-type": "text/plain" }, status: 400 });
  await call("connect", { token: "x".repeat(1025) }, { status: 400 });
  await call("connect", { token: "wrong" }, { status: 400 });
  assert.equal(client.verify.mock.callCount(), 0);
  assert.equal(client.dispatch.mock.callCount(), 0);
});

test("only owner PATs are accepted, encrypted at rest and scoped to the user", async t => {
  const { call, db, client, connect } = await setup(t);
  client.verify.mock.mockImplementationOnce(async () => ({ login: "other" }));
  await connect({ status: 403 });
  assert.equal((await call("session")).connected, false);
  const { expires } = await connect();
  assert.equal(expires, midnight - 1 + 30 * 86400000);
  const read = () => db.prepare("SELECT * FROM connections").get();
  const first = read();
  assert.ok(!JSON.stringify(first).includes(token));
  await connect();
  assert.notEqual(read().sealed, first.sealed);
  const input = analysis();
  await call("runs", input, { status: 202 });
  assert.deepEqual(client.dispatch.mock.calls[0].arguments, [token, input.id, input.mode]);
  const other = await call("session", undefined, { user: "other" });
  assert.equal(other.connected, false);
  assert.equal(other.remaining, 5);
  await call("runs/" + input.id, undefined, { user: "other", status: 404 });
  const [iv, ciphertext] = read().sealed.split(".");
  const tampered = (ciphertext[0] === "a" ? "b" : "a") + ciphertext.slice(1);
  db.prepare("UPDATE connections SET sealed=?").run(iv + "." + tampered);
  assert.equal((await call("runs", analysis(), { status: 503 })).error, "unavailable");
  assert.equal(client.dispatch.mock.callCount(), 1);
});

test("shorter GitHub expiration disables future dispatch at the exact cutoff", async t => {
  const { connect, call, client } = await setup(t);
  client.verify.mock.mockImplementation(async () => ({ login: "rby011", expires: midnight }));
  assert.equal((await connect()).expires, midnight);
  assert.equal((await call("session", undefined, { now: midnight })).connected, false);
  const options = { now: midnight, status: 403 };
  assert.equal((await call("runs", analysis(), options)).error, "expired");
  await connect(options);
  assert.equal(client.dispatch.mock.callCount(), 0);
});

test("strict mode, consent, UUID and input whitelist precede paid dispatch", async t => {
  const { call, connect, client } = await setup(t);
  await connect();
  for (const change of [{ mode: "LIVE" }, { mode: "mock" }, { id: "invalid" },
    { consent: false }, { consent: undefined }, { consent: "true" }, { prompt: "custom" }]) {
    await call("runs", { ...analysis(), ...change }, { status: 400 });
  }
  assert.equal(client.dispatch.mock.callCount(), 0);
});

test("concurrent retry reserves once, blocks another ID and caches terminal poll results", async t => {
  const { call, client, connect } = await setup(t);
  await connect();
  const input = analysis();
  const dispatch = Promise.withResolvers();
  const started = Promise.withResolvers();
  client.dispatch.mock.mockImplementation(async () => { started.resolve(); return dispatch.promise; });
  const pending = call("runs", input, { status: 202 });
  await started.promise;
  assert.equal((await call("runs", input)).run.status, "starting");
  assert.equal((await call("runs/" + input.id)).run.status, "starting");
  assert.equal(client.follow.mock.callCount(), 0);
  assert.equal((await call("runs", analysis(), { status: 409 })).error, "busy");
  await call("runs", { ...analysis("mock"), id: input.id }, { status: 400 });
  dispatch.resolve(123);
  assert.equal((await pending).run.status, "queued");
  client.follow.mock.mockImplementationOnce(async () => ({ status: "running", ghid: 123 }));
  const poll = () => call("runs/" + input.id);
  assert.equal((await poll()).run.status, "running");
  const done = await poll();
  assert.equal(done.run.status, "completed");
  assert.equal(done.run.grade, "correct");
  assert.deepEqual(await poll(), done);
  assert.equal(client.follow.mock.callCount(), 2);
  assert.equal(client.dispatch.mock.callCount(), 1);
  assert.equal((await call("session")).remaining, 4);
});

test("a slow poll cannot overwrite an already completed result", async t => {
  const { call, connect, client } = await setup(t);
  await connect();
  const input = analysis();
  await call("runs", input, { status: 202 });
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  client.follow.mock.mockImplementationOnce(async () => {
    started.resolve();
    return delayed.promise;
  });
  const slow = call("runs/" + input.id);
  await started.promise;
  const final = await call("runs/" + input.id);
  assert.equal(final.run.status, "completed");
  delayed.resolve({ status: "running", ghid: 123 });
  assert.deepEqual(await slow, final);
});

test("ambiguous dispatch is reconciled by polling and never resubmitted", async t => {
  const { call, client, connect } = await setup(t);
  await connect();
  for (const outcome of ["timeout", "missing receipt"]) {
    const input = analysis();
    const thrown = outcome === "timeout";
    client.dispatch.mock.mockImplementationOnce(async () => {
      if (thrown) throw new Error(token);
      return null;
    });
    await call("runs", input, { status: thrown ? 503 : 202 });
    const { run } = await call("runs", input);
    assert.equal(run.status, "unknown");
    assert.equal(run.ghid, null);
    assert.equal((await call("runs/" + input.id)).run.ghid, 123);
  }
  assert.equal(client.dispatch.mock.callCount(), 2);
});

test("independent live and mock quotas reset at midnight KST, not UTC", async t => {
  const { call, connect, client } = await setup(t);
  await connect();
  for (const [mode, limit] of [["live", 5], ["mock", 30]]) {
    for (let i = 0; i < limit; ++i) {
      const input = analysis(mode);
      await call("runs", input, { status: 202 });
      await call("runs/" + input.id);
    }
    assert.equal((await call("runs", analysis(mode), { status: 429 })).error, "daily_limit");
  }
  assert.equal(client.dispatch.mock.callCount(), 35);
  assert.equal((await call("session")).remaining, 0);
  assert.equal((await call("session", undefined, { now: midnight })).remaining, 5);
  await call("runs", analysis(), { now: midnight, status: 202 });
  assert.equal((await call("session", undefined, { now: midnight })).remaining, 4);
});

const sha = "1".repeat(40);
function step(pair) {
  return { ...analysis(pair.mode), id:pair[pair.order[1].toLowerCase()].run.id };
}

async function comparison(t) {
  const suite = await setup(t);
  const {client,connect} = suite;
  await connect();
  client.currentMain=t.mock.fn(async()=>sha);
  let ghid=100;
  client.dispatch.mock.mockImplementation(async()=>++ghid);
  client.follow.mock.mockImplementation(async(_key,run)=>{
    const file=run.variant==="B" ? "autonomous" : "guided";
    const data=JSON.parse(readFileSync(new URL("./samples/"+file+".json",import.meta.url)));
    const record=run.mode==="mock" ? {...data,request_id:run.id} : undefined;
    return {status:"completed",ghid:run.ghid,record,sha};
  });
  return suite;
}

test("per-user pairs alternate AB/BA independently by mode and keep single views isolated", async t => {
  const {call,client}=await comparison(t);
  for (const [mode,order] of [["mock","AB"],["mock","BA"],["live","AB"]]) {
    const input=analysis(mode);
    const path="pairs/"+input.id;
    const {pair}=await call("pairs",input,{status:202});
    assert.equal(pair.order,order);
    const first=pair[order[0].toLowerCase()].run;
    assert.equal(first.status,"queued");
    const second=step(pair);
    assert.deepEqual(client.dispatch.mock.calls.at(-1).arguments,[token,first.id,mode,order[0]]);
    assert.notEqual(first.id,second.id);
    assert.equal(pair.sameRevision,null);
    await call("runs/"+first.id,undefined,{status:404});
    await call("runs",second,{status:409});
    await call(path+"/next",second,{status:409});
    const ready=(await call(path)).pair;
    await call("runs",second,{status:409});
    assert.equal(ready[order[1].toLowerCase()].run.status,"waiting");
    assert.equal(ready[order[0].toLowerCase()].sha,sha);
    await call(path+"/next",second,{status:202});
    assert.deepEqual(client.dispatch.mock.calls.at(-1).arguments,[token,second.id,mode,order[1]]);
    const done=(await call(path)).pair;
    assert.equal(done.sameRevision,true);
    for (const slot of [done.a,done.b]) {
      assert.equal(slot.run.status,"completed");
      if(mode==="mock"){
        assert.equal(slot.record.request_id,slot.run.id);
        assert.equal(slot.evaluation.logs.length,1);
        assert.notEqual(slot.evaluation.logs[0].trace_id,slot.record.snapshot.spans[0].trace_id);
      }
    }
    assert.deepEqual((await call(path+"/next",second)).pair,done);
    assert.deepEqual((await call("pairs",input)).pair,done);
    assert.deepEqual((await call(path)).pair,done);
    assert.deepEqual((await call("pairs?detail=1")).pairs[0],done);
    const latest=(await call("pairs")).pairs[0];
    assert.deepEqual(latest.a,done.a.run);
    assert.deepEqual(latest.b,done.b.run);
    assert.equal((await call("session")).runs.length,2);
  }
  assert.equal(client.dispatch.mock.callCount(),6);
  assert.equal(client.follow.mock.callCount(),6);
  assert.equal((await call("session")).remaining,3);
});

test("a paired Live admission needs two slots, continuing still checks day budget and consent", async t => {
  const {call,client}=await comparison(t);
  const single=async()=>{
    const one=analysis();
    await call("runs",one,{status:202});
    await call("runs/"+one.id);
  };
  for(let i=0;i<3;i++)await single();
  const {pair}=await call("pairs",analysis(),{status:202});
  const path="pairs/"+pair.id;
  const second=step(pair);
  await call(path);
  assert.equal((await call("session")).remaining,1);
  assert.equal((await call("pairs",analysis(),{status:429})).error,"daily_limit");
  assert.equal((await call("pairs")).pairs.length,1);
  await single();
  assert.equal((await call(path+"/next",second,{status:429})).error,"daily_limit");
  assert.equal(client.dispatch.mock.callCount(),5);
  await call(path+"/next",second,{now:midnight,status:202});
  assert.equal((await call("session",undefined,{now:midnight})).remaining,4);
});

test("no new paid run from a wrong owner, stale commit or invalid slot consent", async t=>{
  const {call,client}=await comparison(t);
  const {pair}=await call("pairs",analysis(),{status:202});
  const path="pairs/"+pair.id;
  await call(path);
  const second=step(pair);
  const foreign=await call("session",undefined,{user:"other"});
  const other={user:"other",headers:{"x-csrf-token":foreign.csrf}};
  assert.deepEqual((await call("pairs?detail=1",undefined,other)).pairs,[]);
  await call(path,undefined,{...other,status:404});
  await call(path+"/next",second,{...other,status:404});
  await call(path+"/next",second,{headers:{origin:"https://bad.example"},status:403});
  for (const invalid of [{consent:false},{id:pair.a.run.id},{mode:"mock",consent:false},
      {workflow:"arbitrary"},{id:pair.id},{consent:1}])
    await call(path+"/next",{...second,...invalid},{status:400});
  client.currentMain.mock.mockImplementationOnce(async()=>"2".repeat(40));
  assert.equal((await call(path+"/next",second,{status:409})).error,"revision_changed");
  assert.equal(client.dispatch.mock.callCount(),1);
  client.currentMain.mock.mockImplementationOnce(async()=>null);
  await call(path+"/next",second,{status:202});
  client.follow.mock.mockImplementationOnce(async()=>({status:"completed",ghid:102,sha:"b".repeat(40)}));
  assert.equal((await call(path)).pair.sameRevision,false);
});

test("paired dispatch is idempotent in both slots and ambiguous receipts are poll-only", async t=>{
  const {call,client}=await comparison(t);
  const input=analysis();
  const path="pairs/"+input.id;
  for(const route of ["pairs",path+"/next"]){
    const request=route==="pairs" ? input : step((await call(path)).pair);
    const gate=Promise.withResolvers(),dispatched=Promise.withResolvers();
    client.dispatch.mock.mockImplementationOnce(async()=>{dispatched.resolve();return gate.promise});
    const pending=call(route,request,{status:202});
    await dispatched.promise;
    const repeat=await call(route,request);
    const variant=route==="pairs" ? "a" : "b";
    assert.equal(repeat.pair[variant].run.status,"starting");
    await call("pairs",analysis("mock"),{status:409});
    await call("runs",analysis(),{status:409});
    gate.resolve(null);
    assert.equal((await pending).pair[variant].run.status,"unknown");
    assert.equal((await call(route,request)).pair[variant].run.status,"unknown");
    client.follow.mock.mockImplementationOnce(async()=>({status:"completed",ghid:211,sha}));
    assert.equal((await call(path)).pair[variant].run.status,"completed");
  }
  assert.equal(client.dispatch.mock.callCount(),2);
  assert.equal((await call("pairs")).pairs.length,1);
});

test("failure before first analysis remains assigned without claiming a matched deployment", async t=>{
  const {call,client}=await comparison(t);
  const input=analysis("mock");
  client.dispatch.mock.mockImplementationOnce(async()=>{throw new Error("configuration")});
  await call("pairs",input,{status:422});
  const path="pairs/"+input.id;
  const {pair}=await call(path);
  assert.equal(pair.a.run.status,"failed");
  assert.equal(pair.b.run.status,"waiting");
  await call(path+"/next",step(pair),{status:202});
  assert.equal((await call(path)).pair.sameRevision,null);
  assert.equal(client.dispatch.mock.callCount(),2);
});

test("pair reservation and first run insert commit atomically or not at all", async t=>{
  const {call,db,client}=await comparison(t);
  db.exec("CREATE TRIGGER reject_run BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT,'rollback'); END");
  const input=analysis("mock");
  await call("pairs",input,{status:503});
  assert.equal(client.dispatch.mock.callCount(),0);
  assert.deepEqual((await call("pairs")).pairs,[]);
  assert.equal(db.prepare("select count(*) as n from runs").get().n,0);
  db.exec("DROP TRIGGER reject_run");
  const {pair}=await call("pairs",input,{status:202});
  assert.equal(pair.order,"AB");
  assert.equal(pair.ordinal,1);
});

test("slow early poll cannot replace saved telemetry or a persisted comparison trace", async t=>{
  const {call,client}=await comparison(t);
  const {pair}=await call("pairs",analysis("mock"),{status:202});
  const path="pairs/"+pair.id;
  const gate=Promise.withResolvers(),polling=Promise.withResolvers();
  client.follow.mock.mockImplementationOnce(async()=>{polling.resolve();return gate.promise});
  const pending=call(path);
  await polling.promise;
  const saved=await call(path);
  assert.equal(saved.pair.a.run.status,"completed");
  assert.ok(saved.pair.a.evaluation);
  gate.resolve({status:"running",ghid:pair.a.run.ghid,sha});
  assert.deepEqual(await pending,saved);
  assert.deepEqual(await call(path),saved);
});

test("a confirmed start survives later status loss and terminal failure without a record",async t=>{
  const {aggregate}=await import("./public/comparison.mjs");
  const {client,call}=await comparison(t);
  const {pair}=await call("pairs",analysis("mock"),{status:202});
  const path="pairs/"+pair.id;
  for(const status of ["running","unknown","failed"]){
    client.follow.mock.mockImplementationOnce(async()=>({status,ghid:101,sha}));
    assert.equal((await call(path)).pair.a.run.status,status);
  }
  const saved=(await call("pairs?detail=1")).pairs;
  const {a,b}=aggregate(saved);
  assert.equal(a.started,1);
  assert.equal(a.failed,1);
  assert.equal(a.success,0);
  assert.equal(b.started,0);
});
