// P08 · MongoDB 7.0, OTel v1 실습 전용. 이 파일을 불러오는 것만으로는 DB가 바뀌지 않는다.
// mongosh에서 load("aggregations.js") 후 db.spans.aggregate(agentLab.kpis)로 조회한다.
// Defaults produce the original v1.0 pipelines. Stage D supplies its own views and grade join.
function buildAgentLab(v11 = null) {
  const eq = (x,y) => ({$eq:[x,y]});
  const gt = (x,y) => ({$gt:[x,y]});
  const and = (...xs) => ({$and:xs});
  const or = (...xs) => ({$or:xs});
  const size = x => ({$size:x});
  const list = x => ({$ifNull:[x,[]]});
  const first = x => ({$arrayElemAt:[x,0]});
  const filter = (input,as,cond) => ({$filter:{input,as,cond}});
  const map = (input,as,value) => ({$map:{input,as,in:value}});
  const count = (input,as,cond) => size(filter(input,as,cond));
  const sum = (input,as,expr) => ({$sum:map(input,as,expr)});
  const has = x => ({$ne:[{$ifNull:[x,null]},null]});
  const ratio = (a,b) => ({$cond:[gt(b,0),{$round:[{$multiply:[100,{$divide:[a,b]}]},2]},null]});
  const ms = x => ({$divide:[x,1000000]});
  const whenReady = x => ({$cond:["$ready",x,null]});
  const meta = {"resource.service":"agent-lab","resource.schema_version":v11 ? "1.1.0" : "1.0.0",
                scope_name:"agent-lab.design"};

  // 하나의 루트에서 출발한다. 두 신호를 각각 배열로 가져오고 두 배열을 동시에 펼치지 않는다.
  const linked = [
    {$match:{...meta,"a.op":"invoke_agent",parent_span_id:null}},
    {$lookup:{from:v11 ? "spans_v11" : "spans",let:{tr:"$trace_id",rid:"$span_id"},
      pipeline:[
        {$match:{...meta,"a.op":{$in:["chat","execute_tool"]},
          $expr:and(eq("$trace_id","$$tr"),eq("$parent_span_id","$$rid"))}},
        {$sort:{start_ns:1,span_id:1}}
      ],as:"children"}},
    {$lookup:{from:v11 ? "logs_v11" : "logs",let:{tr:"$trace_id",run:"$a.run_id",fixture:"$a.source_fixture",revision:"$a.source_revision"},
      pipeline:[{$match:{...meta,event_name:{$in:["lab.evidence","lab.report"]},
        $expr:and(eq("$trace_id","$$tr"),eq("$a.run_id","$$run"),
                  eq("$a.source_fixture","$$fixture"),eq("$a.source_revision","$$revision"))}}],as:"records"}},
    {$set:{
      decisions:filter("$events","d",eq("$$d.name","decision")),
      reports:filter("$records","r",and(eq("$$r.event_name","lab.report"),eq("$$r.span_id","$span_id"))),
      modelSpans:filter("$children","s",eq("$$s.a.op","chat")),
      toolSpans:filter("$children","s",eq("$$s.a.op","execute_tool"))
    }},
    {$set:{
      report:first("$reports"),
      models:map("$modelSpans","m",{
        id:"$$m.span_id",round:"$$m.a.round",attempt:"$$m.a.attempt",
        start:"$$m.start_ns",end:"$$m.end_ns",attr:"$$m.a",status:"$$m.status_code",
        inputs:filter("$$m.events","i",eq("$$i.name","lab.input.ready")),
        choices:filter("$decisions","d",and(eq("$$m.a.round","$$d.a.round"),
                                               eq("$$m.a.attempt","$$d.a.attempt")))
      }),
      tools:map("$toolSpans","t",{
        id:"$$t.span_id",round:"$$t.a.round",attempt:"$$t.a.attempt",attr:"$$t.a",
        start:"$$t.start_ns",end:"$$t.end_ns",eid:"$$t.a.evidence_id",
        facts:filter("$records","l",and(eq("$$l.event_name","lab.evidence"),
          eq("$$l.span_id","$$t.span_id"),eq("$$l.a.evidence_id","$$t.a.evidence_id"),
          eq("$$l.a.tool_name","$$t.a.tool_name"),eq("$$l.a.round","$$t.a.round"),
          eq("$$l.a.attempt","$$t.a.attempt"),eq("$$l.a.execution_status","success"),
          eq("$$t.a.execution_status","success")))
      })
    }},
    {$set:{
      models:map("$models","m",{$mergeObjects:["$$m",{
        ids:list(first("$$m.inputs.a.evidence_ids")),action:first("$$m.choices.a.action")
      }]}),
      evidence:filter("$tools","t",has("$$t.eid"))
    }},
    {$set:{
      found:filter("$evidence","e",eq(size("$$e.facts"),1)),
      finalModels:filter("$models","m",and(eq("$$m.id","$report.body.model_span_id"),
        eq("$$m.round","$report.a.round"),eq("$$m.action","finish"),eq(size("$$m.choices"),1))),
      nextPairs:map("$evidence","e",{
        id:"$$e.eid",next:first(filter("$models","m",and(eq("$$m.round",{$add:["$$e.round",1]}),
                                                          eq("$$m.attempt",1))))
      }),
      edges:{$reduce:{input:"$models",initialValue:[],in:{$concatArrays:[
        "$$value",map("$$this.ids","id",{eid:"$$id",round:"$$this.round",
          attempt:"$$this.attempt",model_id:"$$this.id",start:"$$this.start"})
      ]}}}
    }},
    {$set:{
      finalIds:list(first("$finalModels.ids")),
      eligible:filter("$nextPairs","p",has("$$p.next.id")),
      missingEdges:count("$edges","edge",{$ne:[1,count("$found","e",and(
        eq("$$e.eid","$$edge.eid"),{$lt:["$$e.round","$$edge.round"]},{$lte:["$$e.end","$$edge.start"]}))]}),
      cited:{$setUnion:[map(list("$report.body.cited_sources"),"c",
        {eid:"$$c.evidence_id",lines:{$ifNull:["$$c.lines",null]}}),[]]}
    }},
    {$set:{
      citedInput:{$setIntersection:["$finalIds","$cited.eid"]},
      refs:map("$cited","c",{$let:{vars:{
        tool:first(filter("$found","e",eq("$$e.eid","$$c.eid")))
      },in:{$let:{vars:{f:first("$$tool.facts")},in:{
        eid:"$$c.eid",lines:"$$c.lines",tool_id:"$$tool.id",source_id:"$$f.body.source_id",
        source_lines:"$$f.body.lines",in_input:{$in:["$$c.eid","$finalIds"]},
        valid:and({$in:["$$c.eid","$finalIds"]},has("$$f.body.source_id"),
          or(eq("$$c.lines",null),and(eq(size(list("$$f.body.lines")),2),
            eq(size(list("$$c.lines")),2),
            {$lte:[first("$$f.body.lines"),first("$$c.lines")]},
            {$lte:[first("$$c.lines"),{$arrayElemAt:["$$c.lines",1]}]},
            {$lte:[{$arrayElemAt:["$$c.lines",1]},{$arrayElemAt:["$$f.body.lines",1]}]})))
      }}}}})
    }}
  ];

  const inputLinks = [...linked,{$unwind:"$edges"},
    {$project:{_id:0,trace_id:1,edge:"$edges",
      tool_id:first(map(filter("$found","t",eq("$$t.eid","$edges.eid")),"t","$$t.id"))}}];
  const citationLinks = [...linked,{$unwind:"$refs"},
    {$project:{_id:0,trace_id:1,root_id:"$span_id",model_id:"$report.body.model_span_id",ref:"$refs"}}];
  const rounds = [...linked,{$unwind:"$models"},
    {$project:{_id:0,trace_id:1,round:"$models.round",attempt:"$models.attempt",
      model_id:"$models.id",message_count:"$models.attr.message_count",input_ids:"$models.ids",
      action:"$models.action",tool_ids:map(filter("$tools","t",and(eq("$$t.round","$models.round"),
        eq("$models.action","tool"))),"t","$$t.id")}}];
  // K24와 K26은 리뷰 대기시간 과제에만 적용한다. 근거가 없으면 불일치 여부도 미확인이다.
  const factsFor = (id,tool) => ({$let:{vars:{t:first(filter("$found","e",
    v11 ? eq("$$e.attr.tool_name",tool) : and(eq("$$e.eid",id),eq("$$e.attr.tool_name",tool))))},in:first("$$t.facts.body.facts")}});
  const caseFields = [
    {$set:{reviewCase:v11 ? v11.reviewCase : eq("$a.source_fixture","llm-memory-requests.json"),
      testFact:factsFor("E01","run_test"),timeFact:factsFor("E02","read_file"),
      specFact:factsFor("E03","read_spec"),codeFact:factsFor("E04","search_code")}}
  ];
  const kpis = [...linked,...caseFields,
    {$set:{
      expectedLogs:{$add:[size("$evidence"),{$cond:[eq("$a.phase","completed"),1,0]}]},
      linkedLogs:{$add:[size("$found"),size("$reports")]},
      nModel:size("$models"),nTool:size("$tools"),
      retries:count("$children","s",gt("$$s.a.attempt",1)),
      invalidChoices:count("$models","m",and(eq("$$m.action","tool"),{$ne:[1,
        count("$tools","t",and(eq("$$m.round","$$t.round"),eq("$$t.attempt",1)))]})),
      modelErrors:count("$models","m",eq("$$m.status",2)),
      toolOK:count("$tools","t",eq("$$t.attr.execution_status","success")),
      testOutcomes:count("$tools","t",{$in:["$$t.attr.test_status",["passed","failed"]]}),
      testFailures:count("$tools","t",eq("$$t.attr.test_status","failed")),
      toolChoices:count("$models","m",eq("$$m.action","tool")),
      finishes:count("$models","m",eq("$$m.action","finish")),
      reflected:count("$eligible","p",{$in:["$$p.id","$$p.next.ids"]}),
      validRefs:count("$refs","r",eq("$$r.valid",true)),
      modelNs:sum("$models","m",{$subtract:["$$m.end","$$m.start"]}),
      toolNs:sum("$tools","t",{$subtract:["$$t.end","$$t.start"]}),
      rootNs:{$subtract:["$end_ns","$start_ns"]},
      // 시작순으로 정렬된 직계 자식의 구간 합집합. 대기와 나머지 구간을 분리한다.
      covered:{$reduce:{input:"$children",initialValue:{end:"$start_ns",ns:0},in:{
        end:{$max:["$$value.end","$$this.end_ns"]},
        ns:{$add:["$$value.ns",{$max:[0,{$subtract:["$$this.end_ns",
          {$max:["$$value.end","$$this.start_ns"]}]}]}]}
      }}},
      knownCache:filter("$models","m",and(has("$$m.attr.input_tokens"),has("$$m.attr.cache_read_tokens"))),
      knownInput:filter("$models","m",has("$$m.attr.input_tokens")),
      knownOutput:filter("$models","m",has("$$m.attr.output_tokens")),
      pairedUsage:count("$models","m",and(has("$$m.attr.input_tokens"),has("$$m.attr.output_tokens")))
    }},
    // 지연 도착을 위해 보류 행도 저장한다. 필드 타입·허용값 검증은 수신 단계의 책임이다.
    {$set:{ready:and(
      eq("$nModel","$a.model_attempts"),eq("$nTool","$a.tool_attempts"),eq("$retries","$a.retry_count"),
      eq("$linkedLogs","$expectedLogs"),eq(size("$records"),"$expectedLogs"),
      eq(size("$reports"),{$cond:[eq("$a.phase","completed"),1,0]}),
      eq(size("$finalModels"),size("$reports")),eq("$finishes",size("$reports")),
      eq("$missingEdges",0),eq(size("$decisions"),{$add:["$finishes","$toolChoices"]}),
      eq(size({$setUnion:["$evidence.eid",[]]}),size("$evidence")),
      eq(size({$setUnion:[map("$models","m",["$$m.round","$$m.attempt"]),[]]}),"$nModel"),
      eq(count("$models","m",and(eq(size("$$m.inputs"),1),
        {$isArray:first("$$m.inputs.a.evidence_ids")},{$lte:[size("$$m.choices"),1]},
        eq(size("$$m.ids"),size({$setUnion:["$$m.ids",[]]})))), "$nModel"),
      eq(count("$children","s",and({$gte:["$$s.start_ns","$start_ns"]},
        {$lte:["$$s.end_ns","$end_ns"]})), size("$children")),
      or(and(eq("$a.phase","failed"),eq("$status_code",2)),
        and(eq("$a.phase","completed"),eq("$a.stop_reason","stop"),eq("$status_code",0),
        eq("$invalidChoices",0),
        eq("$toolChoices",count("$tools","t",eq("$$t.attempt",1))),
        eq(size({$setUnion:["$models.round",[]]}),size("$decisions"))))
    )}},
    {$set:{live:and("$ready",eq("$a.mode","live"),v11 ? true : eq("$a.synthetic",false))}},
    ...(v11 ? v11.stages : []),
    {$project:{
      ...(v11 ? v11.fields : {}),
      _id:"$_id",trace_id:1,root_id:"$span_id",run_id:"$a.run_id",mode:"$a.mode",synthetic:"$a.synthetic",
      phase:"$a.phase",stop_reason:"$a.stop_reason",schema_version:"$resource.schema_version",
      service:"$resource.service",ended_ns:"$end_ns",ready:1,
      linked_logs:"$linkedLogs",expected_logs:"$expectedLogs",missing_input_links:"$missingEdges",
      log_link_pct:{$cond:[eq("$nTool","$a.tool_attempts"),ratio("$linkedLogs","$expectedLogs"),null]},
      observed_models:"$nModel",observed_tools:"$nTool",external_requests:"$a.external_requests",
      measures:whenReady({
        rounds:size({$setUnion:["$models.round",[]]}),models:"$nModel",tools:"$nTool",
        messages:{$sum:"$models.attr.message_count"},mean_messages:{$avg:"$models.attr.message_count"},
        input_links:size("$edges"),decisions:size("$decisions"),tool_choices:"$toolChoices",
        retries:"$retries",model_errors:"$modelErrors",tool_success:"$toolOK",
        failed_tests:"$testFailures",tests:"$testOutcomes",
        total_ms:ms("$rootNs"),model_ms:ms("$modelNs"),tool_ms:ms("$toolNs"),
        other_ms:ms({$subtract:["$rootNs","$covered.ns"]}),
        next_used:"$reflected",next_eligible:size("$eligible"),
        final_inputs:size("$finalIds"),cited_inputs:size("$citedInput"),
        valid_refs:"$validRefs",citations:size("$cited"),
        next_pct:ratio("$reflected",size("$eligible")),
        citation_pct:ratio(size("$citedInput"),size("$finalIds")),
        reference_pct:ratio("$validRefs",size("$cited")),
        model_error_pct:ratio("$modelErrors","$nModel"),
        tool_success_pct:ratio("$toolOK","$nTool"),test_failure_pct:ratio("$testFailures","$testOutcomes"),
        retry_pct:ratio("$retries",size("$children")),tool_choice_pct:ratio("$toolChoices",size("$decisions")),
        input_tokens:{$cond:[and("$live",gt(size("$knownInput"),0)),{$sum:"$knownInput.attr.input_tokens"},null]},
        output_tokens:{$cond:[and("$live",gt(size("$knownOutput"),0)),{$sum:"$knownOutput.attr.output_tokens"},null]},
        usage_coverage_pct:{$cond:["$live",ratio("$pairedUsage","$nModel"),null]},
        paired_input_tokens:{$cond:[and("$live",gt(size("$knownCache"),0)),
          {$sum:"$knownCache.attr.input_tokens"},null]},
        paired_cache_read_tokens:{$cond:[and("$live",gt(size("$knownCache"),0)),
          {$sum:"$knownCache.attr.cache_read_tokens"},null]},
        cache_sample_count:{$cond:["$live",size("$knownCache"),null]},
        cache_read_pct:{$cond:["$live",ratio({$sum:"$knownCache.attr.cache_read_tokens"},
                                            {$sum:"$knownCache.attr.input_tokens"}),null]},
        diagnosis:"$report.body.diagnosis_code",suggestion:"$report.body.suggestion_code",
        evaluation_at_report:"$report.body.evaluation_status",
        test_gap_minutes:{$cond:[and("$reviewCase",has("$testFact.expected_minutes"),has("$testFact.actual_minutes")),
          {$subtract:["$testFact.expected_minutes","$testFact.actual_minutes"]},null]},
        rule_mismatch:{$cond:[and("$reviewCase",has("$testFact"),has("$timeFact"),has("$specFact.exclude_bot"),
          has("$codeFact.aggregation"),has("$codeFact.reviewer_filter_before_min")),
          and(eq("$specFact.exclude_bot",true),eq("$codeFact.aggregation","min"),
              eq("$codeFact.reviewer_filter_before_min",false)),null]}
      })
    }}
  ];
  // 단일 작업자가 실행별로 순차 갱신한다. 읽기 원본과 적재 대상은 서로 다른 컬렉션이다.
  const materialize = [...kpis,{$merge:{into:"run_kpis",on:"_id",whenMatched:"replace",whenNotMatched:"insert"}}];
  // 라운드나 도구 횟수와 무관하게 run_kpis에서 실행당 한 번만 집계한다.
  const summary = [
    {$match:{ready:true}},
    {$group:{
      _id:{service:"$service",version:"$schema_version",mode:"$mode",synthetic:"$synthetic"},
      runs:{$sum:1},completed:{$sum:{$cond:[eq("$phase","completed"),1,0]}},
      cited:{$sum:"$measures.cited_inputs"},inputs:{$sum:"$measures.final_inputs"},
      valid:{$sum:"$measures.valid_refs"},citations:{$sum:"$measures.citations"},
      paired_read:{$sum:"$measures.paired_cache_read_tokens"},
      paired_input:{$sum:"$measures.paired_input_tokens"}
    }},
    {$set:{completion_pct:ratio("$completed","$runs"),citation_pct:ratio("$cited","$inputs"),
           reference_pct:ratio("$valid","$citations"),cache_read_pct:ratio("$paired_read","$paired_input")}},
    {$unset:["paired_read","paired_input"]}
  ];
  return {rounds,inputLinks,citationLinks,kpis,materialize,summary};
}
globalThis.agentLab = buildAgentLab();
if (typeof module !== "undefined") module.exports = buildAgentLab;
