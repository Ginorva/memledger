// inject-rules.js — safe, idempotent, conditional injection of MemLedger rules into ~/.dsh/AGENTS.md.
//
// Supports two variants (Loom #2051 / #1779):
//   - 'search'   : workflow instructions pointing at ledger_check (with concrete file triggers)
//   - 'pointers' : compact variant (>=15% shorter) used once pointers are already in-session
//
// Security & lint guards (Deep Agents #8065 / Claude Code prompt-audit):
//   - No `<!--` inside the inner body (outside BEGIN_MARKER/END_MARKER)
//   - No zero-width / bidirectional invisible Unicode characters
//   - No broad-ask-first / always-delegate / treat-earlier-as-done anti-patterns
//   - Version stamped (`[memledger-rules: vX.Y.Z]`) so outdated blocks can be flagged

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BEGIN_MARKER,
  END_MARKER,
  INVISIBLE_UNICODE_RE,
  extractRuleVersion,
  lintRuleBlock,
} from './rule-lint.js'

export { BEGIN_MARKER, END_MARKER, INVISIBLE_UNICODE_RE }

let _cachedPkgVersion = null
export function readRulePackageVersion() {
  if (_cachedPkgVersion) return _cachedPkgVersion
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    _cachedPkgVersion = typeof pkg?.version === 'string' ? pkg.version : '0.3.2'
  } catch {
    _cachedPkgVersion = '0.3.2'
  }
  return _cachedPkgVersion
}

export function defaultAgentsMdPath() {
  return join(homedir(), '.dsh', 'AGENTS.md')
}

export function defaultCodexAgentsMdPath(workspaceRoot) {
  return workspaceRoot ? join(workspaceRoot, 'AGENTS.md') : join(homedir(), '.codex', 'AGENTS.md')
}

export function defaultClaudeMdPath(workspaceRoot) {
  return workspaceRoot ? join(workspaceRoot, 'CLAUDE.md') : join(homedir(), '.claude', 'CLAUDE.md')
}

export function hasUnsafeRuleContent(innerBody) {
  if (typeof innerBody !== 'string') return true
  if (innerBody.includes('<!--')) return true
  if (INVISIBLE_UNICODE_RE.test(innerBody)) return true
  return false
}

export function isMemLedgerWorkspace(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) return false
  return (
    existsSync(join(workspaceRoot, 'docs', '变更台账.md')) ||
    existsSync(join(workspaceRoot, 'mem-ledger', 'package.json')) ||
    existsSync(join(workspaceRoot, '.memledger.json')) ||
    existsSync(join(workspaceRoot, '.dsh', 'memledger.json'))
  )
}

/**
 * Anti-starvation rule selector (dsh-selfnote pattern):
 * Reserves 25% of slots for the oldest `lastInjectedAt` entries so durable old
 * rules are never permanently starved out by newer high-relevance entries.
 */
export function selectInjectedRules(entries, budget = 4) {
  if (!Array.isArray(entries) || entries.length === 0 || budget <= 0) {
    return { selected: [], starvationGuardActive: false }
  }
  const hasTimestamp = entries.some((e) => typeof e?.lastInjectedAt === 'number')
  if (!hasTimestamp) {
    const byRel = [...entries].sort((a, b) => (b._score ?? 0) - (a._score ?? 0))
    return { selected: byRel.slice(0, budget), starvationGuardActive: false }
  }
  const reserveCount = Math.max(1, Math.floor(budget * 0.25))
  const byOldest = [...entries].sort((a, b) => (a.lastInjectedAt ?? 0) - (b.lastInjectedAt ?? 0))
  const reserved = byOldest.slice(0, reserveCount)
  const reservedIds = new Set(reserved.map((e) => e.id))
  const byRel = [...entries]
    .filter((e) => !reservedIds.has(e.id))
    .sort((a, b) => (b._score ?? 0) - (a._score ?? 0))
  return {
    selected: [...reserved, ...byRel.slice(0, Math.max(0, budget - reserved.length))],
    starvationGuardActive: true,
  }
}

export function buildRuleBlock(variant = 'search', options = {}) {
  const mode = variant === 'pointers' ? 'pointers' : 'search'
  const version = typeof options?.version === 'string' && options.version ? options.version : readRulePackageVersion()

  const innerLines = mode === 'pointers'
    ? [
        `# 全局约定：项目地图与变更台账 (MemLedger)`,
        ``,
        `双闭环：空间有地图（先定位边界），时间有台账（按命中核验）。`,
        `⚠️ **串行调用**：严禁同一步并发调用多个 ledger 工具。`,
        `0. **建需求**：多改动/跨仓先 \`ledger_requirement\`(create)。`,
        `1. **定位**：首次接触调 \`ledger_map\`。`,
        `2. **查重**：命中条目已随本条消息送到，按条目处理，**不要重复排查**；锚点写 \`文件::符号\`（禁行号）。`,
        `3. **入册**：仅决策已落地/否决/非trivial修复收口后 \`ledger_add\`（\`signals\` 填报错特征）。`,
        `4. **刷新地图**：结构变动后 \`ledger_map\`；收口前全勾子项；已落地留 \`ledger_suite\`。`,
        `[memledger-rules: v${version} | variant=pointers]`,
      ]
    : [
        `# 全局约定：项目地图与变更台账 (MemLedger)`,
        ``,
        `遵循「空间有地图，时间有台账」双闭环：先地图定位边界，再台账查重防倒车。`,
        `⚠️ **串行调用约束**：严禁同一步并发多个 ledger 工具，必须等上一个返回再发下一个。`,
        ``,
        `## 🚀 开工与交付`,
        ``,
        `0. **建需求**：多改动/跨仓/需验收时先 \`ledger_requirement\`(action=create)，ask 保留原话。`,
        `1. **定位**：首次接触项目或结构变动后调 \`ledger_map\`，不要全盘乱扫。`,
        `2. **查重**：仅当改动路径可能已有历史结论时在改前调 \`ledger_check\`，\`paths\` 列具体文件（如 \`lib/**/*.js\`、\`docs/**\`）；若本条消息已带命中条目则按条目核对；锚点写 \`文件::符号\`（**禁写行号**）；命中搁置/已回退先核重启条件。`,
        `3. **入册**：仅在重要决策已落地、否决/搁置或非trivial修复收口时调 \`ledger_add\`（routine 跳过），报错修复填 \`signals\`。`,
        `4. **刷新地图**：增删文件或导出变动时调 \`ledger_map\` 刷新。`,
        `5. **收口需求**：需求子项全 \`[x]\` 后再改「已交付」；\`ledger_verify\` 检查悬空引用与契约分档。`,
        `6. **留契约**：状态「已落地」时补可执行用例（\`ledger_suite add\`）并跑 \`ledger_suite run\`（\`--mode=core\` 下可在交付前用 \`npx dsh-memledger verify\` 核验）。`,
        `7. **先看项目根规则**：项目根 \`AGENTS.md\` / \`CLAUDE.md\` 等入口中的环境红线与台账读法优先遵守。`,
        `[memledger-rules: v${version} | variant=search]`,
      ]

  const innerBody = innerLines.join('\n')
  if (hasUnsafeRuleContent(innerBody)) {
    throw new Error('Unsafe rule content detected (nested HTML comment or invisible Unicode)')
  }
  return [BEGIN_MARKER, innerBody, END_MARKER].join('\n')
}

/**
 * Remove MemLedger rule block from targetPath if present (zero-cost non-ledger workspaces).
 */
export function removeAgentsRulesBlock(targetPath = defaultAgentsMdPath()) {
  try {
    if (!existsSync(targetPath)) {
      return { ok: true, path: targetPath, updated: false, reason: 'absent' }
    }
    const current = readFileSync(targetPath, 'utf-8')
    const beginIdx = current.indexOf(BEGIN_MARKER)
    const endIdx = current.indexOf(END_MARKER)
    if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
      return { ok: true, path: targetPath, updated: false, reason: 'not-present' }
    }
    const before = current.slice(0, beginIdx).replace(/\n+$/, '')
    const after = current.slice(endIdx + END_MARKER.length).replace(/^\n+/, '')
    const next = before && after ? `${before}\n\n${after}` : (before || after)
    writeFileSync(targetPath, next ? next + '\n' : '', 'utf-8')
    return { ok: true, path: targetPath, updated: true, reason: 'removed-non-ledger-workspace' }
  } catch (cause) {
    return {
      ok: false,
      path: targetPath,
      updated: false,
      reason: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

/**
 * Inspect the installed MemLedger rule block status (version, outdated flag, lint health).
 */
export function inspectRulesStatus(targetPath = defaultAgentsMdPath(), variant = 'search') {
  const version = readRulePackageVersion()
  const canonicalBlock = buildRuleBlock(variant, { version })
  const canonicalLint = lintRuleBlock(canonicalBlock, { variant })

  if (!existsSync(targetPath)) {
    return {
      ok: true,
      version,
      installedVersion: null,
      exists: false,
      outdated: false,
      bytes: 0,
      lines: 0,
      path: targetPath,
      violations: canonicalLint.violations,
      canonicalBytes: canonicalLint.bytes,
    }
  }

  const content = readFileSync(targetPath, 'utf-8')
  const beginIdx = content.indexOf(BEGIN_MARKER)
  const endIdx = content.indexOf(END_MARKER)
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
    return {
      ok: true,
      version,
      installedVersion: null,
      exists: false,
      outdated: false,
      bytes: 0,
      lines: 0,
      path: targetPath,
      violations: canonicalLint.violations,
      canonicalBytes: canonicalLint.bytes,
    }
  }

  const existingBlock = content.slice(beginIdx, endIdx + END_MARKER.length)
  const installedVersion = extractRuleVersion(existingBlock)
  const existingLint = lintRuleBlock(existingBlock)
  const outdated = installedVersion !== version || existingBlock.trim() !== canonicalBlock.trim()

  return {
    ok: existingLint.ok,
    version,
    installedVersion,
    exists: true,
    outdated,
    bytes: existingLint.bytes,
    lines: existingLint.lines,
    path: targetPath,
    violations: existingLint.violations,
    canonicalBytes: canonicalLint.bytes,
  }
}

/**
 * Idempotently injects or updates the MemLedger rule block in the target AGENTS.md.
 * When `options.workspaceRoot` is given and is NOT a MemLedger workspace, skips
 * injection (0 bytes, no disk write unless `options.prune === true` explicitly requests removal).
 */
export function ensureAgentsRulesInjected(targetPath = defaultAgentsMdPath(), options = {}) {
  try {
    if (typeof options?.workspaceRoot === 'string' && options.workspaceRoot.length > 0) {
      if (!isMemLedgerWorkspace(options.workspaceRoot)) {
        if (options.prune === true && existsSync(options.workspaceRoot)) {
          const cleaned = removeAgentsRulesBlock(targetPath)
          return {
            ok: cleaned.ok,
            path: targetPath,
            updated: cleaned.updated,
            skipped: true,
            bytes: 0,
            reason: cleaned.updated ? cleaned.reason : 'skipped-non-ledger-workspace',
          }
        }
        return {
          ok: true,
          path: targetPath,
          updated: false,
          skipped: true,
          bytes: 0,
          reason: 'skipped-non-ledger-workspace',
        }
      }
    }

    const version = readRulePackageVersion()
    const variant = options?.variant === 'pointers' ? 'pointers' : 'search'
    const ruleBlock = typeof options?.ruleBlock === 'string'
      ? options.ruleBlock
      : buildRuleBlock(variant, { version })
    const lint = lintRuleBlock(ruleBlock, { variant })
    if (!lint.ok) {
      return {
        ok: false,
        path: targetPath,
        updated: false,
        bytes: 0,
        version,
        reason: 'rule-lint-failed',
        violations: lint.violations,
      }
    }

    const parent = dirname(targetPath)
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true })
    }

    const bytes = lint.bytes

    if (!existsSync(targetPath)) {
      if (options?.checkOnly === true) {
        return { ok: true, path: targetPath, updated: false, outdated: false, bytes, version, reason: 'absent' }
      }
      writeFileSync(targetPath, ruleBlock + '\n', 'utf-8')
      return { ok: true, path: targetPath, updated: true, outdated: false, bytes, version, reason: 'created' }
    }

    const currentContent = readFileSync(targetPath, 'utf-8')

    const beginIdx = currentContent.indexOf(BEGIN_MARKER)
    const endIdx = currentContent.indexOf(END_MARKER)

    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      const existingBlock = currentContent.slice(beginIdx, endIdx + END_MARKER.length)
      const installedVersion = extractRuleVersion(existingBlock)
      const versionOutdated = installedVersion !== version
      if (existingBlock.trim() === ruleBlock.trim()) {
        return {
          ok: true,
          path: targetPath,
          updated: false,
          outdated: false,
          bytes,
          version,
          installedVersion,
          reason: 'up-to-date',
        }
      }
      if (options?.checkOnly === true) {
        return {
          ok: true,
          path: targetPath,
          updated: false,
          outdated: true,
          bytes: Buffer.byteLength(existingBlock, 'utf-8'),
          version,
          installedVersion,
          reason: 'block-outdated',
        }
      }
      const newContent =
        currentContent.slice(0, beginIdx) + ruleBlock + currentContent.slice(endIdx + END_MARKER.length)
      writeFileSync(targetPath, newContent, 'utf-8')
      return {
        ok: true,
        path: targetPath,
        updated: true,
        outdated: versionOutdated,
        bytes,
        version,
        previousVersion: installedVersion,
        reason: 'block-refreshed',
      }
    }

    if (currentContent.includes('# 全局约定：变更台账')) {
      const legacyHeader = '# 全局约定：变更台账'
      const legacyIdx = currentContent.indexOf(legacyHeader)
      if (legacyIdx === 0) {
        if (options?.checkOnly === true) {
          return { ok: true, path: targetPath, updated: false, outdated: true, bytes: 0, version, reason: 'block-outdated' }
        }
        writeFileSync(targetPath, ruleBlock + '\n', 'utf-8')
        return { ok: true, path: targetPath, updated: true, outdated: true, bytes, version, reason: 'legacy-upgraded' }
      }
    }

    if (options?.checkOnly === true) {
      return { ok: true, path: targetPath, updated: false, outdated: false, bytes: 0, version, reason: 'not-present' }
    }
    const separator = currentContent.endsWith('\n') ? '\n' : '\n\n'
    writeFileSync(targetPath, currentContent + separator + ruleBlock + '\n', 'utf-8')
    return { ok: true, path: targetPath, updated: true, outdated: false, bytes, version, reason: 'appended' }
  } catch (cause) {
    return {
      ok: false,
      path: targetPath,
      updated: false,
      bytes: 0,
      reason: cause instanceof Error ? cause.message : String(cause),
    }
  }
}
