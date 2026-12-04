// rule-lint.js — Deterministic shape linter for MemLedger injected rule blocks
// and MCP/agent tool surface budgets.
//
// Guards against the three injected-reminder anti-patterns flagged by
// Claude Code `/claude-api prompt-audit` & `/claude-api harness-audit`:
//   1. `broad-ask-first`: blanket "before changing code always call X" rules
//      without concrete path/condition triggers or in-session hit exception
//   2. `always-delegate`: blanket "always call ledger_add/ledger_suite" rules
//      without settled/non-trivial scoping
//   3. `treat-earlier-as-done`: "hit = use / skip re-verification" phrasing
//      outside the `pointers` variant where entries are actually delivered
//
// Plus two hard budgets:
//   4. `bytes-budget`: rule block <= 2000 UTF-8 bytes
//   5. `tool-desc-cap`: each core tool description <= 2048 chars (Claude Code cap)
//      and core tool desc+schema total <= 4000 bytes.

export const BEGIN_MARKER = '<!-- BEGIN DSH-MEMLEDGER-RULES -->'
export const END_MARKER = '<!-- END DSH-MEMLEDGER-RULES -->'
export const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/

export const RULE_BLOCK_BYTES_CAP = 2000
export const TOOL_DESC_CHAR_CAP = 2048
export const CORE_TOOLS_BYTES_CAP = 4000

const VERSION_STAMP_RE = /\[memledger-rules:\s*v([0-9]+\.[0-9]+\.[0-9]+[^\s|\]]*)/i

export function extractRuleVersion(content) {
  if (typeof content !== 'string') return null
  const m = VERSION_STAMP_RE.exec(content)
  return m ? m[1] : null
}

function stripMarkers(block) {
  let inner = String(block ?? '')
  if (inner.startsWith(BEGIN_MARKER)) {
    inner = inner.slice(BEGIN_MARKER.length)
  }
  if (inner.endsWith(END_MARKER)) {
    inner = inner.slice(0, inner.length - END_MARKER.length)
  }
  return inner.trim()
}

/**
 * Deterministically lint a rule block (or variant body).
 * @param {string} block
 * @param {{ variant?: 'search'|'pointers' }} [options]
 */
export function lintRuleBlock(block, options = {}) {
  const text = String(block ?? '')
  const variant = options.variant === 'pointers' || text.includes('variant=pointers') ? 'pointers' : 'search'
  const inner = stripMarkers(text)
  const lines = inner.split(/\r?\n/)
  const violations = []

  const bytes = Buffer.byteLength(text, 'utf-8')
  if (bytes > RULE_BLOCK_BYTES_CAP) {
    violations.push({
      rule: 'bytes-budget',
      line: 0,
      text: `Rule block is ${bytes} bytes (> ${RULE_BLOCK_BYTES_CAP} byte cap)`,
    })
  }

  if (inner.includes('<!--') || INVISIBLE_UNICODE_RE.test(inner)) {
    violations.push({
      rule: 'unsafe-content',
      line: 0,
      text: 'Nested HTML comment (`<!--`) or invisible Unicode character detected',
    })
  }

  lines.forEach((lineText, idx) => {
    const lineNum = idx + 1
    const trimmed = lineText.trim()
    if (!trimmed) return

    // 1. broad-ask-first:
    //    Flags unconditional "改代码前/动手前 ... ledger_check" unless scoped by
    //    concrete conditional wording ("仅当", "可能已有", "若本条消息已带", "lib/**/*.js").
    if (/(改代码前|动手前|任何修改前).*ledger_check/.test(trimmed)) {
      const hasNarrowCondition =
        /(仅当|可能已有|若本条消息已带|命中条目已随本条消息)/.test(trimmed) &&
        /(lib\/\*\*|docs\/\*\*|已有历史|历史结论)/.test(trimmed)
      if (!hasNarrowCondition) {
        violations.push({
          rule: 'broad-ask-first',
          line: lineNum,
          text: trimmed,
        })
      }
    }

    // 2. always-delegate:
    //    Flags unconditional delegation to ledger_add / ledger_suite unless
    //    explicitly scoped to settled / non-trivial / closeout branches.
    if (/(?:决策后|每次改动后|所有修改后|一律).*?(?:ledger_add|ledger_suite)/.test(trimmed)) {
      const hasSettledScope = /(仅|仅在|已落地|收口|routine\s*跳过|非trivial)/.test(trimmed)
      if (!hasSettledScope) {
        violations.push({
          rule: 'always-delegate',
          line: lineNum,
          text: trimmed,
        })
      }
    }

    // 3. treat-earlier-as-done:
    //    "命中即用 / 不要重复排查" is an anti-pattern in `search` mode (where
    //    entries haven't been delivered yet), or if used without explicit
    //    in-message delivery context ("已随本条消息送到").
    if (/(命中即用|不要重复排查|直接复用以前结论)/.test(trimmed)) {
      const allowedInPointers =
        variant === 'pointers' &&
        !/命中即用|直接复用以前结论/.test(trimmed) &&
        /已随本条消息送到/.test(trimmed)
      if (!allowedInPointers) {
        violations.push({
          rule: 'treat-earlier-as-done',
          line: lineNum,
          text: trimmed,
        })
      }
    }
  })

  return {
    ok: violations.length === 0,
    variant,
    bytes,
    lines: lines.length,
    violations,
  }
}

/**
 * Verify MCP/agent core tool surface stays within Claude Code's 2,048-char
 * per-tool description truncation cap and <= 4,000 B total core schema budget.
 */
export function lintCoreToolSpecs(specs = []) {
  const violations = []
  let totalBytes = 0
  for (const spec of specs) {
    const name = String(spec?.name ?? '')
    const desc = String(spec?.description ?? '')
    if (desc.length > TOOL_DESC_CHAR_CAP) {
      violations.push({
        rule: 'tool-desc-cap',
        tool: name,
        text: `${name}.description is ${desc.length} chars (> ${TOOL_DESC_CHAR_CAP})`,
      })
    }
    const bytes = Buffer.byteLength(name + JSON.stringify({ d: desc, p: spec?.parameters ?? {} }), 'utf-8')
    totalBytes += bytes
  }
  if (totalBytes > CORE_TOOLS_BYTES_CAP) {
    violations.push({
      rule: 'core-tools-bytes-cap',
      tool: '*',
      text: `Core tools desc+schema is ${totalBytes} bytes (> ${CORE_TOOLS_BYTES_CAP})`,
    })
  }
  return {
    ok: violations.length === 0,
    totalBytes,
    capBytes: CORE_TOOLS_BYTES_CAP,
    violations,
  }
}
