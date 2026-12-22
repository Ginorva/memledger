// constraint-count.js — Effective constraint count, judge sensitivity bands,
// and 3-segment contract score splitting (#21, #10).
//
// Grounded in arXiv 2612.29096 ("Count the constraints, not the tests") and
// 2612.28614 (judge sensitivity). Pure functions only — never spawns commands
// and never modifies `hashCases` or the legacy `score` calculation.

export const SEGMENTS = ['routing', 'adherence', 'scope']

/**
 * Extract the binary outcome vector for one case across sampled runs.
 * Each run is an object mapping `caseId -> boolean` (or `{ ok: boolean }`).
 */
export function outcomeVector(caseId, runs = []) {
  const vec = []
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run !== 'object') continue
    const val = run[caseId]
    if (typeof val === 'boolean') vec.push(val ? '1' : '0')
    else if (val && typeof val.ok === 'boolean') vec.push(val.ok ? '1' : '0')
  }
  return vec.join('')
}

/**
 * Count distinct outcome vectors across cases (the paper's "effective constraint count").
 * Returns `null` when there are 0 runs/samples — "unmeasured" MUST NOT be reported as 0.
 */
export function effectiveConstraintCount(caseIds = [], runs = []) {
  const ids = Array.isArray(caseIds) ? caseIds.filter(Boolean) : []
  const runList = Array.isArray(runs) ? runs : []
  if (ids.length === 0 || runList.length === 0) return null
  const distinct = new Set()
  for (const id of ids) {
    const vec = outcomeVector(id, runList)
    if (vec.length > 0) distinct.add(vec)
  }
  return distinct.size === 0 ? null : distinct.size
}

/**
 * Fraction of tests that are behaviorally indistinguishable from another test.
 * Returns `null` when unmeasured.
 */
export function redundancyRatio(caseCount, effectiveCount) {
  if (!Number.isFinite(caseCount) || caseCount <= 0) return null
  if (!Number.isFinite(effectiveCount) || effectiveCount < 0) return null
  return Number(((caseCount - effectiveCount) / caseCount).toFixed(4))
}

/**
 * Judge sensitivity band. With fewer than 2 distinct judges, returns
 * `{ measured: false, band: null }` — never reports unmeasured as 0 sensitivity.
 */
export function judgeSensitivity(judgeScores = []) {
  const nums = (Array.isArray(judgeScores) ? judgeScores : []).filter((n) => Number.isFinite(n))
  if (nums.length < 2) {
    return { measured: false, min: null, max: null, spread: null, band: null }
  }
  const min = Math.min(...nums)
  const max = Math.max(...nums)
  const spread = Number((max - min).toFixed(4))
  return { measured: true, min, max, spread, band: [min, max] }
}

/**
 * Classify a contract case into one of `routing | adherence | scope` without
 * modifying `hashCases`. Honors an explicit valid `c.segment` when present.
 */
export function classifyCaseSegment(c) {
  if (c && typeof c.segment === 'string' && SEGMENTS.includes(c.segment)) {
    return c.segment
  }
  const text = `${c?.title || ''} ${(Array.isArray(c?.covers) ? c.covers.join(' ') : '')}`.toLowerCase()
  if (/scope|fence|围栏|越界|隔离|路由准入|allow|auth|loopback|branch/.test(text)) return 'scope'
  if (/route|routing|dispatch|select|选测|导航|定位|search|check|recall|命中/.test(text)) return 'routing'
  return 'adherence'
}

/**
 * Split scored run results into `{ routing, adherence, scope }` sub-scores (#10).
 * Empty segments report `score: null` (never a fake 100 or 0).
 */
export function splitSuiteScores(results = [], cases = []) {
  const caseById = new Map()
  for (const c of Array.isArray(cases) ? cases : []) {
    if (c?.id) caseById.set(c.id, c)
  }
  const buckets = {
    routing: { passed: 0, total: 0, weightPassed: 0, weightTotal: 0, score: null },
    adherence: { passed: 0, total: 0, weightPassed: 0, weightTotal: 0, score: null },
    scope: { passed: 0, total: 0, weightPassed: 0, weightTotal: 0, score: null },
  }
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || r.status === 'flaky') continue
    const def = caseById.get(r.id) || r
    const seg = classifyCaseSegment(def)
    const w = Number.isFinite(r.weight) ? r.weight : 1
    buckets[seg].total += 1
    buckets[seg].weightTotal += w
    if (r.ok) {
      buckets[seg].passed += 1
      buckets[seg].weightPassed += w
    }
  }
  for (const seg of SEGMENTS) {
    const b = buckets[seg]
    b.score = b.weightTotal === 0 ? null : Math.round((b.weightPassed / b.weightTotal) * 100)
  }
  return buckets
}

/**
 * Build combined constraint & judge diagnostic summary for a suite run.
 */
export function summarizeConstraintMetrics(caseIds = [], options = {}) {
  const runs = Array.isArray(options?.runs) ? options.runs : []
  const eff = effectiveConstraintCount(caseIds, runs)
  const ratio = redundancyRatio(caseIds.length, eff)
  const sens = judgeSensitivity(options?.judgeScores)
  return {
    effectiveConstraints: eff,
    redundancyRatio: ratio,
    scoreBand: sens.measured ? sens.band : null,
    judgeSensitivity: sens,
  }
}
