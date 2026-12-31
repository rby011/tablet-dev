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
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...args) {
          return {
            async first() { return statement.get(...args) ?? null; },
            async all() { return { results: statement.all(...args) }; },
            async run() { return { meta: statement.run(...args) }; },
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
