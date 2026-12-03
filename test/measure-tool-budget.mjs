// Tool & injection byte-budget assertions (v0.2.0):
//   1. Tool definitions (8 tools) stay within <= 5800 chars (ratchet)
//   2. Rule block p95 <= 2000 UTF-8 bytes (search & pointers variants)
//   3. `pointers` variant is at least 15% shorter than `search` variant
//   4. Inner rule bodies contain no nested `<!--` or invisible Unicode

import { pathToFileURL, fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { BEGIN_MARKER, END_MARKER, INVISIBLE_UNICODE_RE, buildRuleBlock } from '../lib/inject-rules.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function fakeCtx() {
  const registered = new Map()
  return {
    registered,
    webServer: { register: () => () => {} },
    effect(fn) { return fn() },
    get(name, strict) {
      if (name === 'tools') return { register: (spec) => { registered.set(spec.name, spec); return () => registered.delete(spec.name) } }
      if (name === 'sessions') return undefined
      if (name === 'sessionQuery') return undefined
      if (strict === false) return undefined
      throw new Error('missing service: ' + name)
    },
    logger: { info() {}, warn() {}, error() {} },
    config: {},
  }
}

const module = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const ctx = fakeCtx()
module.apply(ctx)

let totalChars = 0
let totalSchemaBytes = 0
for (const [name, spec] of ctx.registered) {
  const payload = name.length + JSON.stringify({ d: spec.description, p: spec.parameters }).length
  const schemaBytes = Buffer.byteLength(name + JSON.stringify(spec.parameters), 'utf-8')
  totalChars += payload
  totalSchemaBytes += schemaBytes
  console.log(`${name.padEnd(20)} chars=${String(payload).padStart(5)}  desc=${String(spec.description.length).padStart(4)}  schemaBytes=${String(schemaBytes).padStart(5)}`)
}
console.log(`TOTAL_CHARS=${totalChars} / 5800  TOTAL_SCHEMA_BYTES=${totalSchemaBytes}`)

const searchBlock = buildRuleBlock('search')
const pointersBlock = buildRuleBlock('pointers')
const searchBytes = Buffer.byteLength(searchBlock, 'utf-8')
const pointersBytes = Buffer.byteLength(pointersBlock, 'utf-8')
const sampleBytes = [searchBytes, searchBytes, pointersBytes].sort((a, b) => a - b)
const p95Bytes = sampleBytes[Math.floor((sampleBytes.length - 1) * 0.95)]

console.log(`INJECTED_BYTES: search=${searchBytes}  pointers=${pointersBytes}  p95=${p95Bytes}`)

check('8 tools registered', ctx.registered.size === 8, String(ctx.registered.size))
check('tool descriptions + schemas fit in <= 5800 chars', totalChars <= 5800, String(totalChars))
check('injected rule block p95 <= 2000 bytes', p95Bytes <= 2000, String(p95Bytes))
check('pointers variant >= 15% shorter than search variant', pointersBytes <= searchBytes * 0.85, `${pointersBytes} vs ${searchBytes}`)

for (const [variant, block] of [['search', searchBlock], ['pointers', pointersBlock]]) {
  const inner = block.slice(BEGIN_MARKER.length, block.length - END_MARKER.length)
  check(`${variant} inner body has no <!--`, !inner.includes('<!--'))
  check(`${variant} inner body has no invisible Unicode`, !INVISIBLE_UNICODE_RE.test(inner))
}

if (failures > 0) {
  process.exitCode = 1
}
