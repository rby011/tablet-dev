// The browser supplies neither an API route nor a repository, ref, or workflow name.
import { validateB } from "./public/comparison.mjs";

const OWNER = "rby011";
const REPO = OWNER + "/tablet-dev";
const ACTIONS = "/repos/" + REPO + "/actions";
const file = (variant = "A") => {
  requireValue(variant === "A" || variant === "B", "invalid_input");
  return variant === "A" ? "agent-tablet.yml" : "agent-autonomous.yml";
};
const workflowPath = variant => ACTIONS + "/workflows/" + file(variant);
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

// A read-only public preflight can prevent starting a stale comparison. The
// token grants Actions only. Actual Actions head SHAs remain authoritative.
export async function currentMain() {
  try {
    const response = await fetch("https://api.github.com/repos/" + REPO + "/commits/main", {
      headers: { Accept: "application/vnd.github.sha", "User-Agent":"tablet-dev-agent-lab" },
      signal: AbortSignal.timeout(3000), redirect:"manual", cache:"no-store"
    });
    if (!response.ok) return null;
    const value = (await readBody(response, 100)).trim();
    return sha(value) ? value : null;
  } catch { return null; }
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const integerId = (id) => Number.isSafeInteger(id) && id > 0;

function requireValue(test, reason = "configuration") {
  if (!test) throw new Error(reason);
}

function checkInput(id, mode) {
  requireValue(typeof id === "string" && UUID.test(id) && ["live", "mock"].includes(mode),
    "invalid_input");
}

async function api(token, path, data) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
    "User-Agent": "tablet-dev-agent-lab",
    Authorization: ["Bearer", token].join(" "),
  };
  if (data) headers["Content-Type"] = "application/json";
  try {
    return await fetch("https://api.github.com" + path, {
      method: data ? "POST" : "GET",
      headers,
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(12000),
      redirect: "manual",
      cache: "no-store",
    });
  } catch {
    throw new Error("unavailable");
  }
}

function checkAccess(status) {
  requireValue(status !== 401, "expired");
  requireValue(status !== 403 && status !== 429, "forbidden");
  requireValue(status !== 408 && status < 500, "unavailable");
  requireValue(status >= 200 && status < 400);
}

// Limit decoded payloads even when Content-Length is missing or refers to compressed bytes.
async function readBody(response, limit) {
  try {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let result = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return result + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error();
      }
      result += decoder.decode(value, { stream: true });
    }
  } catch {
    throw new Error("unavailable");
  }
}

async function json(response) {
  checkAccess(response.status);
  requireValue(response.ok);
  try {
    const data = JSON.parse(await readBody(response, 2 * 1024 * 1024));
    requireValue(data && typeof data === "object");
    return data;
  } catch {
    throw new Error("unavailable");
  }
}

export async function verify(token) {
  const response = await api(token, "/user");
  const { login } = await json(response);
  requireValue(login === OWNER);
  const expiration = response.headers.get("github-authentication-token-expiration");
  const expires = expiration ? Date.parse(expiration.replace(
    /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/, "$1T$2Z")) : null;
  requireValue(!expiration || Number.isFinite(expires));
  requireValue(expires === null || expires > Date.now(), "expired");
  const workflow = await json(await api(token, workflowPath("A")));
  requireValue(workflow.state === "active" && workflow.path === ".github/workflows/agent-tablet.yml");
  // Public workflow metadata does not prove write permission. Never send a test dispatch.
  return { login, expires };
}

// The server reserves an id before calling this once. A timeout or unreadable receipt
// cannot tell us whether a job started. Reconcile by title, never by reposting.
export async function dispatch(token, id, mode, variant) {
  checkInput(id, mode);
  const response = await api(token, workflowPath(variant) + "/dispatches", {
    ref: "main",
    inputs: { request_id: id, mode, consent: mode === "live" },
  }).catch(() => null);
  if (!response || response.status === 408 || response.status >= 500) return null;
  checkAccess(response.status);
  if (response.status !== 200) return null;
  const receipt = await json(response).catch(() => null);
  return integerId(receipt?.workflow_run_id) ? receipt.workflow_run_id : null;
}

function matches(job, id, variant) {
  return integerId(job?.id) && job.display_title === "tablet " + id &&
    job.path === ".github/workflows/" + file(variant) &&
    job.repository?.full_name === REPO && job.event === "workflow_dispatch" &&
    job.actor?.login === OWNER && job.head_branch === "main" && integerId(job.run_attempt);
}

// A later rerun is deliberately skipped. Never use its conclusion or logs for the original request.
async function firstAttempt(token, job, id, variant) {
  if (!job || job.run_attempt === 1) return job;
  const result = await api(token, ACTIONS + "/runs/" + job.id + "/attempts/1");
  if (result.status === 404) return null;
  const first = await json(result);
  requireValue(first.id === job.id && first.run_attempt === 1 && matches(first, id, variant));
  return first;
}

async function findRun(token, run) {
  if (run.ghid != null) {
    requireValue(integerId(run.ghid), "invalid_input");
    const result = await api(token, ACTIONS + "/runs/" + run.ghid);
    if (result.status === 404) return null;
    const job = await json(result);
    requireValue(job.id === run.ghid && matches(job, run.id, run.variant));
    return firstAttempt(token, job, run.id, run.variant);
  }
  const results = await json(await api(token, workflowPath(run.variant) +
    "/runs?event=workflow_dispatch&branch=main&actor=" + OWNER + "&per_page=30"));
  requireValue(Array.isArray(results.workflow_runs), "unavailable");
  const hits = results.workflow_runs.filter((job) => matches(job, run.id, run.variant));
  requireValue(hits.length <= 1);
  return firstAttempt(token, hits[0] ?? null, run.id, run.variant);
}

// A one-minute GitHub job log download URL is itself sensitive. Do not persist,
// return or log it. Only the initial request to api.github.com carries the token.
async function jobLog(token, jobId) {
  let response = await api(token, ACTIONS + "/jobs/" + jobId + "/logs");
  if (response.status === 404 || response.status === 202) return null;
  checkAccess(response.status);
  if (response.status === 302) {
    let location;
    try {
      location = new URL(response.headers.get("location"));
    } catch {
      throw new Error("configuration");
    }
    requireValue(location.protocol === "https:" && !location.username &&
      !location.password && !location.port &&
      [".blob.core.windows.net", ".actions.githubusercontent.com"].some(
        (suffix) => location.hostname.endsWith(suffix)));
    try {
      response = await fetch(location.href, {
        signal: AbortSignal.timeout(12000), redirect: "manual", cache: "no-store",
      });
    } catch {
      throw new Error("unavailable");
    }
  }
  requireValue(response.status === 200, "unavailable");
  return readBody(response, 2 * 1024 * 1024);
}

const checks = ["reproduction", "specification", "cause", "suggestion", "question"];
const nano = (v) => typeof v === "string" && /^[0-9]{16,20}$/.test(v);

function checkRecord(record, run) {
  const { mode, request_id, grade, state, snapshot, http_status, error } = record;
  requireValue(request_id === run.id && mode === run.mode && grade && state &&
    Array.isArray(snapshot?.spans) && Array.isArray(snapshot.logs));
  requireValue([null, "timeout", "service_unavailable", "blocked", "invalid_request",
    "invalid_response", "transport", "http_error"].includes(error));
  requireValue(http_status === null ||
    (Number.isInteger(http_status) && http_status >= 100 && http_status <= 599));
  if (mode === "mock") requireValue(http_status === null && error === null);
  requireValue(["completed", "failed"].includes(state.phase) &&
    state.pending_tool_call_id === null &&
    Number.isInteger(state.tool_call_count) && state.tool_call_count >= 0 &&
    Number.isInteger(state.llm_call_count) && state.llm_call_count >= 0 && state.llm_call_count <= 10 &&
    Number.isInteger(state.external_requests) && state.external_requests >= 0 &&
    state.external_requests <= (mode === "mock" ? 0 : state.llm_call_count));
  requireValue(["evaluated", "ineligible", "pending", "error"].includes(grade.status));
  if (grade.status === "evaluated") {
    requireValue(state.phase === "completed" && grade.checks &&
      checks.every(k => typeof grade.checks[k] === "boolean") &&
      grade.label === (checks.every(k => grade.checks[k]) ? "correct" : "incorrect"));
  } else requireValue(grade.label === undefined);
  const centers = snapshot.spans.filter((s) => s.attributes["gen_ai.operation.name"] === "invoke_agent");
  requireValue(centers.length === 1);
  const root = centers[0].attributes;
  requireValue(root["lab.mode"] === mode && root["lab.synthetic"] === true &&
    root["lab.source.fixture"] === "review-wait-v1" && root["lab.phase"] === state.phase &&
    root["lab.external_requests"] === state.external_requests &&
    root["lab.model_attempts"] === state.llm_call_count &&
    root["lab.tool_attempts"] === state.tool_call_count);
  const spanIds = new Set();
  for (const span of snapshot.spans) {
    requireValue(/^[0-9a-f]{32}$/.test(span.trace_id) && /^[0-9a-f]{16}$/.test(span.span_id) &&
      nano(span.start_ns) && nano(span.end_ns) && Array.isArray(span.events) &&
      span.events.every(event => nano(event.time_ns)));
    spanIds.add(span.trace_id + "/" + span.span_id);
  }
  for (const log of snapshot.logs) {
    requireValue(spanIds.has(log.trace_id + "/" + log.span_id) &&
      nano(log.time_ns) && nano(log.observed_ns) &&
      ["lab.evidence", "lab.report", "gen_ai.evaluation.result"].includes(log.event_name));
  }
  return record;
}

function extract(text, run) {
  let raw = "";
  let complete = false;
  for (const line of text.split(/\r?\n/)) {
    const part = line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "");
    if (part.startsWith("TABLET_PART ")) {
      const m = /^TABLET_PART (\d+) ([ -~]{1,2000})$/.exec(part);
      requireValue(!complete && m && Number(m[1]) === raw.length);
      raw += m[2];
      requireValue(raw.length <= 256 * 1024);
    } else if (part.startsWith("TABLET_END ")) {
      requireValue(!complete && raw && part === "TABLET_END " + raw.length);
      complete = true;
    }
  }
  if (!complete) return null;
  // Never pass unframed logs or request/response dumps through to the tablet.
  try {
    const record = JSON.parse(raw);
    requireValue(Object.keys(record).sort().join() ===
      "error,grade,http_status,mode,request_id,snapshot,state");
    requireValue(!/(?:github[_]pat[_]|gh[pousr]_|sk-[a-z0-9_-]{15,}|chatcmpl-|authorization|"(?:content|messages|prompt|api_key|token|__proto__)":)/i
      .test(JSON.stringify(record)));
    if (run.variant === "B") {
      requireValue(record.request_id === run.id && record.mode === run.mode && validateB(record));
      return record;
    }
    return checkRecord(record, run);
  } catch {
    throw new Error("configuration");
  }
}

export async function follow(token, run) {
  checkInput(run.id, run.mode);
  const job = await findRun(token, run);
  if (!job) return { status: "unknown", ghid: run.ghid ?? null };
  const ghid = job.id;
  // Only the paired path requires and retains a verified deployment revision.
  if (run.variant) requireValue(sha(job.head_sha));
  const receipt = run.variant ? {ghid, sha: job.head_sha} : {ghid};
  if (job.status !== "completed") {
    return { ...receipt, status: job.status === "in_progress" ? "running" : "queued" };
  }
  const result = await json(await api(token, ACTIONS + "/runs/" + ghid + "/attempts/1/jobs"));
  requireValue(Array.isArray(result.jobs), "unavailable");
  const analyses = result.jobs.filter((j) => j?.name === "analyze");
  requireValue(analyses.length <= 1);
  const analysis = analyses[0];
  if (analysis) {
    requireValue(analysis.run_id === ghid && integerId(analysis.id));
    const text = await jobLog(token, analysis.id);
    const record = text && extract(text, run);
    if (record) {
      const ok = job.conclusion === "success" && record.state.phase === "completed";
      return { ...receipt, record, status: ok ? "completed" : "failed" };
    }
  }
  // The status can beat the finalized log. Wait briefly even for a failed agent
  // so any billable attempts in a terminal failure can still be shown.
  const updated = Date.parse(job.updated_at);
  if (Date.now() - updated < 90000) return { ...receipt, status: "running" };
  // A temporary 404/202 or missing job listing must not erase a billable success.
  return { ...receipt, status: job.conclusion === "success" ? "unknown" : "failed" };
}
