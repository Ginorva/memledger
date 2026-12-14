// Smoke test for E0-E4 evidence grades, suite run withholding, and ref normalization (12-07 #3).

import { evidenceGradeOf } from '../lib/schema.js'
import { gradeRun, formatRunMessage } from '../lib/suite.js'
import { normalizeEvidenceRefs, evaluateApproval, canonicalEntryHash } from '../lib/approval.js'

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function main() {
  // 1. evidenceGradeOf E0..E4 ladder
  const base = { id: 'CL-1', status: '已落地', approval: 'pending' }
  const g0 = evidenceGradeOf(base)
  const g1 = evidenceGradeOf({ ...base, approval: 'approved' })
  const g2 = evidenceGradeOf({ ...base, evidenceGrade: 'E2' })
  const g3 = evidenceGradeOf({ ...base, approval: 'approved' }, { suiteCoveredPassed: true })
  const g4 = evidenceGradeOf({ ...base, approval: 'approved' }, { suiteCoveredPassed: true, sessionHitCount: 2 })
  check(
    '1. evidenceGradeOf resolves E0 -> E1 -> E2 -> E3 -> E4 ladder',
    g0 === 'E0' && g1 === 'E1' && g2 === 'E2' && g3 === 'E3' && g4 === 'E4',
    JSON.stringify({ g0, g1, g2, g3, g4 }),
  )

  // 2. gradeRun withholds conclusion when unfinished case exists
  const gUnfinished = gradeRun({
    program: 'demo',
    cases: [{ id: 'C-1', ok: true, status: 'active' }, { id: 'C-2', ok: false, status: 'unfinished' }],
  })
  check('2. gradeRun withholds on unfinished case', gUnfinished.withheld === true && gUnfinished.reason === 'unfinished-case')

  // 3. gradeRun withholds conclusion when broken ratio exceeds threshold
  const gBroken = gradeRun({
    program: 'demo',
    cases: [
      { id: 'C-1', ok: true, status: 'active', exitCode: 0 },
      { id: 'C-2', ok: false, broken: true, exitCode: null },
    ],
  })
  const msgBroken = formatRunMessage({ program: 'demo', score: 50, ...gBroken, withheldReason: gBroken.reason, cases: [] })
  check(
    '3. gradeRun withholds on high broken ratio and formatRunMessage hides score',
    gBroken.withheld === true && msgBroken.includes('结论已扣住') && !msgBroken.includes('50'),
    msgBroken,
  )

  // 4. Clean run is not withheld
  const gClean = gradeRun({
    program: 'demo',
    cases: [{ id: 'C-1', ok: true, status: 'active', exitCode: 0 }],
  })
  check('4. clean run is not withheld', gClean.withheld === false && gClean.brokenRatio === 0)

  // 5. normalizeEvidenceRefs trims, deduplicates, and caps cleanly
  const refs = normalizeEvidenceRefs(['  ERR_A  ', '', 'ERR_B', 'ERR_A'])
  check('5. normalizeEvidenceRefs trims & deduplicates', refs.length === 2 && refs[0] === 'ERR_A' && refs[1] === 'ERR_B')

  // 6. evaluateApproval ignores whitespace differences in signals and exposes evidenceGrade
  const entryA = {
    id: 'CL-2',
    title: 't',
    date: '2026-12-07',
    type: '修复',
    status: '已落地',
    repo: '本仓',
    why: 'w',
    anchor: 'a::b',
    signals: ['ERR_A'],
    keywords: ['k1', 'k2'],
    approval: 'approved',
  }
  const hash = canonicalEntryHash(entryA)
  const evalTrim = evaluateApproval({ ...entryA, signals: ['  ERR_A  '], approvedSha256: hash }, { suiteCoveredPassed: true })
  check(
    '6. evaluateApproval trims signals before hashing & returns evidenceGrade=E3',
    evalTrim.state === 'approved' && evalTrim.evidenceGrade === 'E3',
    JSON.stringify(evalTrim),
  )

  console.log(failures === 0 ? '\nALL EVIDENCE GRADE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
