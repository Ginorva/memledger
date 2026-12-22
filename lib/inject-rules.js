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

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { writeFileAtomic } from './atomic-write.js'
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
import { appliesTo } from './rule-coverage.js'
import { GAP_CARD_BYTES_CAP } from './gap-card.js'
import { RULE_BLOCK_BYTES_CAP } from './rule-lint.js'
import { resolveStorageRoot } from './vault.js'

export { BEGIN_MARKER, END_MARKER, INVISIBLE_UNICODE_RE }

let _cachedPkgVersion = null
export function readRulePackageVersion() {
  if (_cachedPkgVersion) return _cachedPkgVersion
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    _cachedPkgVersion = typeof pkg?.version === 'string' ? pkg.version : '0.6.1'
  } catch {
    _cachedPkgVersion = '0.6.1'
  }
  return _cachedPkgVersion
}

export function defaultAgentsMdPath() {
  return join(homedir(), '.dsh', 'AGENTS.md')
}

export function defaultAgentsHomePath() {
  return join(homedir(), '.agents', 'AGENTS.md')
}

export function defaultRepoMirrorPath(workspaceRoot) {
  return join(resolveStorageRoot(workspaceRoot), 'docs', '.memledger', 'agents-block.md')
}

export const CUE_IDS = {
  search: 'cue-search-action-v1',
  pointers: 'cue-pointers-delivered-v1',
}

/**
 * Return the rule-block prefix lines (everything inside BEGIN/END except the
 * trailing `[memledger-rules: ...]` version stamp) for KV-prefix stability checks.
 */
export function ruleBlockPrefixOf(variant = 'search', options = {}) {
  const full = buildRuleBlock(variant, options)
  let inner = full
  if (inner.startsWith(BEGIN_MARKER)) inner = inner.slice(BEGIN_MARKER.length)
  if (inner.endsWith(END_MARKER)) inner = inner.slice(0, inner.length - END_MARKER.length)
  const lines = inner.trim().split(/\r?\n/)
  if (lines.length > 0 && /^\[memledger-rules:/i.test(lines[lines.length - 1].trim())) {
    lines.pop()
  }
  return lines
}

/**
 * Inspect host, fallback (~/.agents/AGENTS.md), and repo mirror rule-block health.
 */
export function inspectRuleChain(workspaceRoot, options = {}) {
  const host = options.hostPath || defaultAgentsMdPath()
  const fallback = options.fallbackPath || defaultAgentsHomePath()
  const repoMirror = options.mirrorPath || (workspaceRoot ? defaultRepoMirrorPath(workspaceRoot) : '')
  const hasBlock = (p) => {
    if (!p || !existsSync(p)) return false
    try {
      const txt = readFileSync(p, 'utf-8')
      return txt.includes(BEGIN_MARKER) && txt.includes(END_MARKER)
    } catch {
      return false
    }
  }
  const hostPresent = hasBlock(host)
  const fallbackPresent = hasBlock(fallback)
  const repoMirrorPresent = hasBlock(repoMirror)
  const recovery = hostPresent
    ? 'host'
    : fallbackPresent
      ? 'fallback'
      : repoMirrorPresent
        ? 'repo-mirror'
        : 'none'
  return { host, hostPresent, fallback, fallbackPresent, repoMirror, repoMirrorPresent, recovery }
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
export function selectInjectedRules(entries, budget = 4, action = undefined) {
  if (!Array.isArray(entries) || entries.length === 0 || budget <= 0) {
    return { selected: [], starvationGuardActive: false }
  }
  const pool = typeof action === 'string' && action.trim().length > 0
    ? entries.filter((e) => appliesTo(e, action))
    : entries
  if (pool.length === 0) {
    return { selected: [], starvationGuardActive: false }
  }
  const hasTimestamp = pool.some((e) => typeof e?.lastInjectedAt === 'number')
  if (!hasTimestamp) {
    const byRel = [...pool].sort((a, b) => (b._score ?? 0) - (a._score ?? 0))
    return { selected: byRel.slice(0, budget), starvationGuardActive: false }
  }
  const reserveCount = Math.max(1, Math.floor(budget * 0.25))
  const byOldest = [...pool].sort((a, b) => (a.lastInjectedAt ?? 0) - (b.lastInjectedAt ?? 0))
  const reserved = byOldest.slice(0, reserveCount)
  const reservedIds = new Set(reserved.map((e) => e.id))
  const byRel = [...pool]
    .filter((e) => !reservedIds.has(e.id))
    .sort((a, b) => (b._score ?? 0) - (a._score ?? 0))
  return {
    selected: [...reserved, ...byRel.slice(0, Math.max(0, budget - reserved.length))],
    starvationGuardActive: true,
  }
}

export function buildRuleBlock(variant = 'search', options = {}) {
  const mode = variant === 'descriptive' ? 'descriptive' : (variant === 'pointers' ? 'pointers' : 'search')
  const version = typeof options?.version === 'string' && options.version ? options.version : readRulePackageVersion()
  const meterLine = typeof options?.meter === 'string' && options.meter.trim().length > 0
    ? options.meter.trim()
    : ''

  const innerLines = mode === 'descriptive'
    ? [
        `# MemLedger（工作区空间地图与时间决策台账）`,
        ``,
        `MemLedger 在项目内维护纯文本工程记忆：`,
        `- \`docs/项目结构.md\`：AST 代码骨架与导出符号位置；`,
        `- \`docs/变更台账.md\`：以 \`文件::符号\` 为锚点的历史决策、否决与重启条件（含旁挂链 \`docs/变更台账.chain.jsonl\`）；`,
        `- \`docs/记忆导出.md\` / \`.jsonl\`：已折叠取代项且脱敏的只读召回视图。`,
        `可用工具或 CLI（\`npx dsh-memledger map|check|search|add|verify --json\`）：查询只读、写入加锁校验；按需自行决定何时查阅或沉淀。`,
        ...(meterLine ? [meterLine] : []),
        `[memledger-rules: v${version} | variant=descriptive]`,
      ]
    : mode === 'pointers'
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
        `2. **查重**：选型/加依赖/改接口/改数据结构/回滚前，或改动 \`lib/**/*.js\`、\`docs/**\` 可能有历史结论时在改前调 \`ledger_check\`（\`paths\` 传文件或目录如 \`lib/\`、\`query\` 填技术名/接口名；若本条消息已带命中条目则按条目核对；命中为空再 \`ledger_search\`）；锚点写 \`文件::符号\`（**禁写行号**）；命中搁置/已回退先核重启条件。`,
        `3. **入册**：仅在重要决策已落地、否决/搁置或非trivial修复收口时调 \`ledger_add\`（routine 跳过），报错修复填 \`signals\`。`,
        `4. **刷新地图**：增删文件或导出变动时调 \`ledger_map\` 刷新。`,
        `5. **收口需求**：需求子项全 \`[x]\` 后再改「已交付」；\`ledger_verify\` 检查悬空引用与契约分档。`,
        `6. **留契约**：状态「已落地」时补可执行用例（\`ledger_suite add\`）并跑 \`ledger_suite run\`（\`--mode=core\` 下可在交付前用 \`npx dsh-memledger verify\` 核验）。`,
        `7. **先看项目根规则**：项目根 \`AGENTS.md\` / \`CLAUDE.md\` 等入口中的环境红线与台账读法优先遵守。`,
        `[memledger-rules: v${version} | variant=search]`,
      ]

  const gapCard = typeof options?.gapCard === 'string' && options.gapCard.trim().length > 0
    ? options.gapCard.trim()
    : ''
  if (gapCard && Buffer.byteLength(gapCard, 'utf-8') <= GAP_CARD_BYTES_CAP) {
    const stamp = innerLines.pop()
    innerLines.push(gapCard)
    innerLines.push(stamp)
  }

  // If adding gapCard pushed over RULE_BLOCK_BYTES_CAP, trim optional step 7 before blocking
  let innerBody = innerLines.join('\n')
  if (gapCard && Buffer.byteLength([BEGIN_MARKER, innerBody, END_MARKER].join('\n'), 'utf-8') > RULE_BLOCK_BYTES_CAP) {
    const filtered = innerLines.filter((line) => !line.startsWith('7. **先看项目根规则**'))
    innerBody = filtered.join('\n')
  }
  if (hasUnsafeRuleContent(innerBody)) {
    throw new Error('Unsafe rule content detected (nested HTML comment or invisible Unicode)')
  }
  return [BEGIN_MARKER, innerBody, END_MARKER].join('\n')
}

/**
 * Single canonical managed-block boundary detector shared by inject, remove, and inspect (#16).
 * Detects `absent`, `valid`, `unclosed`, `inverted`, and `duplicate` states strictly so
 * malformed markers never silently truncate surrounding user rules.
 */
export function findManagedBlock(text) {
  const src = String(text ?? '')
  const beginPositions = []
  const endPositions = []
  let pos = 0
  while ((pos = src.indexOf(BEGIN_MARKER, pos)) !== -1) {
    beginPositions.push(pos)
    pos += BEGIN_MARKER.length
  }
  pos = 0
  while ((pos = src.indexOf(END_MARKER, pos)) !== -1) {
    endPositions.push(pos)
    pos += END_MARKER.length
  }
  if (beginPositions.length === 0 && endPositions.length === 0) {
    return { state: 'absent', beginIdx: -1, endIdx: -1, block: '', count: 0, duplicateCount: 0 }
  }
  if (beginPositions.length > 1 || endPositions.length > 1) {
    return {
      state: 'duplicate',
      beginIdx: beginPositions[0] ?? -1,
      endIdx: endPositions[0] ?? -1,
      block: '',
      count: beginPositions.length,
      duplicateCount: Math.max(beginPositions.length, endPositions.length) - 1,
    }
  }
  if (beginPositions.length === 0 || endPositions.length === 0) {
    return {
      state: 'unclosed',
      beginIdx: beginPositions[0] ?? -1,
      endIdx: endPositions[0] ?? -1,
      block: '',
      count: beginPositions.length,
      duplicateCount: 0,
    }
  }
  const beginIdx = beginPositions[0]
  const endIdx = endPositions[0]
  if (endIdx <= beginIdx) {
    return { state: 'inverted', beginIdx, endIdx, block: '', count: 1, duplicateCount: 0 }
  }
  return {
    state: 'valid',
    beginIdx,
    endIdx,
    block: src.slice(beginIdx, endIdx + END_MARKER.length),
    count: 1,
    duplicateCount: 0,
  }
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
    const found = findManagedBlock(current)
    if (found.state === 'absent') {
      return { ok: true, path: targetPath, updated: false, reason: 'not-present' }
    }
    if (found.state !== 'valid') {
      return {
        ok: false,
        path: targetPath,
        updated: false,
        blockState: found.state,
        reason: found.state === 'duplicate' ? 'managed-block-duplicate' : 'managed-block-malformed',
      }
    }
    const before = current.slice(0, found.beginIdx).replace(/\n+$/, '')
    const after = current.slice(found.endIdx + END_MARKER.length).replace(/^\n+/, '')
    const next = before && after ? `${before}\n\n${after}` : (before || after)
    writeFileAtomic(targetPath, next ? next + '\n' : '', { backup: true })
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
  const found = findManagedBlock(content)
  if (found.state !== 'valid') {
    return {
      ok: found.state === 'absent',
      version,
      installedVersion: null,
      exists: false,
      outdated: false,
      blockState: found.state,
      bytes: 0,
      lines: 0,
      path: targetPath,
      violations: canonicalLint.violations,
      canonicalBytes: canonicalLint.bytes,
    }
  }

  const existingBlock = found.block
  const installedVersion = extractRuleVersion(existingBlock)
  const existingLint = lintRuleBlock(existingBlock)
  const outdated = installedVersion !== version || existingBlock.trim() !== canonicalBlock.trim()

  return {
    ok: existingLint.ok,
    version,
    installedVersion,
    exists: true,
    outdated,
    blockState: 'valid',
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
    if (options?.deliveryMode === 'shadow') {
      return {
        ok: true,
        path: targetPath,
        updated: false,
        skipped: true,
        bytes: 0,
        reason: 'shadow-mode',
      }
    }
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
    const variant = options?.variant === 'descriptive'
      ? 'descriptive'
      : (options?.variant === 'pointers' ? 'pointers' : 'search')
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

    // Write repo-local mirror for disaster recovery when requested or in a ledger workspace
    const mirrorPath = typeof options?.mirrorPath === 'string' && options.mirrorPath
      ? options.mirrorPath
      : (typeof options?.workspaceRoot === 'string' && isMemLedgerWorkspace(options.workspaceRoot)
        ? defaultRepoMirrorPath(options.workspaceRoot)
        : '')
    if (mirrorPath && options?.checkOnly !== true) {
      try {
        mkdirSync(dirname(mirrorPath), { recursive: true })
        writeFileAtomic(mirrorPath, ruleBlock + '\n')
      } catch { /* non-blocking mirror write */ }
    }

    // Failover target when host path is explicitly paired or defaulted at real host path
    const fallbackPath = typeof options?.fallbackPath === 'string' && options.fallbackPath
      ? options.fallbackPath
      : (targetPath === defaultAgentsMdPath() ? defaultAgentsHomePath() : '')

    const parent = dirname(targetPath)
    let hostWritable = true
    if (options?.simulateHostUnwritable === true) {
      hostWritable = false
    } else {
      try {
        if (!existsSync(parent)) {
          mkdirSync(parent, { recursive: true })
        }
      } catch {
        hostWritable = false
      }
    }

    const bytes = lint.bytes

    if (!hostWritable && fallbackPath && options?.checkOnly !== true) {
      try {
        const fbParent = dirname(fallbackPath)
        if (!existsSync(fbParent)) mkdirSync(fbParent, { recursive: true })
        const fbExists = existsSync(fallbackPath)
        const fbText = fbExists ? readFileSync(fallbackPath, 'utf-8') : ''
        if (!fbText.includes(BEGIN_MARKER)) {
          const nextFb = fbText ? `${fbText.replace(/\n+$/, '')}\n\n${ruleBlock}\n` : `${ruleBlock}\n`
          writeFileAtomic(fallbackPath, nextFb, { backup: fbExists })
        }
        return { ok: true, path: fallbackPath, updated: true, failover: true, bytes, version, reason: 'failover-created' }
      } catch (fbErr) {
        return { ok: false, path: targetPath, updated: false, bytes: 0, reason: fbErr instanceof Error ? fbErr.message : String(fbErr) }
      }
    }

    const cleanupFallback = () => {
      if (!fallbackPath || options?.checkOnly === true || !existsSync(fallbackPath)) return
      try {
        const fbRaw = readFileSync(fallbackPath, 'utf-8')
        if (fbRaw.includes(BEGIN_MARKER)) {
          removeAgentsRulesBlock(fallbackPath)
          if (readFileSync(fallbackPath, 'utf-8').trim() === '') {
            rmSync(fallbackPath, { force: true })
          }
        }
      } catch { /* best-effort */ }
    }

    if (!existsSync(targetPath)) {
      if (options?.checkOnly === true) {
        return { ok: true, path: targetPath, updated: false, outdated: false, bytes, version, reason: 'absent' }
      }
      try {
        writeFileAtomic(targetPath, ruleBlock + '\n')
        cleanupFallback()
        return { ok: true, path: targetPath, updated: true, outdated: false, bytes, version, reason: 'created' }
      } catch (err) {
        if (fallbackPath) {
          const fbParent = dirname(fallbackPath)
          if (!existsSync(fbParent)) mkdirSync(fbParent, { recursive: true })
          writeFileAtomic(fallbackPath, ruleBlock + '\n')
          return { ok: true, path: fallbackPath, updated: true, failover: true, bytes, version, reason: 'failover-created' }
        }
        throw err
      }
    }

    const currentContent = readFileSync(targetPath, 'utf-8')
    const found = findManagedBlock(currentContent)

    if (found.state === 'unclosed' || found.state === 'inverted' || found.state === 'duplicate') {
      return {
        ok: false,
        path: targetPath,
        updated: false,
        outdated: false,
        blockState: found.state,
        bytes: 0,
        version,
        reason: found.state === 'duplicate' ? 'managed-block-duplicate' : 'managed-block-malformed',
      }
    }

    if (found.state === 'valid') {
      const existingBlock = found.block
      const installedVersion = extractRuleVersion(existingBlock)
      const versionOutdated = installedVersion !== version
      if (existingBlock.trim() === ruleBlock.trim()) {
        cleanupFallback()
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
        currentContent.slice(0, found.beginIdx) + ruleBlock + currentContent.slice(found.endIdx + END_MARKER.length)
      writeFileAtomic(targetPath, newContent, { backup: true })
      cleanupFallback()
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
        writeFileAtomic(targetPath, ruleBlock + '\n', { backup: true })
        return { ok: true, path: targetPath, updated: true, outdated: true, bytes, version, reason: 'legacy-upgraded' }
      }
    }

    if (options?.checkOnly === true) {
      return { ok: true, path: targetPath, updated: false, outdated: false, bytes: 0, version, reason: 'not-present' }
    }
    const separator = currentContent.endsWith('\n') ? '\n' : '\n\n'
    writeFileAtomic(targetPath, currentContent + separator + ruleBlock + '\n', { backup: true })
    cleanupFallback()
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
