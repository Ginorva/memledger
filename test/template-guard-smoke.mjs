// Smoke test for output-side template variable guard `{{...}}` (12-10 #1).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TEMPLATE_GROUP, hasTemplateGroup, escapeTemplateGroups, scanTemplateGroups } from '../lib/template-guard.js'
import { buildRecallExportEntries, renderRecallExportMarkdown, writeRecallExport } from '../lib/recall-export.js'
import { buildFailureNote, scoreFailureMatch } from '../lib/failure-echo.js'
import { canonicalEntryHash } from '../lib/approval.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-template-guard')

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
  mkdirSync(join(LAB, 'src'), { recursive: true })
  writeFileSync(join(LAB, 'src', 'helm.yaml'), 'name: {{ .Values.app }}\n', 'utf-8')

  try {
    // 1. Isolated `{{` without closing `}}` is untouched
    const orphan = '这里只有左花括号 {{ 没有闭合'
    check('1. isolated {{ is neither detected nor escaped', !hasTemplateGroup(orphan) && escapeTemplateGroups(orphan) === orphan)

    // 2. Complete groups: {{foo}}, {{range .Mounts}}, nested {{a{{b}}c}}
    const g1 = escapeTemplateGroups('prefix {{foo}} suffix')
    const g2 = escapeTemplateGroups('helm {{range .Mounts}} item')
    const g3 = escapeTemplateGroups('nested {{a{{b}}c}} end')
    check(
      '2. complete template groups escaped with \\{\\{',
      hasTemplateGroup('{{foo}}') &&
        hasTemplateGroup('{{range .Mounts}}') &&
        hasTemplateGroup('{{a{{b}}c}}') &&
        g1 === 'prefix \\{\\{foo}} suffix' &&
        g2 === 'helm \\{\\{range .Mounts}} item' &&
        g3 === 'nested \\{\\{a\\{\\{b}}c}} end',
      JSON.stringify({ g1, g2, g3 }),
    )

    // 3. Escaped output contains zero matches for TEMPLATE_GROUP
    const reCheck = (s) => {
      TEMPLATE_GROUP.lastIndex = 0
      return !TEMPLATE_GROUP.test(s) && !hasTemplateGroup(s)
    }
    check('3. escaped strings no longer match TEMPLATE_GROUP', reCheck(g1) && reCheck(g2) && reCheck(g3))

    // 4. All characters other than {{ -> \{\{ remain verbatim
    const complex = '中文 prefix {{ .Values.name }} and {{orphan and suffix!'
    const escComplex = escapeTemplateGroups(complex)
    check(
      '4. restoring \\{\\{ -> {{ recovers exact original string',
      escComplex.replace(/\\\{\\\{/g, '{{') === complex,
      escComplex,
    )

    // 5. canonicalEntryHash untouched when entry contains {{...}}
    const baseEntry = {
      id: 'CL-20261210-01',
      title: 'Helm 模板 {{ .Values.x }} 修复',
      date: '2026-12-10',
      type: '修复',
      status: '已落地',
      repo: '本仓',
      signals: ['err {{ .Values.x }} missing'],
      why: '渲染时使用 {{range .Mounts}} 报错',
      anchor: 'src/helm.yaml::app',
      keywords: ['helm', 'template'],
    }
    const hBefore = canonicalEntryHash(baseEntry)

    // 6. scoreFailureMatch still matches raw error against stored signals
    const matchRes = scoreFailureMatch(baseEntry, 'Template error: err {{ .Values.x }} missing at chart')
    check('6. scoreFailureMatch still matches unescaped signals', matchRes.signalHits === 1 && matchRes.score > 0)

    // 7. buildFailureNote escapes {{...}} on output
    const note = buildFailureNote(baseEntry)
    check('7. buildFailureNote escapes template groups', reCheck(note) && note.includes('\\{\\{'), note)

    // 8. Export markdown contains audit summary and zero unescaped {{...}} groups
    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
    const registered = new Map()
    mod.apply({
      effect: (fn) => fn(),
      get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
      logger: () => ({ warn: () => {} }),
    })
    const addTool = registered.get('ledger_add')
    const checkTool = registered.get('ledger_check')
    const searchTool = registered.get('ledger_search')

    const addRes = await addTool.execute({
      root: LAB,
      title: baseEntry.title,
      type: baseEntry.type,
      status: baseEntry.status,
      anchor: baseEntry.anchor,
      why: baseEntry.why,
      signals: baseEntry.signals,
      keywords: baseEntry.keywords,
    }, { agent: { id: 'ses-tmpl' } })
    check('5b. entry added to disk without mutating stored signals', addRes.ok === true && hBefore === canonicalEntryHash(baseEntry))

    const records = buildRecallExportEntries(LAB)
    const findings = scanTemplateGroups(records)
    const md = renderRecallExportMarkdown(records)
    const jsonlRaw = readFileSync(join(LAB, 'docs', '记忆导出.jsonl'), 'utf-8')
    const ledgerRaw = readFileSync(join(LAB, 'docs', '变更台账.md'), 'utf-8')
    check(
      '8. export markdown includes audit summary and zero unescaped {{...}} groups (ledger stays verbatim)',
      findings.length > 0 &&
        md.includes('模板变量体检：') &&
        reCheck(md) &&
        reCheck(jsonlRaw) &&
        ledgerRaw.includes('{{ .Values.x }}'),
      JSON.stringify({ findingsCount: findings.length }),
    )

    // 9. stats.recordTemplateEscaped & search/check echo guard
    const srchRes = await searchTool.execute({ root: LAB, query: 'Helm', detail: true })
    const chkRes = await checkTool.execute({ root: LAB, paths: ['src/helm.yaml'] })
    writeRecallExport(LAB)
    const st = statsRegistry.get(LAB)
    check(
      '9. check/search echo escaped and stats.templateEscaped recorded',
      reCheck(srchRes.message) &&
        reCheck(chkRes.message) &&
        reCheck(srchRes.entries[0].title) &&
        st.templateEscaped > 0,
      JSON.stringify({ templateEscaped: st.templateEscaped }),
    )

    console.log(failures === 0 ? '\nALL TEMPLATE GUARD CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
