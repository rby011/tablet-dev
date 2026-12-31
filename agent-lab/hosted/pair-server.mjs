// Pair membership is private site metadata. Neither agent sees the other slot.
import { analyze } from "./public/comparison.mjs";

const experiment = "review-wait-v1/comparison_v1";
const terminal = s => s === "completed" || s === "failed";
const eligible = `NOT EXISTS(SELECT 1 FROM runs WHERE owner=?
    AND status NOT IN ('completed','failed') AND started>?)
  AND (SELECT COUNT(*) FROM runs WHERE owner=? AND mode=? AND started>=?)<=?`;

// Only the paired API can read the wrapped record (SDK snapshot, deployment
// commit and a distinct comparison evaluation). Single-run storage is unchanged.
function select(detail) {
  const columns = ["started","status","ghid","grade",...(detail ? ["record"] : [])];
  const projections = ["first","second"].flatMap(side =>
    columns.map(col => side + "Run." + col + " AS " + side + "_" + col));
  return `SELECT p.*, ` + projections.join(",") + ` FROM pairs p
    JOIN runs firstRun ON firstRun.owner=p.owner AND firstRun.id=p.first_id
    LEFT JOIN runs secondRun ON secondRun.owner=p.owner AND secondRun.id=p.second_id
    WHERE p.owner=?`;
}

function describe(row, detail=true) {
  const {id,mode,started,experiment,ordinal} = row;
  const order = ordinal % 2 ? "AB" : "BA";
  const slot = side => {
    const run = { id:row[side+"_id"],mode,started:row[side+"_started"],
      status:row[side+"_status"] ?? "waiting",grade:row[side+"_grade"],ghid:row[side+"_ghid"] };
    return detail ? {run,...JSON.parse(row[side+"_record"] || "{}")} : run;
  };
  const first = slot("first"), second = slot("second");
  const [a,b] = order === "AB" ? [first,second] : [second,first];
  const sameRevision = a.sha && b.sha ? a.sha === b.sha : null;
  return {id,mode,started,order,ordinal,experiment,a,b,...(detail ? {sameRevision} : {})};
}

const slot = (pair, index) => pair[pair.order[index].toLowerCase()];

function pack(next, variant) {
  const {sha,record}=next;
  if (!record) return sha ? JSON.stringify({sha}) : null;
  let evaluation = null;
  try { evaluation = analyze(record,variant).evaluation ?? null; }
  catch { /* Keep the sanitized observations if grading is unavailable. */ }
  return JSON.stringify({sha,record,evaluation});
}

export async function pairRequest({url,post,input,owner,now,dayStart,stmt,db,
    token,client,liveLimit,uuid,reply,fail,start}){
  const collection = url.pathname === "/api/pairs";
  if (collection && !post) {
    const detail = url.searchParams.get("detail") === "1";
    const rows = await stmt(select(detail)+" ORDER BY p.started DESC,p.rowid DESC LIMIT 30",owner).all();
    return reply({pairs:rows.results.map(row => describe(row,detail))});
  }
  const path = url.pathname.split("/");
  if (!collection && (!uuid.test(path[3]) || (post ? path.length!==5 || path[4]!=="next" : path.length!==4)))
    fail("not_found");
  const id = collection ? input.id : path[3];
  const read = async () => {
    const row = await stmt(select(true)+" AND p.id=?",owner,id).first();
    return row ? describe(row) : null;
  };
  let pair = await read();
  if (!collection && !pair) fail("not_found");

  if (!post) {
    for (const variant of ["A","B"]) {
      const {run}=pair[variant.toLowerCase()];
      if (terminal(run.status) || run.status==="waiting" ||
          (run.status==="starting" && now-run.started<30000)) continue;
      const next=await client.follow(await token(),{...run,variant});
      // Once observed, keep the start even when a subsequent poll sees no
      // job or log. Merge just this bit, never JSON-merge nullable SDK data.
      const payload=pack(next,variant);
      const observed=next.status==="running" || next.status==="completed" || !!next.record;
      await stmt(`UPDATE runs SET status=?,ghid=COALESCE(?,ghid),
        record=CASE WHEN ? OR json_extract(record,'$.confirmedStart')=1
          THEN json_set(COALESCE(?,record,'{}'),'$.confirmedStart',json('true'))
          ELSE COALESCE(?,record) END,grade=?
        WHERE owner=? AND id=? AND status NOT IN ('completed','failed')`,
        next.status,next.ghid??null,Number(observed),payload,payload,next.record?.grade?.label??null,owner,run.id).run();
      pair=await read();
    }
    return reply({pair});
  }

  const {mode}=input;
  const budget=mode==="live" ? liveLimit : 30;
  const required=collection ? 2 : 1;
  const guard=[owner,now-15*60000,owner,mode,dayStart,budget-required];
  function duplicate(p){
    if (!p) return false;
    if (p.mode!==mode || (!collection && slot(p,1).run.id!==input.id)) fail("invalid_input");
    return collection || slot(p,1).run.status!=="waiting";
  }
  if (duplicate(pair)) return reply({pair});
  if (!collection && !terminal(slot(pair,0).run.status)) fail("busy");

  const key=await token();
  let admitted;
  if (collection) {
    // D1 batch is transactional. The first insert alternates within each
    // owner's mode. A fresh random request ID binds the second insert to
    // this exact admission, so another tab cannot dispatch it twice.
    const first=crypto.randomUUID(),second=crypto.randomUUID();
    const [,result]=await db.batch([
      stmt(`INSERT OR IGNORE INTO pairs(owner,id,mode,started,first_id,second_id,experiment,ordinal)
        SELECT ?,?,?,?,?,?,?,1+(SELECT count(*) FROM pairs WHERE owner=? AND mode=? AND experiment=?)
        WHERE `+eligible,
        owner,id,mode,now,first,second,experiment,owner,mode,experiment,...guard),
      stmt(`INSERT INTO runs(owner,id,mode,started,status)
        SELECT owner,first_id,mode,started,'starting' FROM pairs
        WHERE owner=? AND id=? AND first_id=?`,owner,id,first)
    ]);
    admitted=result.meta.changes;
  } else {
    // The user explicitly authorized this slot. Never dispatch from a poll.
    const anchor=slot(pair,0).sha;
    if (anchor) {
      const current=await client.currentMain();
      if (current && current!==anchor) fail("revision_changed");
    }
    const result=await stmt(`INSERT OR IGNORE INTO runs(owner,id,mode,started,status)
      SELECT ?,?,?,?,'starting' WHERE `+eligible,owner,input.id,mode,now,...guard).run();
    admitted=result.meta.changes;
  }
  pair=await read();
  if (!admitted) {
    if (duplicate(pair)) return reply({pair});
    const {n}=await stmt("SELECT count(*) AS n FROM runs WHERE owner=? AND mode=? AND started>=?",
      owner,mode,dayStart).first();
    fail(n+required>budget ? "daily_limit" : "busy");
  }
  const index=collection ? 0 : 1;
  await start(key,slot(pair,index).run.id,mode,pair.order[index]);
  return reply({pair:await read()},202);
}
