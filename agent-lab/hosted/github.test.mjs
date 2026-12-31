import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dispatch, follow, verify, currentMain } from "./github.mjs";

const credential = "unit-test-only";
const id = "5dd72728-55bb-404d-adbe-713effc27653";
const run = { id, ghid: 21, mode: "live", started: Date.now() };
const base = "https://api.github.com/repos/rby011/tablet-dev/actions";
const workflow = { state: "active", path: ".github/workflows/agent-tablet.yml" };
const job = {
  id: 21, run_attempt: 1, actor: { login: "rby011" }, head_branch: "main",
  display_title: "tablet " + id, event: "workflow_dispatch", path: workflow.path,
  repository: { full_name: "rby011/tablet-dev" }, status: "completed",
  conclusion: "success", updated_at: new Date().toISOString(),
};
const jobs = { jobs: [{ name: "analyze", id: 42, run_id: 21 }] };
function sample(name) {
  const fixture = readFileSync(new URL("./samples/" + name + ".json", import.meta.url), "utf8");
  return { ...JSON.parse(fixture), request_id: id };
}
const record = sample("sample7");

function frames(value) {
  const ts = "2026-11-01T18:34:21.0000123Z ";
  const raw = JSON.stringify(value);
  const lines = ["setup", ...raw.match(/.{1,2000}/g).map((part, i) =>
    ts + "TABLET_PART " + 2000 * i + " " + part), ts + "TABLET_END " + raw.length, "cleanup"];
  return lines.join("\r\n");
}

function server(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  return calls;
}

const status = (code) => new Response(null, { status: code });
const redirect = (location) => new Response(null, { status: 302, headers: { location } });

test("verify checks owner, expiry and active workflow without dispatching", async t => {
  const headers = { "github-authentication-token-expiration": "2099-01-01 12:00:00 UTC" };
  const login = { login: "rby011" };
  const calls = server(t, Response.json(login, { headers }), workflow, { login: "other" },
    login, { ...workflow, state: "disabled_manually" }, login, workflow);
  assert.deepEqual(await verify(credential), { ...login, expires: Date.UTC(2099, 0, 1, 12) });
  await assert.rejects(verify(credential), /^Error: configuration$/);
  await assert.rejects(verify(credential), /^Error: configuration$/);
  assert.deepEqual(await verify(credential), { ...login, expires: null });
  assert.equal(calls[0].url, "https://api.github.com/user");
  assert.equal(calls[1].url, base + "/workflows/agent-tablet.yml");
  assert.ok(calls.every(c => c.method === "GET" && c.redirect === "manual"));
});

test("only fixed workflow, main branch and valid inputs can be dispatched", async t => {
  const calls = server(t, { workflow_run_id: 21 }, status(204));
  assert.equal(await dispatch(credential, id, "live"), 21);
  assert.equal(await dispatch(credential, id, "mock"), null);
  await assert.rejects(dispatch(credential, id, "other"), /invalid_input/);
  await assert.rejects(dispatch(credential, "../x", "live"), /invalid_input/);
  assert.equal(calls.length, 2);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.url, base + "/workflows/agent-tablet.yml/dispatches");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["X-GitHub-Api-Version"], "2026-03-10");
    assert.equal(call.redirect, "manual");
    assert.deepEqual(JSON.parse(call.body), { ref: "main", inputs: {
      request_id: id, mode: i ? "mock" : "live", consent: i === 0,
    } });
  }
});

test("no POST retry on ambiguous outcomes and no raw errors exposed", async t => {
  const calls = server(t, status(500), new Error(credential), status(408), new Response("bad"),
    status(401), status(403), status(422), new Error(credential));
  for (let i = 0; i < 4; i++) assert.equal(await dispatch(credential, id, "live"), null);
  for (const message of ["expired", "forbidden", "configuration"]) {
    await assert.rejects(dispatch(credential, id, "live"), { message });
  }
  await assert.rejects(verify(credential), { message: "unavailable" });
  assert.equal(calls.length, 8);
});

test("reconcile by exact title and origin, never re-dispatch", async t => {
  const pending = { ...run, ghid: null };
  const active = { ...job, status: "in_progress" };
  const wrong = [{ actor: { login: "other" } }, { event: "push" }, { head_branch: "dev" },
    { repository: null }, { run_attempt: 0 }, { path: "other" }, { display_title: "tablet x" }]
    .map(override => ({ ...active, ...override }));
  const calls = server(t, { workflow_runs: wrong }, { workflow_runs: [...wrong, active] },
    { ...active, status: "queued" }, { ...active, run_attempt: 0 }, status(404));
  assert.deepEqual(await follow(credential, pending), { ghid: null, status: "unknown" });
  assert.deepEqual(await follow(credential, pending), { ghid: 21, status: "running" });
  assert.deepEqual(await follow(credential, run), { ghid: 21, status: "queued" });
  await assert.rejects(follow(credential, run), /configuration/);
  assert.deepEqual(await follow(credential, run), { ghid: 21, status: "unknown" });
  assert.ok(calls.every(c => c.method === "GET"));
});

test("signed log URL receives no authorization, telemetry keeps exact nanoseconds", async t => {
  const location = "https://sample.blob.core.windows.net/logs";
  const calls = server(t, job, jobs, redirect(location), new Response(frames(record)));
  const result = await follow(credential, run);
  assert.deepEqual(result, { status: "completed", ghid: 21, record });
  assert.equal(typeof result.record.snapshot.logs[0].time_ns, "string");
  assert.deepEqual(calls.map(c => c.url), [base + "/runs/21", base + "/runs/21/attempts/1/jobs",
    base + "/jobs/42/logs", location]);
  assert.ok(calls.slice(0, 3).every(c => c.headers.Authorization.endsWith(credential)));
  assert.equal(calls[3].headers, undefined);
  assert.ok(calls.every(c => c.redirect === "manual"));
});

test("reject untrusted redirects, oversized logs and mismatched frames", async t => {
  const bad = [redirect("https://logs.blob.core.windows.net.example.org"),
    redirect("http://test.blob.core.windows.net"), redirect("https://x@y.actions.githubusercontent.com"),
    new Response(frames({ ...record, request_id: "other" })), new Response(frames({ ...record, mode: "mock" })),
    new Response(frames(record).replace("TABLET_PART 2000", "TABLET_PART 2001")),
    new Response(frames({ ...record, messages: [credential] }))];
  const calls = server(t, ...bad.flatMap(r => [job, jobs, r]), job, jobs, new Response("x".repeat(2100000)));
  for (const _ of bad) await assert.rejects(follow(credential, run), { message: "configuration" });
  await assert.rejects(follow(credential, run), { message: "unavailable" });
  assert.equal(calls.length, (bad.length + 1) * 3);
});

test("allow lagging logs to settle and keep failure bounded", async t => {
  server(t, job, jobs, status(404), job, jobs, new Response("TABLET_PART 0 x"),
    { ...job, conclusion: "failure", updated_at: new Date(0).toISOString() }, jobs, status(404),
    { ...job, conclusion: "failure" }, jobs, new Response(frames(record)));
  for (const state of ["running", "running", "failed", "failed"]) {
    assert.equal((await follow(credential, run)).status, state);
  }
});

test("accept an incorrect answer, reject a malformed result or a foreign trace", async t => {
  const other = sample("sample8");
  const foreign = sample("sample7");
  foreign.snapshot.logs[0].trace_id = "other";
  const cases = [other, foreign, { ...record, error: credential },
    { ...record, grade: { ...record.grade, label: "incorrect" } }];
  server(t, ...cases.flatMap(value => [job, jobs, new Response(frames(value))]));
  const result = await follow(credential, run);
  assert.equal(result.status, "completed");
  assert.equal(result.record.grade.label, "incorrect");
  for (const _ of cases.slice(1)) {
    await assert.rejects(follow(credential, run), { message: "configuration" });
  }
});

test("late first read of a successful job can recover from 404 or 202", async t => {
  const old = {...job, updated_at:new Date(0).toISOString()};
  server(t, old, jobs, status(404), old, jobs, status(202), old, jobs, new Response(frames(record)));
  assert.equal((await follow(credential,run)).status,"unknown");
  assert.equal((await follow(credential,run)).status,"unknown");
  assert.equal((await follow(credential,run)).status,"completed");
});

test("after a manual rerun recover only attempt one with or without a dispatch receipt", async t => {
  const rerun = {...job,run_attempt:2,conclusion:"skipped"};
  const calls = server(t,rerun,job,jobs,new Response(frames(record)),
    {workflow_runs:[rerun]},job,jobs,new Response(frames(record)),
    rerun,{...job,id:22},rerun,{...job,display_title:"other"});
  for (const ghid of [21,null]) {
    const result = await follow(credential,{...run,ghid});
    assert.equal(result.status,"completed");
    assert.deepEqual(result.record,record);
  }
  assert.equal(calls[1].url,base+"/runs/21/attempts/1");
  assert.equal(calls[5].url,calls[1].url);
  await assert.rejects(follow(credential,run),/configuration/);
  await assert.rejects(follow(credential,run),/configuration/);
  assert.ok(calls.every(c=>c.method==="GET"));
});

test("B uses its exact workflow and accepts only matching autonomous records", async t=>{
  const sha="f".repeat(40);
  const b={...job,path:".github/workflows/agent-autonomous.yml",head_sha:sha};
  const source=sample("autonomous");
  const target={...run,mode:"mock",variant:"B"};
  const wrong=[{...source,request_id:crypto.randomUUID()},sample("guided"),
    {...source,state:{...source.state,report:{...source.state.report,unsafe:"not a report"}}}];
  const calls=server(t,{workflow_run_id:21},job,b,{...b,head_sha:null},
    ...wrong.flatMap(r=>[b,jobs,new Response(frames(r))]),
    {workflow_runs:[job,b]},jobs,new Response(frames(source)));
  assert.equal(await dispatch(credential,id,"mock","B"),21);
  assert.equal(calls[0].url,base+"/workflows/agent-autonomous.yml/dispatches");
  await assert.rejects(dispatch(credential,id,"mock","../other"),/invalid_input/);
  await assert.rejects(follow(credential,target),/configuration/);
  await assert.rejects(follow(credential,run),/configuration/);
  await assert.rejects(follow(credential,target),/configuration/);
  for(const _ of wrong)await assert.rejects(follow(credential,target),/configuration/);
  const result=await follow(credential,{...target,ghid:null});
  assert.deepEqual(result,{status:"completed",ghid:21,sha,record:source});
  assert.ok(calls.at(-3).url.startsWith(base+"/workflows/agent-autonomous.yml/runs?"));
});

test("public SHA preflight never sends credentials and cannot substitute a job receipt", async t=>{
  const sha="1".repeat(40);
  const calls=server(t,new Response(sha),status(403),new Response("bad"),new Error("offline"));
  assert.equal(await currentMain(),sha);
  for(let i=0;i<3;i++)assert.equal(await currentMain(),null);
  for(const c of calls){
    assert.equal(c.headers.Authorization,undefined);
    assert.equal(c.url,"https://api.github.com/repos/rby011/tablet-dev/commits/main");
    assert.equal(c.redirect,"manual");
  }
});
