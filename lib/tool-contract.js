// tool-contract.js — Zero-dependency runtime self-check equivalent to DSH 0.3.0
// `assertToolDefinition` without importing `@deepseek-ai/*` at runtime.

const VALID_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

function hasValidType(prop) {
  if (!prop || typeof prop !== 'object') return false
  if (typeof prop.type === 'string' && prop.type.length > 0) return true
  if (Array.isArray(prop.type) && prop.type.length > 0 && prop.type.every((t) => typeof t === 'string' && t.length > 0)) {
    return true
  }
  return false
}

/**
 * Validate a MemLedger tool specification against DSH 0.3.0 tool composition rules.
 * @param {object} spec
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function assertToolDefinition(spec) {
  const problems = []
  const label = typeof spec?.name === 'string' && spec.name ? spec.name : '<unnamed>'

  if (!spec || typeof spec !== 'object') {
    return { ok: false, problems: ['tool spec must be a non-null object'] }
  }
  if (typeof spec.name !== 'string' || !VALID_TOOL_NAME_RE.test(spec.name)) {
    problems.push(`${label}: invalid or missing tool name`)
  }
  if (typeof spec.description !== 'string' || spec.description.trim().length === 0) {
    problems.push(`${label}: description must be a non-empty string`)
  }

  // Parameters schema checks
  const params = spec.parameters
  if (!params || typeof params !== 'object') {
    problems.push(`${label}: parameters schema must be an object`)
  } else {
    if (params.additionalProperties !== false) {
      problems.push(`${label}: parameters.additionalProperties must be false`)
    }
    const props = params.properties && typeof params.properties === 'object' ? params.properties : null
    if (!props) {
      problems.push(`${label}: parameters.properties must be an object`)
    } else {
      for (const [key, propSchema] of Object.entries(props)) {
        if (!hasValidType(propSchema)) {
          problems.push(`${label}: parameters.properties.${key} missing valid type`)
        }
      }
      if (Array.isArray(params.required)) {
        for (const reqKey of params.required) {
          if (!(reqKey in props)) {
            problems.push(`${label}: parameters.required "${reqKey}" missing from parameters.properties`)
          }
        }
      }
    }
  }

  // Output schema & render checks
  const output = spec.output
  if (!output || typeof output !== 'object') {
    problems.push(`${label}: output definition is missing`)
  } else {
    const outSchema = output.schema
    if (!outSchema || typeof outSchema !== 'object') {
      problems.push(`${label}: output.schema must be an object`)
    } else {
      if (outSchema.additionalProperties !== false) {
        problems.push(`${label}: output.schema.additionalProperties must be false`)
      }
      const outProps = outSchema.properties && typeof outSchema.properties === 'object' ? outSchema.properties : null
      if (!outProps) {
        problems.push(`${label}: output.schema.properties must be an object`)
      } else if (Array.isArray(outSchema.required)) {
        for (const reqKey of outSchema.required) {
          if (!(reqKey in outProps)) {
            problems.push(`${label}: output.schema.required "${reqKey}" missing from output.schema.properties`)
          }
        }
      }
    }
    if (typeof output.render !== 'function') {
      problems.push(`${label}: output.render must be a function`)
    }
  }

  if (typeof spec.execute !== 'function') {
    problems.push(`${label}: execute must be a function`)
  }

  return { ok: problems.length === 0, problems }
}

/**
 * Validate an array of tool specs.
 * @param {object[]} specs
 */
export function assertToolDefinitions(specs = []) {
  const failures = []
  for (const spec of specs) {
    const res = assertToolDefinition(spec)
    if (!res.ok) {
      failures.push({
        name: typeof spec?.name === 'string' && spec.name ? spec.name : '<unnamed>',
        problems: res.problems,
      })
    }
  }
  return { ok: failures.length === 0, failures }
}
