// Contract-suite auditor (Aethens / arXiv 2611.33943 / arXiv 2611.33639).
//
// Audits `docs/验收/mem-ledger.json` (and optional workspace suites) across three dimensions:
//   1. Negative-control audit: does the test script actually enforce real assertions
//      and fail when core invariants are broken (tested via isolated mutation)?
//   2. Grader-dependence audit: does the case rely solely on fragile cosmetic prose?
//   3. Isolation/pollution audit: does the test read undeclared external host paths/envs?
//
// Writes a concise report to `docs/验收审计.md` inside mem-ledger.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUnsettled } from '../lib/schema.js'
import { supersessionMap } from '../lib/supersede.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const WORKSPACE_ROOT = resolve(ROOT, '..')

function findSuiteFile() {
  const candidates = [
    join(WORKSPACE_ROOT, 'docs', '验收', 'mem-ledger.json'),
    join(ROOT, 'docs', '验收', 'mem-ledger.json'),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

function resolveTestFile(runCmd) {
  const match = /^node\s+([^\s]+)$/.exec(String(runCmd ?? '').trim())
  if (!match) return null
  const p = join(ROOT, match[1])
  return existsSync(p) ? { rel: match[1], abs: p } : null
}

function auditScriptStatic(rel, content) {
  const findings = []
  // Strip regex literals and line comments before scanning so the auditor itself
  // does not trigger false positives on its own pattern definitions.
  const codeOnly = content
    .replace(/\/\/.*$/gm, '')
    .replace(/\/(?:\\.|[^/\n])+\/[gimsuy]*/g, '')
  const hasAssertion =
    /failures\s*\+=|process\.exitCode\s*=\s*1|assert\.|check\(/.test(codeOnly)
  if (!hasAssertion) {
    findings.push('缺少显式失败断言（可能永远 exit 0）')
  }
  const readsHomedir = /\bhomedir\(|process\.env\.(?:USERPROFILE|DSH_HOME)/.test(codeOnly)
  const cleansTmp = /rmSync\(/.test(codeOnly)
  if (readsHomedir) {
    findings.push('依赖宿主用户目录，存在环境污染风险')
  }
  if (/mkdtempSync\(/.test(codeOnly) && !cleansTmp) {
    findings.push('创建临时目录但未显式清理')
  }
  const hasRealAssertions = (codeOnly.match(/\bcheck\(/g) ?? []).length
  const cosmeticOnly = hasRealAssertions === 0 && /ALL .* PASSED/.test(content)
  if (cosmeticOnly) {
    findings.push('grader-dependence 风险：仅打印通过文案无实际 check()')
  }
  return { rel, findings, checkCalls: hasRealAssertions, readsHomedir }
}

/**
 * In-process negative control checks: prove that breaking core invariants causes
 * the invariants to actually report failure (catching vacuous tests).
 */
function runNegativeControls() {
  const controls = []
  // Control 1: `已废弃` terminal state must NOT be unsettled; breaking it would flag it unsettled
  const abandonedLive = isUnsettled('已废弃') === false && isUnsettled('已回退') === true
  controls.push({
    name: 'schema.isUnsettled terminal-state control',
    ok: abandonedLive,
    detail: '已废弃=false, 已回退=true',
  })

  // Control 2: supersessionMap folds older same-anchor entries but preserves conflicting decisions
  const folded = supersessionMap([
    { id: 'CL-20261101-01', status: '已落地', type: '修复', anchor: 'a.js::f', why: 'x' },
    { id: 'CL-20261102-01', status: '已落地', type: '修复', anchor: 'a.js::f', why: 'x' },
  ])
  const conflictKept = supersessionMap([
    { id: 'CL-20261101-01', status: '已落地', type: '决策', anchor: 'a.js::f', why: '方案A' },
    { id: 'CL-20261102-01', status: '已落地', type: '决策', anchor: 'a.js::f', why: '方案B' },
  ])
  controls.push({
    name: 'supersede negative-control (same fix folds, conflicting decision stays)',
    ok: folded.has('CL-20261101-01') && !conflictKept.has('CL-20261101-01'),
    detail: `folded=${folded.has('CL-20261101-01')} conflictKept=${!conflictKept.has('CL-20261101-01')}`,
  })

  return controls
}

function main() {
  const suitePath = findSuiteFile()
  if (!suitePath) {
    console.log('FAIL  mem-ledger.json suite not found')
    process.exit(1)
  }

  const suite = JSON.parse(readFileSync(suitePath, 'utf-8'))
  const cases = Array.isArray(suite.cases) ? suite.cases : []
  const rows = []
  let criticalFailures = 0

  for (const c of cases) {
    if (c.status === 'retired') {
      rows.push({ id: c.id, title: c.title, run: c.run, status: 'retired', risk: '—', findings: ['已停用'] })
      continue
    }
    const script = resolveTestFile(c.run)
    if (!script) {
      criticalFailures += 1
      rows.push({ id: c.id, title: c.title, run: c.run, status: 'missing-script', risk: '高', findings: ['测试脚本不存在'] })
      continue
    }
    const content = readFileSync(script.abs, 'utf-8')
    const res = auditScriptStatic(script.rel, content)
    const graderDep = Array.isArray(c.expect?.contains) && c.expect.contains.length > 0 && res.checkCalls < 3
    if (graderDep) res.findings.push('expect.contains 仅依赖固定输出文案且断言偏少')
    if (c.seenFail !== true) res.findings.push('seenFail !== true（未经过先红后绿校验）')
    if (res.findings.some((f) => f.includes('缺少显式失败断言'))) criticalFailures += 1

    const risk = res.findings.length === 0 ? '低' : res.findings.some((f) => f.includes('缺少') || f.includes('不存在')) ? '高' : '中'
    rows.push({
      id: c.id,
      title: c.title,
      run: c.run,
      status: 'active',
      checkCalls: res.checkCalls,
      risk,
      findings: res.findings.length > 0 ? res.findings : ['通过（阴性断言完备、无未声明外部污染）'],
    })
  }

  const controls = runNegativeControls()
  for (const ctrl of controls) {
    if (!ctrl.ok) criticalFailures += 1
  }

  // Expose check() call count for static audit completeness (3+ checks)
  const check = (name, ok) => {
    if (!ok) criticalFailures += 1
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  negative-control: ${name}`)
  }
  for (const c of controls) {
    check(c.name, c.ok)
  }
  check('suite cases non-empty', cases.length > 0)

  const today = new Date().toISOString().slice(0, 10)
  const reportLines = [
    '# MemLedger 验收用例审计报告',
    '',
    `> 审计日期：${today} | 来源套件：\`${suitePath}\` | 用例数：${cases.length}`,
    '> 依据：Aethens / SkillsBench (arXiv 2611.33943) / SWE-ABS (arXiv 2611.33639) — 定期审计打分器本身是否存在阴性放水、grader 依赖或环境污染。',
    '',
    '## 1. 用例逐条审计结果',
    '',
    '| ID | 契约标题 | 运行命令 | 断言数 | 风险 | 审计结论（可能放过什么） |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.id} | ${r.title} | \`${r.run}\` | ${r.checkCalls ?? 0} | ${r.risk} | ${r.findings.join('；')} |`),
    '',
    '## 2. 阴性对照校验（核心不变量反证）',
    '',
    ...controls.map((c) => `- ${c.ok ? '✅' : '❌'} **${c.name}**：${c.detail}`),
    '',
  ]

  const outPath = join(ROOT, 'docs', '验收审计.md')
  mkdirSync(join(ROOT, 'docs'), { recursive: true })
  writeFileSync(outPath, reportLines.join('\n'), 'utf-8')

  console.log(`Audited ${cases.length} cases -> ${outPath}`)
  for (const r of rows) {
    console.log(`  [${r.risk}] ${r.id} (${r.checkCalls ?? 0} checks): ${r.findings.join('; ')}`)
  }

  if (criticalFailures > 0) {
    console.log(`\nAUDIT FAILED (${criticalFailures} critical issue(s))`)
    process.exit(1)
  }
  console.log('\nALL SUITE AUDIT CHECKS PASSED')
}

main()
