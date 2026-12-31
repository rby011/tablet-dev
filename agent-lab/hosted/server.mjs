// Only the authenticated, owner-private Site mounts this service.
import * as github from "./github.mjs";
import { pairRequest } from "./pair-server.mjs";
import sample7 from "./samples/sample7.json" with {type:"json"};
import sample8 from "./samples/sample8.json" with {type:"json"};

const DAY = 86400000, KST = 9 * 3600000, LIVE_LIMIT = 5;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const utf = new TextEncoder();
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
// Both endpoints share the same quotas. A waiting second slot must never
// be addressable as a new single run, even during concurrent requests.
const single = "NOT EXISTS(SELECT 1 FROM pairs p WHERE p.owner=runs.owner AND runs.id IN (p.first_id,p.second_id))";
const fields = "id,mode,started,status,ghid,grade";
const errors = {invalid_input:400,forbidden:403,expired:403,not_found:404,busy:409,
  not_connected:409,revision_changed:409,configuration:422,daily_limit:429,unavailable:503};
const fail = name => {throw new Error(name)};
const reply = (payload,status=200) => Response.json(payload, {status,headers:{
  "Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff",
  "Cross-Origin-Resource-Policy":"same-origin","Referrer-Policy":"no-referrer"}});
const summary = row => Object.fromEntries(fields.split(",").map(k=>[k,row[k]]));
const example = (record, ghid) => ({
  run:{id:record.request_id,mode:"live",ghid,grade:record.grade.label,status:"completed",
       started:Math.floor(Number(record.snapshot.spans[0].start_ns)/1e6)},record});
const examples = new Map([["sample8",example(sample8,52936455208)],["sample7",example(sample7,52932444294)]]);

async function keys(secret,user) {
  if (!/^[a-f0-9]{64}$/.test(secret || "") || !user) fail("forbidden");
  const key = await crypto.subtle.importKey("raw",utf.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const prf = purpose => crypto.subtle.sign("HMAC",key,utf.encode(purpose+"|"+user));
  return {
    owner:b64(await prf("owner")),
    csrf:b64(await prf("request")),
    box:await crypto.subtle.importKey("raw",await prf("github"),"AES-GCM",false,["encrypt","decrypt"])
  };
}

async function protect(ctx,value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    {name:"AES-GCM",iv,additionalData:utf.encode(ctx.owner)},ctx.box,utf.encode(value));
  return b64(iv)+"."+b64(data);
}

async function unlock(ctx,connection,now) {
  if(!connection) fail("not_connected");
  if(connection.expires<=now) fail("expired");
  const [iv,body]=connection.sealed.split(".");
  return new TextDecoder().decode(await crypto.subtle.decrypt(
    {name:"AES-GCM",iv:decode(iv),additionalData:utf.encode(ctx.owner)},ctx.box,decode(body)));
}

export async function handle(request,env,client=github,now=Date.now()){
  try{
    const url=new URL(request.url);
    const path=url.pathname;
    const user=request.headers.get("oai-authenticated-user-id");
    if(!user)fail("forbidden");
    const ctx=await keys(env.LAB_SEAL_KEY,user);
    const {owner,csrf}=ctx;
    const stmt=(sql,...args)=>env.DB.prepare(sql).bind(...args);
    const dayStart=Math.floor((now+KST)/DAY)*DAY-KST;
    const conn=()=>stmt("SELECT sealed,expires FROM connections WHERE owner=?",owner).first();
    const getRun=(id)=>stmt("SELECT * FROM runs WHERE owner=? AND id=? AND "+single,owner,id).first();
    const post=request.method==="POST";
    if(post){
      const h=request.headers;
      if(h.get("origin")!==url.origin || (h.has("sec-fetch-site")&&h.get("sec-fetch-site")!=="same-origin")
        ||h.get("x-csrf-token")!==csrf)fail("forbidden");
      if(h.get("content-type")?.split(";")[0]!=="application/json"||Number(h.get("content-length"))>1024)fail("invalid_input");
    }else if(request.method!=="GET")fail("invalid_input");

    if(!post && path==="/api/session"){
      const [c,rows,usage]=await Promise.all([conn(),
        stmt("SELECT "+fields+" FROM runs WHERE owner=? AND "+single+" ORDER BY started DESC LIMIT 50",owner).all(),
        stmt("SELECT count(*) AS n FROM runs WHERE owner=? AND mode='live' AND started>=?",owner,dayStart).first()]);
      return reply({connected:!!c && c.expires>now, expires:c?.expires??null,
        remaining:Math.max(0,LIVE_LIMIT-usage.n), limit:LIVE_LIMIT,csrf,
        runs:[...rows.results,...Array.from(examples.values(),e=>e.run)]});
    }
    let input;
    if(post){
      const raw=await request.text();
      if(raw.length>1024) fail("invalid_input");
      try{input=JSON.parse(raw)}catch{fail("invalid_input")}
      if(!input||Array.isArray(input)||typeof input!=="object")fail("invalid_input");
    }
    if(post && path==="/api/connect"){
      if(Object.keys(input).join()!=="token" || typeof input.token!=="string"
        || !/^github_pat_[a-zA-Z0-9_]{50,240}$/.test(input.token))fail("invalid_input");
      const {login,expires}=await client.verify(input.token);
      if(login!=="rby011")fail("forbidden");
      const until=Math.min(expires??Infinity,now+30*DAY);
      if(until<=now)fail("expired");
      const sealed=await protect(ctx,input.token);
      await stmt("INSERT OR REPLACE INTO connections(owner,sealed,expires) VALUES(?,?,?)",owner,sealed,until).run();
      return reply({connected:true,expires:until});
    }

    async function start(token,id,mode,...variant){
      let ghid;
      try{ghid=await client.dispatch(token,id,mode,...variant)}
      catch(e){
        const rejected=["configuration","expired","forbidden"].includes(e.message);
        await stmt("UPDATE runs SET status=? WHERE owner=? AND id=? AND status='starting'",
          rejected?"failed":"unknown",owner,id).run();
        throw e;
      }
      await stmt("UPDATE runs SET ghid=?,status=? WHERE owner=? AND id=? AND status='starting'",
        ghid,ghid?"queued":"unknown",owner,id).run();
    }

    function validate(input){
      const {id,mode,consent}=input;
      if(Object.keys(input).sort().join()!=="consent,id,mode"||typeof id!=="string"||!uuid.test(id)
         ||!["live","mock"].includes(mode)||consent!==(mode==="live"))fail("invalid_input");
    }

    if(path==="/api/pairs" || path.startsWith("/api/pairs/")){
      if(post)validate(input);
      return await pairRequest({url,post,input,owner,now,dayStart,stmt,db:env.DB,
        token:async()=>unlock(ctx,await conn(),now),client,liveLimit:LIVE_LIMIT,
        uuid,reply,fail,start});
    }

    if(post && path==="/api/runs"){
      validate(input);
      const {id,mode}=input;
      const previous=await getRun(id);
      if(previous){
        if(previous.mode!==mode)fail("invalid_input");
        return reply({run:summary(previous)});
      }
      const token=await unlock(ctx,await conn(),now);
      // D1 serializes this single write. Never resend after an uncertain POST, even on reload.
      const budget=mode==="live"?LIVE_LIMIT:30;
      const admitted=await stmt(`INSERT OR IGNORE INTO runs(owner,id,mode,started,status)
        SELECT ?,?,?,?,'starting'
        WHERE NOT EXISTS(SELECT 1 FROM runs WHERE owner=? AND status NOT IN ('completed','failed') AND started>?)
        AND NOT EXISTS(SELECT 1 FROM pairs WHERE owner=? AND ? IN (first_id,second_id))
        AND (SELECT COUNT(*) FROM runs WHERE owner=? AND mode=? AND started>=?)<?`,
        owner,id,mode,now,owner,now-15*60000,owner,id,owner,mode,dayStart,budget).run();
      if(!admitted.meta.changes){
        const r=await getRun(id);
        if(r && r.mode!==mode)fail("invalid_input");
        if(r)return reply({run:summary(r)});
        const used=await stmt("SELECT COUNT(*) AS n FROM runs WHERE owner=? AND mode=? AND started>=?",owner,mode,dayStart).first();
        fail(used.n>=budget?"daily_limit":"busy");
      }
      await start(token,id,mode);
      return reply({run:summary(await getRun(id))},202);
    }
    if(!post && path.startsWith("/api/runs/")){
      const id=path.slice(10);
      if(examples.has(id))return reply(examples.get(id));
      if(!uuid.test(id))fail("not_found");
      let row=await getRun(id);
      if(!row)fail("not_found");
      if(!["completed","failed"].includes(row.status)){
        if(row.status==="starting" && now-row.started<30000)return reply({run:summary(row)});
        const token=await unlock(ctx,await conn(),now);
        const next=await client.follow(token,summary(row));
        const {status,ghid,record}=next;
        await stmt(`UPDATE runs SET status=?,ghid=COALESCE(?,ghid),record=?,grade=?
          WHERE owner=? AND id=? AND status NOT IN ('completed','failed')`,
          status,ghid??null,record?JSON.stringify(record):null,record?.grade?.label??null,owner,id).run();
        row=await getRun(id);
      }
      return reply({run:summary(row),...(row.record?{record:JSON.parse(row.record)}:{})});
    }
    fail("not_found");
  }catch(e){
    const name=Object.hasOwn(errors,e?.message)?e.message:"unavailable";
    return reply({error:name},errors[name]);
  }
}
