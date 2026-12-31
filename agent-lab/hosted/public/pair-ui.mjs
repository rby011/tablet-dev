import {analyze} from "./comparison.mjs";
import {render,totals,states,names} from "./pair-view.mjs";

const el=id=>document.getElementById(id);
const messages={busy:"이미 실행 중인 분석이 있습니다. 해당 기록에서 상태를 확인해 주세요.",
  daily_limit:"오늘 남은 실행 횟수가 부족합니다. 한국 시간 자정에 초기화됩니다.",
  revision_changed:"첫 분석 이후 배포 버전이 바뀌었습니다. 같은 버전으로 새 비교를 시작해 주세요.",
  forbidden:"로그인 상태와 GitHub 연결 권한을 확인해 주세요.",expired:"GitHub 연결이 만료되었습니다.",
  configuration:"GitHub Actions 설정을 확인해 주세요.",not_connected:"실행하려면 GitHub 연결이 필요합니다.",
  unavailable:"기록을 불러오지 못했습니다. 잠시 후 새로고침해 주세요."};
const date=v=>new Intl.DateTimeFormat("ko-KR",{timeZone:"Asia/Seoul",month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(v);
const ordered=p=>p.order.toLowerCase().split("").map(k=>p[k].run);
const current=p=>ordered(p).find(r=>!["waiting","failed","completed"].includes(r.status));
const next=p=>!current(p) && ordered(p)[1].status==="waiting";
const active=p=>current(p) && Date.now()-current(p).started<900000;
const slot=(record,variant)=>({record,sha:"fixture",evaluation:analyze(record,variant).evaluation,run:{id:record.request_id,mode:"mock",status:"completed"}});
const sample=([a,b])=>({id:"sample",mode:"mock",order:"AB",sameRevision:true,
  a:slot(a,"A"),b:slot(b,"B")});
let pairs=[],session,selected,submitting=false,mode="mock",continuing=null,
  inspect={tab:"actions",focus:"specification",picks:{}},timer,epoch=0,autoMockId;
const pair=()=>pairs.find(p=>p.id===selected);
const warn=message=>{el("alert").hidden=!message;el("alert").textContent=message||""};
const error=e=>warn(messages[e.message]||messages.unavailable);
async function api(path,body){
  const res=await fetch(path,{cache:"no-store",signal:AbortSignal.timeout(45000),
    ...(body?{method:"POST",body:JSON.stringify(body),headers:{"Content-Type":"application/json","X-CSRF-Token":session.csrf}}:{})});
  const data=await res.json();
  if(!res.ok)throw new Error(data.error);
  return data;
}
const title=p=>p.id==="sample"?"예시 · Mock 재생":`${p.mode==="live"?"Live":"Mock"} · ${date(p.started)} · ${p.order.split("").join(" → ")}${current(p)?" · "+states[current(p).status]:next(p)?" · 이어하기":ordered(p).some(r=>r.status==="failed")?" · 실패":""}`;
function refreshControls(){
  el("connection").textContent=session?.connected?"GitHub 연결됨":"연결 설정";
  el("quota").textContent=session ? `오늘 Live ${session.remaining} / ${session.limit}회 남음 · KST`:"예시 재생";
  el("new").disabled=submitting||!session;
  el("pairs").disabled=submitting||!pairs.length;
  el("pairs").replaceChildren(...pairs.map(p=>new Option(title(p),p.id,false,p.id===selected)));
  el("history").disabled=submitting||!pairs.length;
  el("reload").disabled=submitting;
}
function draw(focusSelector){
  const p=pair();
  if(!p)return;
  el("result").innerHTML=render(p,inspect);
  if(focusSelector)el("result").querySelector(focusSelector)?.focus({preventScroll:true});
}
function display(){
  refreshControls();
  const p=pair();
  if(!p)return;
  const progress=el("progress");
  progress.replaceChildren();
  if(p.id!=="sample" && (current(p)||next(p))){
    const info=document.createElement("div");
    info.className="notice";
    info.textContent=p.order.split("").map(v=>v+" "+names[v]+" · "+states[p[v.toLowerCase()].run.status]).join("　/　");
    if(next(p)){
      const v=p.order[1];
      const button=document.createElement("button");
      button.textContent=v+" "+names[v]+(p.mode==="live"?" Live 실행":" Mock 실행");
      button.disabled=submitting;
      button.onclick=()=>openLaunch(p);
      info.append(button);
    }else if(!active(p)){
      info.append("　자동 조회를 멈췄습니다. 새로고침으로 확인할 수 있습니다.");
    }
    progress.append(info);
  }
  draw();
}
function schedule(){
  clearTimeout(timer);
  if(pair() && active(pair()))timer=setTimeout(poll,5000);
}
async function poll(){
  const id=selected,stamp=epoch;
  try{
    const result=await api("/api/pairs/"+id);
    if(stamp!==epoch)return;
    pairs=pairs.map(p=>p.id===id?result.pair:p);
    warn(); display();
    if(autoMockId===id && result.pair.mode==="mock" && next(result.pair)){
      autoMockId=null;
      return dispatch(result.pair,"mock");
    }
    schedule();
  }catch(e){
    if(stamp===epoch){error(e);schedule()}
  }
}
function choose(id){
  clearTimeout(timer);
  epoch++;
  selected=id;
  inspect={tab:"actions",focus:"specification",picks:{}};
  display();
  if(current(pair())){
    if(Date.now()-current(pair()).started<5000)schedule();
    else poll();
  }
}
async function load(preferred){
  const stamp=++epoch;
  clearTimeout(timer);
  warn();
  const [example,account,list]=await Promise.allSettled([api("/compare-example.json"),api("/api/session"),api("/api/pairs?detail=1")]);
  if(stamp!==epoch)return;
  session=account.value;
  pairs=list.value?.pairs??[];
  if(example.value)pairs.push(sample(example.value));
  if(!session || !list.value)warn("예시만 볼 수 있습니다. 새 비교는 사이트 로그인과 GitHub 연결이 필요합니다.");
  if(!pairs.length){refreshControls();el("result").textContent="비교 기록을 불러오지 못했습니다.";return}
  choose(pairs.find(p=>p.id===preferred)?.id??pairs[0].id);
}

function prepare(){
  const live=mode==="live",count=continuing?1:2;
  el("mock").setAttribute("aria-pressed",String(!live));
  el("live").setAttribute("aria-pressed",String(live));
  el("modes").hidden=!!continuing;
  el("launchName").textContent=continuing ? `${continuing.order[1]} ${names[continuing.order[1]]} 이어서 실행`:"새 비교 실행";
  el("limits").textContent=live?
    (continuing?"남은 한 건을 실행합니다.":"두 건에 각각 동의가 필요합니다. 첫 실행이 끝나면 이 화면에서 두 번째 실행을 시작하세요.")+
      " 한 건당 gpt-5.4-mini를 최대 10회 호출합니다. 응답당 최대 1,024토큰, 활성 시간 120초입니다.":
    (continuing?"남은 한 건을 실행합니다.":"이 화면을 열어 두면 두 에이전트를 차례로 실행합니다. 중간에 닫아도 기록에서 이어갈 수 있습니다.")+" OpenAI 비용은 없습니다.";
  el("agreement").hidden=!live;
  el("consentText").textContent="이번 "+(continuing?"두 번째":"첫 번째")+" Live 분석 1건의 외부 전송과 API 과금에 동의합니다.";
  const issue=!session?.connected ? "먼저 GitHub 연결 설정을 확인해 주세요." : pairs.some(active) ?
    "진행 중인 분석이 끝나면 실행할 수 있습니다." :
    live && session.remaining<count ? "Live 실행 한도 "+count+"건이 필요합니다.":"";
  el("block").textContent=issue;
  el("start").disabled=!!issue||submitting||(live&&!el("consent").checked);
  el("start").textContent=live?(continuing?"두 번째 Live 실행":"첫 번째 Live 실행"):(continuing?"Mock 이어서 실행":"Mock 두 건 실행");
}
function openLaunch(p){
  if(submitting)return;
  continuing=p;
  mode=p?.mode??"mock";
  el("consent").checked=false;
  prepare();
  el("launch").showModal();
}
async function dispatch(p,selectedMode){
  if(submitting)return;
  const live=selectedMode==="live";
  if(live && (!el("consent").checked || !el("launch").open))return;
  if(p && (p.id!==selected || p.mode!==selectedMode || !next(p)))return;
  const id=p?.id??crypto.randomUUID();
  const body={id:p?ordered(p)[1].id:id,mode:selectedMode,consent:live};
  submitting=true;
  clearTimeout(timer);epoch++;
  el("consent").checked=false;
  if(el("launch").open)el("launch").close();
  refreshControls();
  warn();
  el("progress").textContent="GitHub Actions에 실행을 요청하고 있습니다.";
  let issue;
  try{
    await api(p?"/api/pairs/"+id+"/next":"/api/pairs",body);
    autoMockId=!p&&!live?id:null;
  }catch(e){issue=e;autoMockId=null}
  finally{
    submitting=false;
    await load(id);
    if(issue){
      if(issue.message==="unavailable" || !messages[issue.message])
        warn("접수 상태가 불확실합니다. 자동으로 재전송하지 않습니다. 새로고침으로 기존 기록을 확인하세요.");
      else error(issue);
    }
  }
}
el("new").onclick=()=>openLaunch(null);
el("reload").onclick=()=>load(selected);
el("history").onclick=()=>{el("summaries").innerHTML=totals(pairs);el("totals").showModal()};
el("close").onclick=()=>el("totals").close();
el("pairs").onchange=e=>{autoMockId=null;choose(e.target.value)};
for(const name of ["live","mock"])el(name).onclick=()=>{mode=name;el("consent").checked=false;prepare()};
el("consent").onchange=prepare;
el("cancel").onclick=()=>el("launch").close();
el("startForm").onsubmit=e=>{
  e.preventDefault();
  if(!el("start").disabled)return dispatch(continuing,mode);
};
el("result").onclick=e=>{
  const b=e.target.closest("button");
  if(!b)return;
  const {tab,focus,slot,turn}=b.dataset;
  if(tab){inspect.tab=tab;draw('[data-tab="'+tab+'"]')}
  else if(focus){inspect.focus=focus;inspect.picks={};draw('[data-focus="'+focus+'"]')}
  else if(slot){
    inspect.picks[slot]=Number(turn);
    draw('.rail button[data-slot="'+slot+'"][data-turn="'+turn+'"]');
  }
};
load();
