import {drawMap,stages} from "./codespace-map.mjs";

const el=id=>document.getElementById(id);
const phase={idle:"실행 대기",running:"실행 중",completed:"분석 완료",failed:"실행 중단"};
const agent={A:"A 안내형",B:"B 자율형"};
const store={idle:"저장 대기",pending:"저장 확인 중",verified:"저장 확인",failed:"저장 확인 실패"};
const history=el("history"), detail=el("detail");
const buttons=document.querySelectorAll("[data-agent]");
let current, index=0, part=0, following=true, replay=null, poll=null;
let revision=0, query=0, saved=false, submitting=false;
const last=()=>current.steps.length-1;
const controls=disabled=>buttons.forEach(b=>{b.disabled=disabled});

async function get(path,options) {
  const response=await fetch(path,{cache:"no-store", signal:AbortSignal.timeout(9000),...options});
  if(!response.ok)throw new Error(String(response.status));
  return response.json();
}
async function readDocument(){
  const token=++query;
  const row=current?.steps[index];
  if(!detail.open||!row)return;
  el("sdk").textContent=JSON.stringify(stages(row)[part].value,null,2)??"SDK 수집 대기";
  if(row.status!=="verified"){
    el("mongo").textContent="저장 확인 후 조회할 수 있습니다.";
    return;
  }
  el("mongo").textContent="조회 중…";
  try {
    const params=new URLSearchParams({trace_id:row.trace_id,span_id:row.span_id});
    const doc=await get("/api/document?"+params);
    if(token===query)el("mongo").textContent=JSON.stringify(doc,null,2);
  }catch{
    if(token===query)el("mongo").textContent="문서 조회 실패 · 접었다가 다시 열어 보세요.";
  }
}
function stop(){
  clearInterval(replay);
  replay=null;
  following=false;
}
function render(){
  const state=current, running=state.phase==="running";
  controls(submitting||running);
  el("phase").textContent=[saved?"기록":null,agent[state.agent],phase[state.phase],store[state.storage]].filter(Boolean).join(" · ");
  el("phase").className=running?"active":"";
  el("source").textContent=state.fixture?"고정 테스트 결과 사용 · pytest 미실행":"격리된 pytest 환경";
  el("source").className=state.fixture?"fixture":"";
  const row=state.steps[index];
  el("controls").hidden=detail.hidden=!row;
  el("back").disabled=index===0;
  el("next").disabled=index===last();
  el("play").textContent=running?(following?"화면 멈춤":"실시간 복귀"):replay?"일시 정지":"순서 재생";
  const firsts=new Map();
  state.steps.forEach((r,i)=>{
    const label=r.kind==="evaluation"?"평가":r.round+"차";
    if(!firsts.has(label))firsts.set(label,i);
  });
  const selected=row?.kind==="evaluation"?"평가":row?.round+"차";
  el("rounds").replaceChildren(...Array.from(firsts,([label,i])=>{
    const button=document.createElement("button");
    button.textContent=label;
    button.dataset.pick=i;
    button.setAttribute("aria-pressed",String(label===selected));
    return button;
  }));
  el("map").innerHTML=drawMap(state,index,part);
  readDocument();
}
function select(i,j=0){
  if(!current?.steps[i]||!stages(current.steps[i])[j])return;
  index=i; part=j;
  render();
}
function newest(){
  following=true;
  index=Math.max(0,last());
  part=0;
}
function play(){
  if(current.phase==="running"){
    if(following)stop(); else newest();
  }else if(replay){
    stop();
  }else{
    if(index===last()){index=0;part=0}
    replay=setInterval(()=>{
      if(index+1>=last())stop();
      select(index+1);
    },2000);
  }
  render();
}
function update(next){
  if(current?.run_id!==next.run_id){
    stop(); following=true;
    detail.open=false;
  }
  const redraw=current?.run_id!==next.run_id||current?.revision!==next.revision||current?.phase!==next.phase||current?.storage!==next.storage;
  current=next;
  if(following||index>last())newest();
  el("notice").textContent=next.error?"문제가 발생했습니다 · "+next.error:"";
  if(redraw)render();else controls(submitting||next.phase==="running");
}
async function listHistory(ticket){
  try {
    const data=await get("/api/history");
    if(ticket!==revision||saved)return;
    history.replaceChildren(new Option("현재 실행",""),...data.map(r=>
      new Option(`${agent[r.agent]} · ${phase[r.phase]} · ${r.run_id.slice(-7)}`,r.run_id)));
  }catch{
    if(ticket===revision)el("notice").textContent+=" 저장 기록 목록을 불러오지 못했습니다.";
  }
}
async function load(id="",start=null){
  clearTimeout(poll);
  const ticket=++revision;
  let wait=2000;
  if(start||id||saved){
    stop();detail.open=false;
    controls(true);
  }
  submitting=!!start;
  history.disabled=submitting;
  if(start){
    history.value="";
    el("notice").textContent="실행을 요청했습니다.";
  }
  saved=Boolean(id);
  try {
    const state=start?await get("/api/run",{
      method:"POST",headers:{"Content-Type":"application/json","X-Lab-Request":"run"},
      body:JSON.stringify({agent:start})
    }):await get(id?"/api/history/"+encodeURIComponent(id):"/api/state");
    if(ticket!==revision)return;
    const refreshList=!current||start||current.phase!==state.phase||current.run_id!==state.run_id;
    if(id||start||current?.run_id===state.run_id&&current?.phase!=="running"&&!current?.steps.length)following=true;
    submitting=false;
    update(state);
    wait=state.phase==="running"?400:2500;
    if(!id&&refreshList)listHistory(ticket);
  }catch(error){
    if(ticket!==revision)return;
    controls(true);
    const message=id?"이 기록을 불러오지 못했습니다. 현재 실행을 선택하세요.":
      start?(error.message==="409"?"이미 실행 중입니다. 상태를 확인합니다.":"접수 여부를 확인 중입니다. 자동으로 재실행하지 않습니다."):
        "연결이 끊겼습니다. 마지막 화면을 유지하고 다시 연결합니다.";
    el("notice").textContent=message;
    if(start)wait=400;
  }finally{
    if(ticket===revision){
      submitting=false;
      history.disabled=false;
      if(!saved)poll=setTimeout(()=>load(),wait);
    }
  }
}
history.addEventListener("change",()=>load(history.value));
buttons.forEach(b=>b.addEventListener("click",()=>load("",b.dataset.agent)));
document.addEventListener("click",event=>{
  const target=event.target.closest("button");
  if(!target||target.disabled||target.dataset.agent||!current)return;
  if(target.id==="play")return play();
  stop();
  if(target.id==="latest"){newest();render()}
  else if(target.id==="back")select(index-1);
  else if(target.id==="next")select(index+1);
  else if(target.dataset.pick!==undefined)select(Number(target.dataset.pick), Number(target.dataset.part??0));
});
detail.addEventListener("toggle",()=>{
  if(detail.open){stop();render()}
  else query++;
});
document.addEventListener("visibilitychange",()=>{
  if(document.hidden&&replay){stop();render()}
  if(!document.hidden&&!saved&&!submitting)load();
});
load();
