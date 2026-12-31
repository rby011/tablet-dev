// v1.1 only. The four views isolate scope and schema before any lookups.
// Analyze one root at a time. A grade can never multiply a model or tool row.
const buildAgentLab = require("../../examples/review-wait/mongo/aggregations.js")
const response = require("../../schema/diagnosis-v1.json").properties

const eq = (x, y) => ({$eq: [x, y]})
const and = (...xs) => ({$and: xs})
const or = (...xs) => ({$or: xs})
const size = x => ({$size: x})
const first = x => ({$arrayElemAt: [x, 0]})
const bit = cond => ({$cond: [cond, 1, 0]})
const present = x => ({$ne: [{$ifNull: [x, null]}, null]})
const ratio = (n, d) => ({$cond: [
  {$gt: [d, 0]}, {$round: [{$multiply: [100, {$divide: [n, d]}]}, 2]}, null
]})

// Collapse evaluation attempts for exactly one rule before joining to the analysis.
// A missing counterpart, bad link or inconsistent score blocks the verdict.
// An actual evaluation error is not a score and may be followed by one valid attempt.
function evaluations(rule) {
  const validScore = and(
    eq("$span.status_code", 0), eq("$severity_number", 9),
    {$not: [present("$a.error_type")]}, eq({$type: "$a.score_value"}, "double"),
    or(and(eq("$a.score_label", "correct"), eq("$a.score_value", 1)),
       and(eq("$a.score_label", "incorrect"), eq("$a.score_value", 0)))
  )
  const error = and(
    eq("$span.status_code", 2), eq("$severity_number", 17),
    eq("$span.a.error_type", "evaluation_error"), eq("$a.error_type", "evaluation_error"),
    {$not: [present("$a.score_label")]}, {$not: [present("$a.score_value")]}
  )
  return {$lookup: {
    from: "eval_logs_v11",
    let: {
      run: "$a.run_id", analysis: "$trace_id", model: "$report.body.model_span_id",
      fixture: "$a.source_fixture", revision: "$a.source_revision",
      response: first("$finalModels.attr.response_id")
    },
    pipeline: [
      {$match: {event_name: "gen_ai.evaluation.result", "a.evaluation_name": rule,
                $expr: eq("$a.run_id", "$$run")}},
      {$lookup: {
        from: "eval_spans_v11", let: {tr: "$trace_id", id: "$span_id"},
        pipeline: [{$match: {name: "lab.evaluate", parent_span_id: null,
          $expr: and(eq("$trace_id", "$$tr"), eq("$span_id", "$$id"))}}],
        as: "matches"
      }},
      {$set: {span: first("$matches")}},
      {$project: {
        _id: 0, label: "$a.score_label", scored: validScore,
        valid: and(
          eq(size("$matches"), 1), {$ne: ["$trace_id", "$$analysis"]},
          eq("$a.eval_model_span_id", "$$model"),
          eq("$a.source_fixture", "$$fixture"), eq("$a.source_revision", "$$revision"),
          or({$not: [present("$a.response_id")]}, {$not: [present("$$response")]},
             eq("$a.response_id", "$$response")),
          or(validScore, error)
        )
      }}
    ],
    as: "grades"
  }}
}

// Serial Mock requests must include each earlier successful result exactly once.
// Derive the expected list from the observed tools, not a fixed five-turn script.
const completeInputs = {$allElementsTrue: [{$map: {
  input: "$models", as: "m", in: and(
    eq("$$m.attr.message_count", {$multiply: [2, "$$m.round"]}),
    eq("$$m.ids", {$map: {
      input: {$filter: {input: "$found", as: "e", cond: {$lt: ["$$e.round", "$$m.round"]}}},
      as: "prior", in: "$$prior.eid"
    }})
  )
}}]}

// A linked log may be missing part of its payload. Require the same shape as
// the evaluator, without making "correct" values a precondition for grading.
const every = (input, as, condition) => ({$allElementsTrue: [{$map: {input, as, in: condition}}]})
function completeReport(shapes) {
  const types = {int: "long", str: "string", bool: "bool"}
  const facts = "$$log.body.facts"
  const keys = {$objectToArray: {$cond: [eq({$type: facts}, "object"), facts, {}]}}
  const validTools = Object.entries(shapes).map(([name, [source, lines, fields]]) => and(
    eq("$$tool.attr.tool_name", name), eq("$$log.body.source_id", source),
    eq({$ifNull: ["$$log.body.lines", null]}, lines),
    eq(size(keys), Object.keys(fields).length),
    ...Object.entries(fields).map(([key, type]) => eq({$type: facts + "." + key}, types[type]))
  ))
  return and(
    every("$records", "log", eq("$$log.severity_number", 9)),
    every("$found", "tool", {$let: {vars: {log: first("$$tool.facts")}, in: or(...validTools)}}),
    every("$models", "m", {$cond: [eq(size("$$m.choices"), 1),
      and(eq("$$m.status", 0), eq("$$m.attr.finish_reasons",
        {$cond: [eq("$$m.action", "finish"), ["stop"], ["tool_calls"]]})),
      and(eq("$$m.status", 2), eq("$$m.attr.error_type", "503"))
    ]}),
    {$isArray: "$report.body.cited_sources"},
    ...["diagnosis_code", "suggestion_code"].map(key =>
      ({$in: ["$report.body." + key, response[key].enum]})),
    {$in: [{$ifNull: ["$report.body.open_question", null]}, response.open_question.enum]}
  )
}

// Transport duplicates are suppressed by the unique span index. Two distinct roots
// claiming the same run are ambiguous. Keep one provisional row and no winning trace.
const common = values => ({$cond: [eq(size(values), 1), first(values), null]})
const uniqueRuns = [
  {$group: {
    _id: {service: "$service", run: "$run_id"}, roots: {$sum: 1}, row: {$first: "$$ROOT"},
    modes: {$addToSet: "$mode"}, synthetic: {$addToSet: "$synthetic"},
    phases: {$addToSet: "$phase"}, reasons: {$addToSet: "$stop_reason"},
    eligible: {$max: "$counts.eligible"}
  }},
  {$replaceWith: {$cond: [eq("$roots", 1), "$row", {
    _id: "$_id", service: "$_id.service", run_id: "$_id.run", schema_version: "1.1.0",
    mode: common("$modes"), synthetic: common("$synthetic"),
    phase: common("$phases"), stop_reason: common("$reasons"),
    ambiguous_roots: "$roots", ready: false, measures: null, grade: null,
    counts: {eligible: "$eligible", evaluated: 0, correct: 0, unconfirmed_reports: "$eligible"}
  }]}}
]

module.exports = function queries(revision, rule, shapes) {
  if (typeof revision !== "string" || typeof rule !== "string") throw new TypeError("revision and rule required")
  const reviewCase = and(eq("$a.source_fixture", "review-wait-v1"), eq("$a.source_revision", {$literal: revision}))
  const target = and(
    "$reviewCase", eq("$a.evaluation_enabled", true),
    eq("$a.phase", "completed"), eq("$a.stop_reason", "stop"), eq("$status_code", 0)
  )
  const stages = [
    evaluations(rule),
    {$set: {
      ready: and("$ready", or(eq("$a.mode", "live"), completeInputs),
        or({$ne: ["$a.phase", "completed"]}, {$not: ["$reviewCase"]}, completeReport(shapes))),
      target, scores: {$filter: {input: "$grades", as: "g", cond: "$$g.scored"}}
    }},
    {$set: {live: and("$ready", eq("$a.mode", "live")), grade: {$cond: [and(
      "$target", "$ready", eq("$report.body.evaluation_status", "pending"),
      eq("$validRefs", size("$cited")), eq("$toolOK", size("$evidence")),
      eq(size("$scores"), 1), {$allElementsTrue: ["$grades.valid"]}
    ), first("$scores.label"), null]}}}
  ]
  const fields = {
    pace: "$a.pace", active_ms: "$a.active_ms", open_question: {$ifNull: ["$report.body.open_question", null]},
    grade: 1,
    counts: {
      eligible: bit("$target"), evaluated: bit(present("$grade")), correct: bit(eq("$grade", "correct")),
      unconfirmed_reports: bit(and("$target", {$ne: [size("$reports"), 1]}))
    },
    // Retain raw pair counts. Reconstructing them from rounded percentages can lose data.
    usage_pairs: {$cond: ["$live", "$pairedUsage", null]}
  }
  const {rounds, inputLinks, citationLinks, kpis} = buildAgentLab({reviewCase, stages, fields})
  return {rounds, inputLinks, citationLinks, kpis: [...kpis, ...uniqueRuns], summary}
}

// Apply to the per-run rows. Keep incomplete analyses in K02/K21 denominators.
// Sum known values and their sample counts separately to preserve missing vs zero.
const sum = x => ({$sum: x})
const knownSum = (n, total) => ({$cond: [{$gt: [n, 0]}, total, null]})
const summary = [
  {$group: {
    _id: {service: "$service", version: "$schema_version", mode: "$mode", synthetic: "$synthetic"},
    runs: sum(1), completed: sum(bit(and(eq("$phase", "completed"), eq("$stop_reason", "stop")))),
    ready_runs: sum(bit("$ready")),
    eligible: sum("$counts.eligible"), evaluated: sum("$counts.evaluated"),
    correct: sum("$counts.correct"), unconfirmed_reports: sum("$counts.unconfirmed_reports"),
    models: sum("$measures.models"), pairs: sum("$usage_pairs"),
    known_input: sum(bit(present("$measures.input_tokens"))), known_output: sum(bit(present("$measures.output_tokens"))),
    input: sum("$measures.input_tokens"), output: sum("$measures.output_tokens"),
    cached: sum("$measures.paired_cache_read_tokens"), paired_input: sum("$measures.paired_input_tokens")
  }},
  {$set: {
    completion_pct: ratio("$completed", "$runs"), evaluation_pct: ratio("$evaluated", "$eligible"),
    accuracy_pct: ratio("$correct", "$evaluated"), provisional: {$gt: ["$unconfirmed_reports", 0]},
    usage_coverage_pct: {$cond: [eq("$_id.mode", "live"), ratio("$pairs", "$models"), null]},
    input_tokens: knownSum("$known_input", "$input"), output_tokens: knownSum("$known_output", "$output"),
    cache_read_pct: ratio("$cached", "$paired_input")
  }},
  {$unset: ["known_input", "known_output", "input", "output", "pairs", "cached", "paired_input"]}
]
