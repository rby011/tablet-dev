"use strict";
const token = document.querySelector("#token");
const save = document.querySelector("#save");
const message = document.querySelector("#message");
const reasons = {
  invalid_input: "GitHub 제한 토큰 전체를 붙여 넣어 주세요.",
  forbidden: "로그인 계정과 저장소 접근 권한을 확인하세요.",
  configuration: "tablet-dev의 분석 워크플로와 Actions 권한을 확인하세요.",
  expired: "유효하지 않거나 만료된 토큰입니다. 다시 발급해 주세요."
};
let csrf;
async function connect() {
  save.disabled = true;
  message.removeAttribute("data-error");
  message.textContent = "GitHub 계정과 워크플로 확인 중…";
  try {
    const body = JSON.stringify({token: token.value.trim()});
    token.value = "";
    const response = await fetch("/api/connect", {
      method:"POST", headers:{"Content-Type":"application/json","X-CSRF-Token":csrf},body
    });
    const data = await response.json();
    if (response.ok && data.connected) {
      location.replace("/");
      return;
    }
    message.textContent = reasons[data.error] || "GitHub 확인에 실패했습니다. 잠시 뒤 다시 시도하세요.";
  } catch {
    message.textContent = "연결 상태를 확인할 수 없습니다. 페이지를 새로고침하세요.";
  }
  message.setAttribute("data-error", "");
  save.disabled = false;
}
save.addEventListener("click",connect);
fetch("/api/session").then(r=>r.json()).then(s=>{
  if (!s.csrf) throw new Error();
  csrf = s.csrf;
  message.textContent = s.connected
    ? "현재 연결 만료일 " + new Date(s.expires).toLocaleString("ko-KR",{timeZone:"Asia/Seoul"}) + " KST"
    : "토큰을 등록하면 새 분석을 실행할 수 있습니다.";
  save.disabled = false;
}).catch(()=>{message.textContent="본인 계정으로 로그인 후 다시 열어 주세요."});
