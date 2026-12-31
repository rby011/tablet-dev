import {drawMap,stages} from "./codespace-map.mjs";

const el=id=>document.getElementById(id);
const phase={idle:"실행 대기",running:"실행 중",completed:"분석 완료",failed:"실행 중단"};
const agent={A:"A 안내형",B:"B 자율형"};
const store={idle:"저장 대기",pending:"저장 확인 중",verified:"저장 확인",failed:"저장 확인 실패"};
const history=el("history"), detail=el("detail");
const buttons=document.querySelectorAll("[data-agent]");
let current, index=0, part=0, following=true, replay=null, poll=null;
let revision=0, query=0, saved=false, submitting=false, refusal="";
const last=()=>current.steps.length-1;
const mode=el("mode");
mode.value="mock";
const modelName=m=>m==="live"?"OpenAI Live":"Mock";
const liveEnabled=()=>current?.live_available===true&&typeof current.nonce==="string"&&!!current.nonce;
function controls(disabled){
  buttons.forEach(b=>{b.disabled=disabled});
  mode.disabled=disabled;
  el("live").disabled=!liveEnabled()||saved;
  if(disabled||!liveEnabled())mode.value="mock";
  const paid=mode.value==="live";
  el("mode-note").className=paid?"fixture":"";
  el("mode-note").textContent=disabled?"":paid?
    "다음 실행은 OpenAI API 사용료가 발생합니다. 실행할 때마다 동의를 받습니다.":
    !liveEnabled()?"Live 사용 시 개인 Codespaces 비밀값 TABLET_DEV_OPENAI_API_KEY를 tablet-dev에만 허용하고 Codespace를 다시 시작하세요.":"";
}
mode.addEventListener("change",()=>controls(mode.disabled));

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
    const params=new URLSearchParams({run_id:current.run_id,trace_id:row.trace_id,span_id:row.span_id});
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
  controls(saved||submitting||running);
  el("phase").textContent=[saved?"기록":null,agent[state.agent],phase[state.phase],store[state.storage]].filter(Boolean).join(" · ");
  el("phase").className=running?"active":"";
  el("source").textContent=state.fixture?"빌드 시 격리 실행한 pytest 결과 재사용":"격리된 pytest 환경";
  el("source").className=state.fixture?"fixture":"";
  el("model").textContent=state.phase==="idle"?"Mock은 A·B 모두 고정 응답을 사용합니다.":state.mode==="live"?"OpenAI Live · gpt-5.4-mini · 유료":
    "A·B 모두 고정 응답을 쓰는 Mock 모델 · API 비용 없음 · 학습용 속도";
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
function update(next,force){
  if(current?.run_id!==next.run_id){
    stop(); following=true;
    detail.open=false;
  }
  const redraw=current?.run_id!==next.run_id||current?.revision!==next.revision||current?.phase!==next.phase||current?.storage!==next.storage;
  current=next;
  if(following||index>last())newest();
  el("notice").textContent=refusal?refusal:next.error?"문제가 발생했습니다 · "+next.error:saved?"저장된 기록입니다. 새 실행은 목록에서 ‘현재 실행’을 선택하세요.":"";
  if(force||redraw)render();else controls(saved||submitting||next.phase==="running");
}
async function listHistory(ticket){
  try {
    const data=await get("/api/history");
    if(ticket!==revision||saved)return;
    history.replaceChildren(new Option("현재 실행",""),...data.map(r=>
      new Option(`${agent[r.agent]} · ${modelName(r.mode)} · ${phase[r.phase]} · ${r.run_id.slice(-7)}`,r.run_id)));
  }catch{
    if(ticket===revision)el("notice").textContent+=" 저장 기록 목록을 불러오지 못했습니다.";
  }
}
async function load(id="",start=null){
  if(start&&(saved||submitting||current?.phase==="running"||history.value))return;
  const payload={agent:start};
  if(start&&mode.value==="live"){
    if(!liveEnabled())return;
    const warning=current.fixture?"\n빌드 시 격리 실행한 pytest 결과를 재사용합니다.":"";
    const question=`${agent[start]} 에이전트 1회를 실행할까요?\n합성 과제 review-wait-v1의 입력과 도구 결과를 OpenAI에 보냅니다. gpt-5.4-mini를 최대 10회 호출하며 사용량에 따라 API 비용이 발생합니다. 이 Codespace에서 한국 시간 하루 최대 5회 실행할 수 있습니다.${warning}`;
    if(!window.confirm(question))return;
    Object.assign(payload,{mode:"live",consent:true,nonce:current.nonce});
    mode.value="mock";
  }
  clearTimeout(poll);
  const ticket=++revision;
  let wait=2000;
  const switchView=Boolean(start||id||saved);
  if(switchView){
    refusal="";
    stop();detail.open=false;
    controls(true);
  }
  submitting=switchView;
  history.disabled=submitting;
  if(start){
    history.value="";
    el("notice").textContent="실행을 요청했습니다.";
  }
  saved=Boolean(id);
  try {
    const state=start?await get("/api/run",{
      method:"POST",headers:{"Content-Type":"application/json","X-Lab-Request":"run"},
      redirect:"error",body:JSON.stringify(payload)
    }):await get(id?"/api/history/"+encodeURIComponent(id):"/api/state");
    if(ticket!==revision)return;
    const refreshList=!current||start||current.phase!==state.phase||current.run_id!==state.run_id;
    if(switchView)following=true;
    submitting=false;
    update(state,switchView);
    wait=state.phase==="running"?400:2500;
    if(!id&&(refreshList||switchView))listHistory(ticket);
  }catch(error){
    if(ticket!==revision)return;
    controls(true);
    if(start&&error.message==="429")refusal="이 Codespace의 Live 실행 한도에 도달했습니다. 한국 시간 기준 하루 5회까지 가능합니다.";
    if(start&&error.message==="403")refusal="실행 요청이 승인되지 않았습니다. 현재 상태를 확인하고 다시 동의해 주세요.";
    const message=refusal?refusal:id?"이 기록을 불러오지 못했습니다. 현재 실행을 선택하세요.":
      start?(error.message==="409"?"접수 상태가 변경되었습니다. 현재 실행을 확인합니다.":"접수 여부를 확인 중입니다. 자동으로 재실행하지 않습니다."):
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
