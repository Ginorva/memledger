// patrol.js — Zero-token deterministic self-healing patrol (CL-20261028-05 compliant).
//
// Reads only structured telemetry & metadata (`docs/.memledger-stats.json`,
// `docs/.memledger-runs.jsonl`, `docs/验收/*.json`, AST anchor freshness, and
// write receipts). Never calls an LLM and never guesses `why` for historical commits.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { anchorFreshness, anchorPathsOf, normalizePath, samePath } from './anchors.js'
import { LedgerManager, reconcilePending } from './ledger-manager.js'
import {
  extractRunnableProbe,
  pruneStaleMachineVerified,
  readAnchorAliases,
  readMachineVerified,
  runEntryProbe,
  syncMachineVerifiedFromSuite,
  writeAnchorAlias,
} from './machine-verify.js'
import { statsRegistry } from './stats.js'
import {
  casesCovering,
  discoverPrograms,
  emptySuite,
  isTestPath,
  isValidProgramName,
  latestRun,
  listSuites,
  loadSuite,
  programOfEntry,
  saveSuite,
  unsafeReason,
  validateCase,
} from './suite.js'
import { anchorKeyOf, liveEntries, supersessionMap, entryKey } from './supersede.js'
import { REVOKED_STATUSES } from './schema.js'
import { resolveStorageRoot } from './vault.js'

export const PATROL_REPORT_RELATIVE = join('docs', '.memledger', 'patrol-report.json')

export function patrolReportPathOf(root) {
  return join(resolveStorageRoot(root), PATROL_REPORT_RELATIVE)
}

export function readPatrolReport(root) {
  const p = patrolReportPathOf(root)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf-8'))
  } catch {
    return null
  }
}

function readStatsSnapshotSafe(root) {
  try {
    const key = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const inMem = statsRegistry?._byRoot?.get?.(key)
    if (inMem && typeof inMem.snapshot === 'function') {
      return inMem.snapshot()
    }
  } catch { /* fall through */ }
  const statsPath = join(resolveStorageRoot(root), 'docs', '.memledger-stats.json')
  if (!existsSync(statsPath)) return null
  try {
    return JSON.parse(readFileSync(statsPath, 'utf-8'))
  } catch {
    return null
  }
}

function nextCaseId(suite) {
  let max = 0
  for (const c of suite.cases || []) {
    const match = /^C-(\d+)$/i.exec(c.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `C-${String(max + 1).padStart(3, '0')}`
}

/**
 * Run pending/待验证 runnable probes across primary entries.
 */
export async function runProbesOnPending(root, options = {}) {
  const manager = new LedgerManager(root)
  const primary = manager.readPrimaryEntries()
  const existingMv = readMachineVerified(root)
  const maxProbes = Number.isFinite(options.maxProbes) && options.maxProbes > 0 ? options.maxProbes : 10
  const results = []

  for (const entry of liveEntries(primary)) {
    if (results.length >= maxProbes) break
    if (entry.approval === 'rejected' || REVOKED_STATUSES.has(entry.status)) continue
    const needsVerify = entry.status === '待验证' || entry.status === '进行中' || !entry.approval || entry.approval === 'pending'
    if (!needsVerify) continue
    if (existingMv.has(entry.id) && !options.force) continue
    const cmd = extractRunnableProbe(entry)
    if (!cmd) continue
    const res = await runEntryProbe(root, entry)
    results.push(res)
  }
  return results
}

/**
 * Run a deterministic self-healing patrol on `root`.
 */
export async function runPatrol(root, options = {}) {
  const manager = new LedgerManager(root)
  const primary = manager.readPrimaryEntries()
  const live = liveEntries(primary)
  const supMap = supersessionMap(primary)

  // 1. Reconcile any stranded write receipts
  const pendingReconciled = reconcilePending(root)

  // 2. Prune stale machine-verified records & sync from latest suite runs
  const stalePruned = pruneStaleMachineVerified(root, primary)
  const suites = listSuites(root)
  const promotedFromSuites = []
  for (const suite of suites) {
    const last = latestRun(root, suite.program)
    if (!last) continue
    const ids = syncMachineVerifiedFromSuite(root, last, primary)
    for (const id of ids) {
      if (!promotedFromSuites.includes(id)) promotedFromSuites.push(id)
    }
  }

  // 3. Optional runnable probe verification for pending/待验证 entries
  const probeResults = options.runProbes === true
    ? await runProbesOnPending(root, options)
    : []

  // 4. Hotspot -> Antibody case drafts (repeated repairs, rollbacks, noisy failure echoes without suites)
  const statsSnap = readStatsSnapshotSafe(root)
  const noisyEntries = statsSnap?.feedback?.noisyEntries || {}
  const byAnchorKey = new Map()
  for (const e of primary) {
    const ak = anchorKeyOf(e)
    if (!ak) continue
    if (!byAnchorKey.has(ak)) byAnchorKey.set(ak, [])
    byAnchorKey.get(ak).push(e)
  }

  const discoveredPrograms = discoverPrograms(root)
  const defaultProgram = suites.length === 1
    ? suites[0].program
    : (discoveredPrograms.length === 1 ? discoveredPrograms[0].name : '')

  const antibodyDrafts = []
  const appliedDrafts = []
  const seenDraftAnchors = new Set()

  for (const e of live) {
    if (e.status === '已废弃') continue
    const paths = anchorPathsOf(e.anchor)
    if (paths.length === 0 || paths.every(isTestPath)) continue
    const ak = anchorKeyOf(e)
    const group = ak ? (byAnchorKey.get(ak) ?? [e]) : [e]
    const repeatCount = group.length
    const isRollback = e.status === '已回退'
    const isNoisy = (noisyEntries[e.id]?.repeatAfterHint ?? 0) >= 1
    if (!isRollback && repeatCount < 2 && !isNoisy) continue
    if (seenDraftAnchors.has(ak || paths[0])) continue

    const covering = casesCovering(root, paths)
    if (covering.length > 0) continue

    seenDraftAnchors.add(ak || paths[0])
    const program = programOfEntry(root, e) || defaultProgram
    const notContains = Array.isArray(e.signals) ? e.signals.slice(0, 5) : []
    const suggestedRun = extractRunnableProbe(e)
    const draft = {
      program,
      from: e.id,
      title: `防倒车契约：${String(e.title || e.id).slice(0, 60)}`,
      covers: [e.anchor],
      weight: isRollback ? 5 : 3,
      expect: {
        exit: 0,
        ...(notContains.length > 0 ? { notContains } : {}),
      },
      suggestedRun,
      reason: isRollback ? 'rollback-without-antibody' : isNoisy ? 'noisy-failure-echo' : `repeated-repair(${repeatCount}x)`,
    }
    antibodyDrafts.push(draft)

    if (options.applyDrafts === true && isValidProgramName(program) && suggestedRun && unsafeReason(suggestedRun) === '') {
      const suite = loadSuite(root, program) ?? emptySuite(program)
      const alreadyFrom = suite.cases.some((c) => c.from === e.id)
      const alreadyCovers = suite.cases.some((c) => c.status !== 'retired' && c.covers.some((cov) => samePath(cov.split('::')[0], paths[0])))
      if (!alreadyFrom && !alreadyCovers) {
        const candidate = {
          id: nextCaseId(suite),
          title: draft.title,
          from: draft.from,
          covers: draft.covers,
          run: suggestedRun,
          expect: draft.expect,
          weight: draft.weight,
          seenFail: false,
          status: 'active',
        }
        const chk = validateCase(candidate)
        if (chk.valid) {
          saveSuite(root, {
            ...suite,
            version: (suite.version || 0) + 1,
            cases: [...suite.cases, chk.case],
          })
          appliedDrafts.push({ program, caseId: chk.case.id, from: e.id })
        }
      }
    }
  }

  // 5. Anchor-rotated auto-rebind candidates (AST nearestSymbol / relocated scope)
  const existingAliases = readAnchorAliases(root)
  const anchorAliasCandidates = []
  const appliedAliases = []
  for (const e of primary) {
    if (supMap.has(entryKey(e)) || e.status !== '已落地') continue
    if (!e.anchor || !e.anchor.includes('::')) continue
    const fresh = anchorFreshness(root, e.anchor, { commit: e.commit })
    if (fresh.state !== 'renamed' || !fresh.nearestSymbol) continue
    const basePath = anchorPathsOf(e.anchor)[0]
    if (!basePath) continue
    const nextAnchor = `${basePath}::${fresh.nearestSymbol}`
    const nextFresh = anchorFreshness(root, nextAnchor)
    if (nextFresh.state !== 'alive') continue
    const method = fresh.scopeMatch === 'same-name-other-scope' ? 'scope-relocated' : 'ast-nearest'
    anchorAliasCandidates.push({
      entryId: e.id,
      from: e.anchor,
      to: nextAnchor,
      method,
      aliased: existingAliases.has(e.anchor),
    })
    if (options.applyAliases === true && !existingAliases.has(e.anchor)) {
      writeAnchorAlias(root, e.anchor, nextAnchor, method)
      appliedAliases.push({ entryId: e.id, from: e.anchor, to: nextAnchor, method })
    }
  }

  // 6. Operational diagnostics from .memledger-stats.json
  const diagSnap = statsSnap?.diagnostics && typeof statsSnap.diagnostics === 'object' ? statsSnap.diagnostics : statsSnap
  const turns = Number(diagSnap?.interfaceTurns ?? statsSnap?.interfaceTurns ?? 0)
  const mismatches = Number(diagSnap?.interfaceMismatches ?? statsSnap?.interfaceMismatches ?? 0)
  const diagnostics = {
    interfaceTurns: turns,
    interfaceMismatches: mismatches,
    timr: turns >= 10 ? +(mismatches / turns).toFixed(4) : null,
    mismatchByKind: diagSnap?.mismatchByKind ?? statsSnap?.mismatchByKind ?? {},
    writeNotLanded: Number(diagSnap?.writeNotLanded ?? statsSnap?.writeNotLanded ?? 0),
    recallExportFailed: Number(diagSnap?.recallExportFailed ?? statsSnap?.recallExportFailed ?? 0),
    ruleCoverageGaps: Number(diagSnap?.ruleCoverageGaps ?? statsSnap?.ruleCoverageGaps ?? 0),
    pendingReceiptsOpen: pendingReconciled.count,
  }

  const mvAfter = readMachineVerified(root)
  const aliasesAfter = readAnchorAliases(root)

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    root,
    summary: {
      primaryEntries: primary.length,
      machineVerifiedCount: mvAfter.size,
      anchorAliasCount: aliasesAfter.size,
      promotedFromSuitesCount: promotedFromSuites.length,
      probesRunCount: probeResults.length,
      probesPassedCount: probeResults.filter((r) => r.ok).length,
      stalePrunedCount: stalePruned.staleIds.length,
      antibodyDraftsCount: antibodyDrafts.length,
      appliedDraftsCount: appliedDrafts.length,
      anchorAliasCandidatesCount: anchorAliasCandidates.length,
      appliedAliasesCount: appliedAliases.length,
    },
    pendingReconciled,
    stalePruned,
    promotedFromSuites,
    probeResults,
    antibodyDrafts,
    appliedDrafts,
    anchorAliasCandidates,
    appliedAliases,
    diagnostics,
  }

  const reportPath = patrolReportPathOf(root)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf-8')

  const parts = [
    `🛰️ 确定性自愈巡检完成（台账 ${primary.length} 条 · 机器验签 ${mvAfter.size} 条 · 别名重绑 ${aliasesAfter.size} 条）`,
  ]
  if (promotedFromSuites.length > 0) parts.push(`✅ 从契约同步验签 ${promotedFromSuites.length} 条`)
  if (probeResults.length > 0) {
    const passed = probeResults.filter((r) => r.ok).length
    parts.push(`🔬 探针复核 ${passed}/${probeResults.length} 通过`)
  }
  if (stalePruned.staleIds.length > 0) parts.push(`🧹 清理失效验签 ${stalePruned.staleIds.length} 条`)
  if (appliedDrafts.length > 0) parts.push(`🛡️ 自动新增抗体契约 ${appliedDrafts.length} 条`)
  else if (antibodyDrafts.length > 0) parts.push(`📋 发现 ${antibodyDrafts.length} 处热点缺抗体草案（传 apply=true 自动补齐）`)
  if (appliedAliases.length > 0) parts.push(`🔗 自动重绑漂移锚点 ${appliedAliases.length} 条`)
  else if (anchorAliasCandidates.length > 0) parts.push(`🟠 发现 ${anchorAliasCandidates.length} 条可重绑漂移锚点（传 apply=true 自动重绑）`)
  if (diagnostics.timr !== null && diagnostics.timr > 0.1) {
    parts.push(`⚠️ TIMR 接口错配率 ${(diagnostics.timr * 100).toFixed(1)}%`)
  }

  return {
    ok: true,
    root,
    reportPath,
    ...report,
    message: parts.join('；'),
  }
}
