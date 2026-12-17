// eval-loop.js — Outcome-based zero-human evaluation & ROI computation (Phase 2B).
//
// Replaces manual 100-sample human grading with objective behavioral outcomes:
//   - Failure-to-Recall resolution vs repeat rate (`resolvedAfterHint` / `repeatAfterHint`)
//   - Advisory compliance vs overrides (`avoidedEdits` / `adoptedChecks` / `overriddenWarnings`)
//   - Contract regressions caught & resolved (`contractRegressionsCaught` / `regressionsResolved`)
//   - Machine verification & adversarial review coverage
//   - Full vs Shadow delivery arm comparison (`shadowStats`)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LedgerManager } from './ledger-manager.js'
import { readMachineVerified } from './machine-verify.js'
import { modelRegistry } from './ml-model.js'
import { readAdversarialReviews, selectAdversarialCandidates } from './review.js'
import { REVOKED_STATUSES } from './schema.js'
import { statsRegistry } from './stats.js'
import { liveEntries } from './supersede.js'
import { resolveStorageRoot } from './vault.js'

export const EVAL_REPORT_RELATIVE = join('docs', '.memledger', 'eval-report.json')

export function evalReportPathOf(root) {
  return join(resolveStorageRoot(root), EVAL_REPORT_RELATIVE)
}

function readStatsData(root) {
  try {
    const key = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const inMem = statsRegistry?._byRoot?.get?.(key)
    if (inMem) {
      return {
        feedback: { ...inMem.feedback },
        cumulative: { ...inMem.cumulative },
        shadowStats: { ...inMem.shadowStats },
        adversarialReviews: { ...inMem.adversarialReviews },
        timr: inMem.timrStats(),
      }
    }
  } catch { /* fall through */ }
  const p = join(resolveStorageRoot(root), 'docs', '.memledger-stats.json')
  if (!existsSync(p)) {
    return { feedback: {}, cumulative: {}, shadowStats: {}, adversarialReviews: {}, timr: { status: 'insufficient', turns: 0, mismatches: 0, rate: 0 } }
  }
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'))
    return {
      feedback: raw.feedback || {},
      cumulative: raw.cumulative || {},
      shadowStats: raw.shadowStats || {},
      adversarialReviews: raw.adversarialReviews || {},
      timr: { status: 'insufficient', turns: 0, mismatches: 0, rate: 0 },
    }
  } catch {
    return { feedback: {}, cumulative: {}, shadowStats: {}, adversarialReviews: {}, timr: { status: 'insufficient', turns: 0, mismatches: 0, rate: 0 } }
  }
}

export function computeAutoEval(root, options = {}) {
  const manager = new LedgerManager(root)
  const primary = manager.readPrimaryEntries()
  const live = liveEntries(primary).filter((e) => !REVOKED_STATUSES.has(e.status))
  const mvMap = readMachineVerified(root)
  const reviewsMap = readAdversarialReviews(root)
  const statsData = readStatsData(root)

  const cum = statsData.cumulative || {}
  const fb = statsData.feedback || {}
  const resolved = Math.max(Number(fb.resolvedAfterHint ?? 0), Number(cum.resolvedAfterHint ?? 0))
  const repeat = Math.max(Number(fb.repeatAfterHint ?? 0), Number(cum.repeatAfterHint ?? 0))
  const avoided = Math.max(Number(fb.avoidedEdits ?? 0), Number(cum.avoidedEdits ?? 0))
  const adopted = Math.max(Number(fb.adoptedChecks ?? 0), Number(cum.adoptedChecks ?? 0))
  const regResolved = Math.max(Number(fb.regressionsResolved ?? 0), Number(cum.regressionsResolved ?? 0))
  const overridden = Math.max(Number(fb.overriddenWarnings ?? 0), Number(cum.overriddenWarnings ?? 0))

  const positives = resolved + avoided + adopted + regResolved
  const negatives = repeat + overridden
  const totalOutcomes = positives + negatives
  const outcomeAccuracy = totalOutcomes > 0 ? Number((positives / totalOutcomes).toFixed(4)) : null
  const repeatRate = (resolved + repeat) > 0 ? Number((repeat / (resolved + repeat)).toFixed(4)) : null

  let machineVerifiedCount = 0
  let operatorApprovedCount = 0
  for (const e of live) {
    if (e.approval === 'approved') operatorApprovedCount += 1
    else if (mvMap.has(e.id)) machineVerifiedCount += 1
  }
  const verifiedTotal = machineVerifiedCount + operatorApprovedCount
  const coverageRatio = live.length > 0 ? Number((verifiedTotal / live.length).toFixed(4)) : 1

  let revPassed = 0
  let revChallenged = 0
  let revNeedsEv = 0
  for (const r of reviewsMap.values()) {
    if (r.verdict === 'pass') revPassed += 1
    else if (r.verdict === 'challenged') revChallenged += 1
    else revNeedsEv += 1
  }
  const revTotal = reviewsMap.size

  const sh = statsData.shadowStats || {}
  const fullOut = Number(sh.fullOutcomes ?? 0)
  const fullErr = Number(sh.fullErrors ?? 0)
  const shadowOut = Number(sh.shadowOutcomes ?? 0)
  const shadowErr = Number(sh.shadowErrors ?? 0)
  const shadowReady = fullOut >= 5 && shadowOut >= 5
  const fullErrRate = fullOut > 0 ? Number((fullErr / fullOut).toFixed(4)) : null
  const shadowErrRate = shadowOut > 0 ? Number((shadowErr / shadowOut).toFixed(4)) : null
  const absoluteReduction = shadowReady
    ? Number((shadowErrRate - fullErrRate).toFixed(4))
    : null
  const errorReduction = shadowReady && shadowErrRate > 0
    ? Number(((shadowErrRate - fullErrRate) / shadowErrRate).toFixed(4))
    : null
  let shadowZScore = null
  if (shadowReady) {
    const pooled = (fullErr + shadowErr) / (fullOut + shadowOut)
    const se = Math.sqrt(pooled * (1 - pooled) * (1 / fullOut + 1 / shadowOut))
    if (se > 0) shadowZScore = Number(((shadowErrRate - fullErrRate) / se).toFixed(3))
  }
  const shadowVerdict = !shadowReady
    ? 'insufficient'
    : absoluteReduction >= 0.05
      ? 'effective'
      : absoluteReduction <= -0.05
        ? 'regression'
        : 'neutral'

  const mlModel = modelRegistry.get(root).summary()
  const noisyEntries = Object.entries(fb.noisyEntries || {})
    .map(([id, rec]) => ({
      entryId: id,
      repeatAfterHint: Number(rec?.repeatAfterHint ?? 0),
      overridden: Number(rec?.overridden ?? 0),
      total: Number(rec?.repeatAfterHint ?? 0) + Number(rec?.overridden ?? 0),
    }))
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, 10)

  let highRiskUncoveredBacklog = 0
  try {
    const sel = selectAdversarialCandidates(root, { primaryEntries: primary, reviewsMap, mvMap, onlyHighRisk: true, uncoveredOnly: true })
    highRiskUncoveredBacklog = sel.candidates.length
  } catch { /* best-effort */ }

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    root,
    outcomes: {
      positives,
      negatives,
      totalOutcomes,
      outcomeAccuracy,
      repeatRate,
      breakdown: {
        resolvedAfterHint: resolved,
        repeatAfterHint: repeat,
        avoidedEdits: avoided,
        adoptedChecks: adopted,
        overriddenWarnings: overridden,
        regressionsResolved: regResolved,
      },
      noisyEntries,
    },
    verificationCoverage: {
      liveEntries: live.length,
      machineVerifiedCount,
      operatorApprovedCount,
      coverageRatio,
    },
    adversarialReview: {
      total: revTotal,
      passed: revPassed,
      challenged: revChallenged,
      needsEvidence: revNeedsEv,
      subagentRuns: Number(statsData.adversarialReviews?.subagentRuns ?? 0),
      highRiskUncoveredBacklog,
      passRate: revTotal > 0 ? Number((revPassed / revTotal).toFixed(4)) : null,
    },
    shadowComparison: {
      status: shadowReady ? 'ready' : 'insufficient',
      verdict: shadowVerdict,
      minSamplesPerArm: 5,
      fullOutcomes: fullOut,
      fullErrors: fullErr,
      fullErrorRate: fullErrRate,
      shadowOutcomes: shadowOut,
      shadowErrors: shadowErr,
      shadowErrorRate: shadowErrRate,
      absoluteReduction,
      errorReduction,
      zScore: shadowZScore,
    },
    timr: statsData.timr,
    mlModel,
  }

  if (options.persist !== false) {
    const p = evalReportPathOf(root)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(report, null, 2) + '\n', 'utf-8')
  }

  const accText = outcomeAccuracy !== null ? `${Math.round(outcomeAccuracy * 1000) / 10}%` : '样本不足'
  const covText = `${verifiedTotal}/${live.length} (${Math.round(coverageRatio * 100)}%)`
  const revText = revTotal > 0 ? `${revPassed}/${revTotal} 通过` : '未运行'
  const shadowText = shadowReady
    ? ` · Shadow=${shadowVerdict}(降错${errorReduction !== null ? Math.round(errorReduction * 100) + '%' : '0%'})`
    : ''
  return {
    ok: true,
    ...report,
    message: `📈 自动 Eval 报告：结局准确率=${accText}（${positives}+/${negatives}-） · 可信覆盖=${covText} · 对抗复核=${revText} · ML样本=${mlModel.sampleCount}（${mlModel.ready ? '已激活' : '预热中'}）${shadowText}`,
  }
}
