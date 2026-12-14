// Smoke test for rule action applicability (`appliesWhen` / `notWhen`), coverage evaluation,
// and phased enforcement (12-11 #1, arXiv 2612.14628 Remit & dsh-procedures 1.8.0).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { appliesTo, coverageOf, lintCoverage, auditCoverage } from '../lib/rule-coverage.js'
import { selectInjectedRules } from '../lib/inject-rules.js'
import { lintRuleBlock } from '../lib/rule-lint.js'
import { canonicalEntryHash, setEntryApproval, evaluateApproval } from '../lib/approval.js'
import { LedgerManager } from '../lib/ledger-manager.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-rule-coverage')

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
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(LAB, 'lib'), { recursive: true })
  mkdirSync(join(LAB, 'test'), { recursive: true })
  writeFileSync(join(LAB, 'lib', 'auth.js'), 'export function login() { return true }\n', 'utf-8')
  writeFileSync(join(LAB, 'test', 'auth.mjs'), 'console.log("ok")\n', 'utf-8')

  try {
    const scopedRule = {
      id: 'CL-20261211-01',
      date: '2026-12-11',
      appliesWhen: ['lib/**', 'auth'],
      notWhen: ['test/**', 'dry-run'],
    }

    // 1. notWhen takes precedence over appliesWhen
    check('1. notWhen match disqualifies entry even when appliesWhen matches', appliesTo(scopedRule, 'test/auth.mjs') === false)

    // 2. appliesWhen non-empty with no match returns false
    check('2. non-matching action returns false when appliesWhen is declared', appliesTo(scopedRule, 'docs/README.md') === false)

    // 3. Empty appliesWhen & notWhen defaults to true (legacy compatibility)
    check('3. empty appliesWhen & notWhen applies unconditionally', appliesTo({ id: 'CL-OLD' }, 'docs/README.md') === true)

    // 4. selectInjectedRules without action matches legacy behavior identically; with action filters cleanly
    const rulesPool = [
      { id: 'CL-A', _score: 0.9, appliesWhen: ['lib/**'], notWhen: ['test/**'] },
      { id: 'CL-B', _score: 0.8, appliesWhen: ['docs/**'] },
    ]
    const defaultSel = selectInjectedRules(rulesPool, 4)
    const actionSel = selectInjectedRules(rulesPool, 4, 'lib/auth.js')
    check(
      '4. selectInjectedRules preserves default behavior and filters when action is given',
      defaultSel.selected.length === 2 &&
        actionSel.selected.length === 1 &&
        actionSel.selected[0].id === 'CL-A',
      JSON.stringify({ defaultSel, actionSel }),
    )

    // 5. coverageOf detects uncovered actions cleanly
    const covHit = coverageOf(rulesPool, 'lib/auth.js')
    const covMiss = coverageOf(rulesPool, 'scripts/deploy.sh')
    check(
      '5. coverageOf reports covered vs uncovered accurately',
      covHit.covered === true && covHit.by[0] === 'CL-A' && covMiss.uncovered === true,
      JSON.stringify({ covHit, covMiss }),
    )

    // 6. lintCoverage catches missing-applies-when and dead-applies-when
    const lintRes = lintCoverage(
      [{ id: 'CL-NO', appliesWhen: [] }, { id: 'CL-DEAD', appliesWhen: ['never-seen'] }],
      ['lib/auth.js'],
    )
    check(
      '6. lintCoverage catches missing and dead appliesWhen',
      !lintRes.ok &&
        lintRes.issues.some((i) => i.code === 'missing-applies-when') &&
        lintRes.issues.some((i) => i.code === 'dead-applies-when'),
      JSON.stringify(lintRes),
    )

    // 7. auditCoverage phased enforcement: post-cutoff missing -> error, pre-cutoff -> warning
    const audit = auditCoverage(
      [
        { id: 'CL-LEGACY', date: '2026-11-01' },
        { id: 'CL-NEW', date: '2027-01-05' },
        { id: 'CL-OK', date: '2027-01-05', appliesWhen: ['lib/**'] },
      ],
      { legacyCutoff: '2026-12-31' },
    )
    check(
      '7. auditCoverage enforces post-cutoff errors and pre-cutoff warnings',
      !audit.ok &&
        audit.errors.length === 1 &&
        audit.errors[0].entryId === 'CL-NEW' &&
        audit.warnings.length === 1 &&
        audit.warnings[0].entryId === 'CL-LEGACY',
      JSON.stringify(audit),
    )

    // 8. End-to-end ledger_add + markdown round-trip + ledger_check uncovered + approvedSha256 invariant
    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
    const registered = new Map()
    mod.apply({
      effect: (fn) => fn(),
      get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
      logger: () => ({ warn: () => {} }),
    })
    const addTool = registered.get('ledger_add')
    const checkTool = registered.get('ledger_check')
    const verifyTool = registered.get('ledger_verify')

    const addRes = await addTool.execute({
      root: LAB,
      title: '仅在认证模块生效的鉴权规则',
      type: '决策',
      status: '已落地',
      anchor: 'lib/auth.js::login',
      why: '限定在 lib/auth 模块生效',
      appliesWhen: ['lib/auth'],
      notWhen: ['test/**'],
      keywords: ['鉴权规则', 'login'],
    }, { agent: { id: 'ses-cov' } })

    setEntryApproval(LAB, addRes.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const persisted = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === addRes.entryId)
    const chkUncovered = await checkTool.execute({ root: LAB, paths: ['scripts/other.js'] })
    const chkCovered = await checkTool.execute({ root: LAB, paths: ['lib/auth.js'] })
    const verRes = await verifyTool.execute({ root: LAB, legacyCutoff: '2026-01-01' })
    check(
      '8. persisted appliesWhen/notWhen round-trip, verdict=uncovered on unmatched path, approvedSha256 intact',
      persisted?.appliesWhen?.includes('lib/auth') &&
        persisted?.notWhen?.includes('test/**') &&
        persisted?.approvedSha256 === canonicalEntryHash(persisted) &&
        evaluateApproval(persisted).state === 'approved' &&
        chkUncovered.verdicts[0].verdict === 'uncovered' &&
        chkCovered.verdicts[0].verdict === 'already-done' &&
        Boolean(verRes.coverageAudit),
      JSON.stringify({ persisted, chkUncovered: chkUncovered.verdicts[0], chkCovered: chkCovered.verdicts[0] }),
    )

    // 9. rule-lint unscoped-assertion emits warning without blocking
    const lintWarn = lintRuleBlock('凡是改动代码一律必须先问过人。', { variant: 'search' })
    check(
      '9. rule-lint flags unscoped-assertion as warning without blocking',
      lintWarn.ok === true && lintWarn.warnings.some((w) => w.rule === 'unscoped-assertion'),
      JSON.stringify(lintWarn),
    )

    console.log(failures === 0 ? '\nALL RULE COVERAGE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
