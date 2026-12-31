// Build two read-only projections. The field list comes from P08's mapping.json.
// $getField reads an OTel attribute with literal dots in its key.
module.exports = function views(mapping) {
  const pick = (input, filter) => Object.fromEntries(
    Object.entries(mapping).filter(([key]) => filter(key)).map(([key, name]) =>
      [name, {$getField: {input, field: key}}])
  )
  const resourceKey = key => key.startsWith("service.") || key === "lab.schema.version"
  const attributes = input => pick(input, key => !resourceKey(key))
  const base = {
    trace_id: 1,
    span_id: 1,
    flags: 1,
    resource: pick("$resource.attributes", resourceKey),
    scope_name: "$scope.name",
    scope_version: "$scope.version",
    a: attributes("$attributes")
  }
  return {
    spans: {
      viewOn: "otel_traces",
      pipeline: [{$project: {
        ...base,
        _id: {$concat: ["$trace_id", ":", "$span_id"]},
        name: 1, kind: 1, status_code: "$status.code",
        parent_span_id: {$cond: [{$eq: ["$parent_span_id", ""]}, null, "$parent_span_id"]},
        start_ns: "$attributes.lab_start_time_unix_nano",
        end_ns: "$attributes.lab_end_time_unix_nano",
        events: {$map: {input: "$events", as: "ev", in: {
          name: "$$ev.name",
          time_ns: "$$ev.attributes.lab_time_unix_nano",
          a: attributes("$$ev.attributes")
        }}}
      }}]
    },
    logs: {
      viewOn: "otel_logs",
      pipeline: [{$project: {
        ...base,
        _id: {$concat: ["$trace_id", ":", "$span_id", ":", "$attributes.lab_event_name"]},
        event_name: "$attributes.lab_event_name",
        time_ns: "$attributes.lab_time_unix_nano",
        observed_ns: "$attributes.lab_observed_time_unix_nano",
        severity_number: 1, severity_text: 1, body: 1
      }}]
    }
  }
}

// Preserve P08 aliases while separating the two analysis versions and evaluator.
module.exports.versioned = function versioned(mapping) {
  const result = {}
  for (const [version, scope, prefix, suffix] of [
    ["1.0.0", "agent-lab.design", "", ""],
    ["1.1.0", "agent-lab.design", "", "_v11"],
    ["1.1.0", "agent-lab.evaluator", "eval_", "_v11"]
  ]) {
    for (const [name, view] of Object.entries(module.exports(mapping))) {
      view.pipeline.push({$match: {
        "resource.service": "agent-lab", "resource.schema_version": version,
        scope_name: scope, scope_version: version
      }})
      result[prefix + name + suffix] = view
    }
  }
  return result
}
