import {timeline} from "./learn-model.mjs";
import {mapView, stages, roundLabel, icon, esc} from "./learn-view.mjs";

const el=id=>document.getElementById(id);
const initial=new URLSearchParams(location.search);
const labels={A:"A 안내형",B:"B 자율형"};
let lane=initial.get("lane")==="local"?"local":"hosted";
let agent=initial.get("agent")==="B"?"B":"A";
let records=[],selected=0,idx=0,step=0,timer=null;
const current=()=>records[selected][agent];
const parts=()=>stages(current().root,current().rounds[idx]);
const date=new Intl.DateTimeFormat("ko-KR",{timeZone:"Asia/Seoul",month:"numeric",day:"numeric",hourCycle:"h23",hour:"2-digit",minute:"2-digit",second:"2-digit"});
const button=(key,value,selected,html)=>`<button data-${key}="${value}" aria-pressed="${selected}">${html}</button>`;
const last=()=>idx===current().rounds.length-1&&step===parts().length-1;

function chooseRound(n,part) {
  idx=n;
  step=part??(parts().length-1);
}
function chooseAgent(v,round){
  agent=records[selected][v].rounds.length?v:v==="A"?"B":"A";
  const rows=current().rounds;
  const n=round ? rows.findIndex(r=>r.round===round) : rows.findIndex(r=>roundLabel(r)==="사양 조회");
  chooseRound(Math.max(0,n));
}
const playLabel=playing=>icon(playing?"pause":"play",16)+(playing?"일시 정지":"순서 재생");
function draw(focus=null) {
  const screen=el("screen");
  el("picker").hidden=!records.length;
  if(!records.length){
    screen.textContent="표시할 수 있는 실행 기록이 없습니다.";
    return;
  }
  const open=[...screen.querySelectorAll("details[id][open]")].map(item=>item.id);
  const pair=records[selected], t=current();
  el("variants").innerHTML=Object.entries(labels).map(([v,name])=>pair[v].rounds.length?
    button("variant",v,v===agent,name):`<button disabled>${name} · 기록 없음</button>`).join("");
  const playing=timer!==null;
  const warning=t.root.attributes["lab.phase"]==="failed"?
    `<p class="stopped">실행이 중단되어 남은 기록까지만 표시합니다. 중단 사유 · ${esc(t.root.attributes["lab.stop_reason"])}</p>`:"";
  const rounds=t.rounds.map((r,n)=>{
    const retry=[r.attempt>1?"모델":"",r.tools.length>1?"도구":""].filter(Boolean).join("·");
    const label=r.round+"차"+(retry?" "+retry+" 재시도":"");
    return button("round",n,n===idx,`<span>${label}</span>${esc(roundLabel(r))}`);
  }).join("");
  screen.innerHTML=warning+`<section class="round-line" aria-label="모델 호출과 재생">
    <div class="player">
      <button data-move="first" aria-label="첫 동작으로" title="첫 동작으로">처음</button>
      <button data-move="back" ${step===-1||(!idx&&!step)?"disabled":""}>이전</button>
      <button class="play" data-play="toggle">${playLabel(playing)}</button>
      <button data-move="next" ${last()?"disabled":""}>다음</button>
    </div>
    <div class="rounds">${rounds}</div></section>`+mapView(t,idx,step,{lane,example:pair.example});
  for(const id of open)if(el(id))el(id).open=true;
  const wrap=screen.querySelector(".rounds"), item=wrap.children[idx];
  wrap.scrollLeft=Math.max(0,item.offsetLeft-(wrap.clientWidth-item.offsetWidth)/2);
  if(focus)document.querySelector(focus)?.focus({preventScroll:true});
}
function pause(){
  clearInterval(timer);
  timer=null;
}
function move(direction){
  if(direction==="first")chooseRound(0,0);
  else if(direction==="back"){
    if(step>0)step--;
    else if(idx>0)chooseRound(idx-1);
  }else if(step+1<parts().length)step++;
  else if(idx+1<current().rounds.length)chooseRound(idx+1,0);
}
function play(){
  if(last())chooseRound(0,0);
  timer=setInterval(()=>{
    move("next");
    if(last())pause();
    draw(document.activeElement?.matches("[data-play]")?"[data-play]":null);
  },3700);
}
document.addEventListener("visibilitychange",()=>{
  if(document.hidden&&timer!==null){pause();draw()}
});
document.addEventListener("click",e=>{
  if(timer!==null && e.target.closest("summary")){
    pause();
    el("screen").querySelector("[data-play]").innerHTML=playLabel(false);
    return;
  }
  const b=e.target.closest("button");
  if(!b||b.disabled)return;
  const {lane:which,variant,round,step:k,tree,origin,play:toggle,move:direction,jump,part}=b.dataset;
  const playing=timer!==null;
  pause();
  let focus;
  if(which){lane=which;focus=`[data-lane="${lane}"]`}
  else if(variant){chooseAgent(variant);focus=`[data-variant="${agent}"]`}
  else if(round!==undefined){
    const target=Number(round);
    if(b.classList.contains("next-call"))chooseRound(target,0);
    else if(target!==idx){
      const key=parts()[step]?.key;
      chooseRound(target);
      const same=parts().findLastIndex(n=>n.key===key);
      if(same>=0)step=same;
    }
    focus=`.rounds [data-round="${idx}"]`;
  }
  else if(k!==undefined){step=Number(k);focus=`[data-step="${step}"]`}
  else if(tree!==undefined){step=Number(tree);focus=`[data-tree="${step}"]`}
  else if(origin!==undefined){chooseRound(Number(origin));focus=`[data-step="${step}"]`}
  else if(jump!==undefined){chooseRound(Number(jump),Number(part));focus=`[data-step="${step}"]`}
  else if(direction){move(direction);focus=`[data-move="${direction}"]`}
  else if(toggle){if(!playing)play();focus="[data-play]"}
  draw(focus);
  if(origin!==undefined||jump!==undefined||b.classList.contains("next-call")){
    el("screen").scrollIntoView({block:"start"});
  }
});
el("records").addEventListener("change",e=>{
  pause();selected=Number(e.target.value);chooseAgent(agent);draw();
});
async function read(url) {
  const res=await fetch(url,{cache:"no-store",signal:AbortSignal.timeout(12000)});
  if(!res.ok)throw new Error("unavailable");
  return res.json();
}
async function load(){
  const [pairs,mock]=await Promise.allSettled([read("/api/pairs?detail=1"),read("/compare-example.json")]);
  function add(label,a,b,live,example=false){
    const A=timeline(a,"A"), B=timeline(b,"B");
    if(A.rounds.length||B.rounds.length)records.push({label,A,B,live,example});
  }
  for(const p of pairs.value?.pairs??[]){
    if(!Number.isFinite(p.started))continue;
    const failed=[p.a,p.b].some(slot=>slot?.record?.state?.phase==="failed");
    add((p.mode==="live"?"Live":"Mock")+" · "+date.format(p.started)+" KST"+(failed?" · 중단 포함":""),p.a?.record,p.b?.record,p.mode==="live");
  }
  if(mock.value)add("내장 예시 · Mock",mock.value[0],mock.value[1],false,true);
  if(pairs.status==="rejected") el("notice").textContent="저장된 비교 기록에 연결할 수 없어 내장 예시를 표시합니다.";
  if(records.length){
    const n=records.findIndex(p=>p.live&&p[agent].rounds.length);
    selected=n>=0?n:0;
    el("records").replaceChildren(...records.map((p,i)=>new Option(p.label,String(i),i===selected,i===selected)));
    chooseAgent(agent,Number(initial.get("round")));
  }
  draw();
  const deep={data:"raw",system:"systems"}[initial.get("view")];
  if(typeof deep==="string"&&el(deep)){
    el(deep).open=true;
    if(deep==="systems")el(deep).scrollIntoView({block:"start"});
  }
}
load().catch(()=>{el("screen").textContent="기록을 읽지 못했습니다. 페이지를 새로고침해 주세요."});
