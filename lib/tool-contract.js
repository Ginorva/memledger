// tool-contract.js — Zero-dependency runtime self-check equivalent to DSH 0.3.0
// `assertToolDefinition` / `assertSupportedJsonSchema` without importing `@deepseek-ai/*` at runtime.

const VALID_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const CONSTRAINT_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
])
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples'])
const ONE_OF_SIBLING_KEYWORDS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']

function validateJsonSchemaNode(node, path, problems, seen = new Set()) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    problems.push(`${path} must be a schema object`)
    return
  }
  if (seen.has(node)) {
    problems.push(`${path} is circular`)
    return
  }
  seen.add(node)

  for (const key of Object.keys(node)) {
    if (!CONSTRAINT_KEYWORDS.has(key) && !ANNOTATION_KEYWORDS.has(key)) {
      problems.push(`${path}.${key} is not a supported keyword`)
    }
  }

  const hasType = Object.hasOwn(node, 'type')
  const hasOneOf = Object.hasOwn(node, 'oneOf')
  if (hasType && hasOneOf) {
    problems.push(`${path} cannot declare both type and oneOf`)
    seen.delete(node)
    return
  }
  if (hasOneOf) {
    for (const key of ONE_OF_SIBLING_KEYWORDS) {
      if (Object.hasOwn(node, key)) {
        problems.push(`${path}.${key} is not supported beside oneOf`)
      }
    }
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      problems.push(`${path}.oneOf must be an array of at least two schemas`)
    } else {
      node.oneOf.forEach((branch, idx) => validateJsonSchemaNode(branch, `${path}.oneOf[${idx}]`, problems, seen))
    }
    seen.delete(node)
    return
  }
  if (!hasType) {
    for (const key of ONE_OF_SIBLING_KEYWORDS) {
      if (Object.hasOwn(node, key)) {
        problems.push(`${path}.${key} requires type or oneOf`)
      }
    }
    seen.delete(node)
    return
  }

  const t = node.type
  if (typeof t !== 'string' || !SCHEMA_TYPES.has(t)) {
    problems.push(
      Array.isArray(t)
        ? `${path}.type must be a single type string (type arrays are not supported)`
        : `${path}.type must be one of ${[...SCHEMA_TYPES].join('/')}`,
    )
    seen.delete(node)
    return
  }

  if (t === 'object') {
    if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
      problems.push(`${path}.additionalProperties must be a boolean`)
    }
    const props = node.properties
    if (Object.hasOwn(node, 'properties')) {
      if (!props || typeof props !== 'object' || Array.isArray(props)) {
        problems.push(`${path}.properties must be an object`)
      } else {
        for (const [k, propSchema] of Object.entries(props)) {
          validateJsonSchemaNode(propSchema, `${path}.properties.${k}`, problems, seen)
        }
      }
    }
    if (Array.isArray(node.required)) {
      const declared = props && typeof props === 'object' ? props : {}
      for (const reqKey of node.required) {
        if (!Object.hasOwn(declared, reqKey)) {
          problems.push(`${path}.required "${reqKey}" missing from ${path}.properties`)
        }
      }
    }
  } else if (t === 'array' && Object.hasOwn(node, 'items')) {
    validateJsonSchemaNode(node.items, `${path}.items`, problems, seen)
  }

  seen.delete(node)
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
    if (!params.properties || typeof params.properties !== 'object') {
      problems.push(`${label}: parameters.properties must be an object`)
    }
    validateJsonSchemaNode(params, `${label}.parameters`, problems)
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
      if (!outSchema.properties || typeof outSchema.properties !== 'object') {
        problems.push(`${label}: output.schema.properties must be an object`)
      }
      validateJsonSchemaNode(outSchema, `${label}.output.schema`, problems)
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
