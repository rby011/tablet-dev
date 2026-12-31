import {evidenceItems} from "./learn-model.mjs";

const field=(label,value,note)=>({label,value,note});
const pair=(input,output)=>({input,output});
const nameOf=span=>span?.attributes["gen_ai.tool.name"];
const attemptOf=span=>span.attributes["lab.attempt"];
const ids=xs=>!xs.length?"근거 없음":xs.length>4?xs.slice(0,3).join(" ")+" 외 "+(xs.length-3)+"건":xs.join(" ");
const messages=r=>"메시지 "+r.messages+"개 · "+ids(r.before);
const citationIds=report=>report.body.cited_sources.map(c=>c.evidence_id);
const covered=(item,lo,hi)=>item.lines?.[0]<=lo&&item.lines[1]>=hi;

// The guided tool registry fixes these targets. They are not captured arguments.
const targets={run_test:"test_review_wait_time",read_file:"test_review.py",
  read_spec:"review_wait_time",search_code:"def calculate_review_time"};

function factsFor(item){
  const f=item.facts;
  if(item.kind==="test")return "기대 "+f.expected_minutes+"분 · 실제 "+f.actual_minutes+"분";
  if(f.first_human_only&&f.exclude_bot)return "첫 사람 리뷰까지 계산 · Bot 제외";
  if(f.created_at)return "생성 "+f.created_at+" · Bot "+f.first_bot_at+" · 사람 "+f.first_human_at;
  if(f.aggregation==="min"&&f.reviewer_filter_before_min===false)return "사람 구분 없이 가장 이른 리뷰 선택";
  // Autonomous file logs carry line ranges, not the text of those lines.
  if(item.source==="review_wait_time.json"&&covered(item,3,3))return "원본 해설 · 첫 사람 리뷰까지 계산, Bot 제외";
  if(item.source==="review.py"&&covered(item,9,12))return "원본 해설 · 구분 없이 첫 리뷰 선택";
  if(item.source==="test_review.py"&&covered(item,16,19))return "원본 해설 · Bot 10:03, 사람 10:30";
  return "해당 범위의 원문은 기록하지 않음";
}

function toolOutput(row){
  const items=evidenceItems(row.result);
  if(!items.length){
    const outcome=row.result.body.outcome;
    const value={list:"파일 목록",empty:"검색 결과 없음",invalid:"잘못된 입력"}[outcome];
    return field("도구 결과",value,outcome+" · 새 근거 ID 없음");
  }
  if(items.length>1)return field("도구 결과",ids(row.added),
    "검색 결과 "+items.length+"건 기록"+(row.result.body.truncated?" · 일부 생략":""));
  const item=items[0];
  const range=item.lines?" "+[...new Set(item.lines)].join("–")+"행":"";
  return field("도구 결과",item.id+" · "+item.source+range,factsFor(item));
}

function reportOutput(report){
  const body=report.body;
  const diagnosis={
    bot_review_included:"Bot 리뷰가 계산에 포함됨",
    insufficient_evidence:"근거 부족",other:"기타 원인",unknown:"진단 분류 보류"
  }[body.diagnosis_code];
  const note=body.suggestion_code==="filter_humans_before_min"?"사람 리뷰만 추린 뒤 첫 시각 선택":
    body.suggestion_code==="request_more_evidence"?"추가 근거 요청":
      body.suggestion_code==="unknown"?"수정안 분류 보류":"기타 수정안";
  return field(body.classifier_version?"보고서 분류":"최종 보고",diagnosis,note);
}

export function ioFor(t,i,s){
  const row=t.rounds[i],next=t.rounds[i+1],root=t.root.attributes;
  const action=row.decision?.attributes["lab.action"];
  const name=nameOf(row.tool);
  const status=root["lab.stop_reason"];
  if(s.key==="flow"){
    const report=t.rounds.at(-1).report;
    return pair(field("실습 과제","PR 리뷰 대기시간 분석","실습 코드의 질문 요약"),
      report?reportOutput(report):field("실행 중단",status,"최종 보고서 없음"));
  }
  if(s.key==="memory"){
    const prev=t.rounds[i-1];
    const input=row.attempt>1?field("다시 준비",row.round+"차 입력 재사용","메시지 수와 근거 ID 유지"):
      row.messages===2?field("시작 데이터","개발자 지침 + 사용자 질문","실습 코드 기준 · 리뷰 대기시간 분석"):
        field("이전 결과",nameOf(prev?.tool)+" 응답",prev.added.length?"새 근거 "+ids(prev.added):"새 근거 ID 없음");
    return pair(input,field("LLM 입력",messages(row),"도구 정의는 메시지와 별도로 전달"));
  }
  if(s.key==="model"){
    const model=row.model.attributes;
    const input=field("모델 요청",messages(row),model["gen_ai.request.model"]+" · 시도 "+row.attempt);
    if(row.model.status_code===2)return pair(input,field("모델 오류",model["error.type"],
      next?.round===row.round?"같은 차수에서 재시도":"실행 중단"));
    const reason=model["gen_ai.response.finish_reasons"]?.[0];
    const value=reason==="tool_calls"?(name?name+" 요청":"도구 호출 요청"):
      reason==="stop"?"답변 반환":"응답 처리 중단";
    return pair(input,field("모델 응답",value,"종료 사유 · "+(reason??"미수집")));
  }
  if(s.key==="decision"){
    const finish=action==="finish";
    return pair(field("검증한 응답",finish?"최종 답변":"도구 호출 요청",row.round+"차 모델 · 시도 "+row.attempt),
      field("선택한 행동",finish?"조사 종료":name?name+" 실행":"도구 실행 선택",
        finish?(row.report?"finish · 보고서 기록":"finish · 보고서 미기록"):
          name?"tool · 도구에 요청 전달":"tool · 실행 기록 없음"));
  }
  if(s.key==="tool"){
    const tool=s.obj, fn=nameOf(tool), guided=t.root.scope_name==="agent-lab.design";
    const input=field("도구 호출",fn+" · 시도 "+attemptOf(tool),
      guided?"등록 대상 · "+targets[fn]:"호출 인자 원문은 미저장");
    return pair(input,tool.status_code===2?
      field("실행 오류",tool.attributes["error.type"],tool===row.tool?"실행 중단":"도구 재시도"):
      toolOutput(row));
  }
  if(row.report)return pair(field("인용 근거",ids(citationIds(row.report)),row.round+"차 모델이 작성한 보고서"),
    reportOutput(row.report));
  const result=toolOutput(row);
  if(next)return pair(result,field(next.round+"차 LLM 입력",messages(next),
    "호출 요청과 도구 응답 추가 · "+row.messages+"개에서 "+next.messages+"개"));
  return pair(result,field("마지막 상태","메시지 "+row.nextMessages+"개",
    row.nextMessages===row.messages+2?"결과 반영 후 중단 · 다음 호출 없음":"결과 반영 전 중단 · 다음 호출 없음"));
}
