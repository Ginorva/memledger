import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BEGIN_MARKER,
  END_MARKER,
  INVISIBLE_UNICODE_RE,
  buildRuleBlock,
  ensureAgentsRulesInjected,
  hasUnsafeRuleContent,
  selectInjectedRules,
} from '../lib/inject-rules.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-inject')

let failures = 0
function check(title, condition, extra = '') {
  const prefix = condition ? '  PASS  ' : '  FAIL  '
  console.log(prefix + title + (extra ? ' -> ' + extra : ''))
  if (!condition) {
    failures += 1
    process.exitCode = 1
  }
}

rmSync(LAB, { recursive: true, force: true })
mkdirSync(LAB, { recursive: true })
const target = join(LAB, 'AGENTS.md')

try {
  console.log('fresh creation:')
  const searchBlock = buildRuleBlock('search')
  const pointersBlock = buildRuleBlock('pointers')
  check('search block stays compact (<= 1900)', searchBlock.length <= 1900, String(searchBlock.length))
  check('pointers block is at least 15% shorter than search block', pointersBlock.length <= searchBlock.length * 0.85, `${pointersBlock.length} vs ${searchBlock.length}`)
  check('pointers block does not tell agent to re-call ledger_check', !pointersBlock.includes('调 `ledger_check`'))
  check('search block uses concrete path triggers and bans line numbers', searchBlock.includes('lib/**/*.js') && searchBlock.includes('禁写行号'))

  const innerSearch = searchBlock.slice(BEGIN_MARKER.length, searchBlock.length - END_MARKER.length)
  const innerPointers = pointersBlock.slice(BEGIN_MARKER.length, pointersBlock.length - END_MARKER.length)
  check('inner blocks contain no nested <!--', !innerSearch.includes('<!--') && !innerPointers.includes('<!--'))
  check('inner blocks contain no invisible Unicode', !INVISIBLE_UNICODE_RE.test(innerSearch) && !INVISIBLE_UNICODE_RE.test(innerPointers))
  check('hasUnsafeRuleContent catches zero-width char', hasUnsafeRuleContent('hello\u200Bworld'))
  check('hasUnsafeRuleContent catches nested comment', hasUnsafeRuleContent('hello <!-- x -->'))

  const r1 = ensureAgentsRulesInjected(target)
  check('creates new file', r1.ok && r1.updated && r1.reason === 'created')
  check('contains begin marker', readFileSync(target, 'utf-8').includes(BEGIN_MARKER))
  check('contains end marker', readFileSync(target, 'utf-8').includes(END_MARKER))

  console.log('idempotency:')
  const r2 = ensureAgentsRulesInjected(target)
  check('up-to-date returns false for updated', r2.ok && !r2.updated && r2.reason === 'up-to-date')

  console.log('appends without overwriting custom user rules:')
  const customFile = join(LAB, 'CUSTOM_AGENTS.md')
  writeFileSync(customFile, '# My Custom Rules\n\nKeep this safe!\n', 'utf-8')
  const r3 = ensureAgentsRulesInjected(customFile)
  check('reports appended', r3.ok && r3.updated && r3.reason === 'appended')
  const content3 = readFileSync(customFile, 'utf-8')
  check('preserved custom content', content3.includes('# My Custom Rules') && content3.includes('Keep this safe!'))
  check('appended rule block', content3.includes(BEGIN_MARKER))

  console.log('updates outdated block in-place:')
  const modifiedContent = content3.replace('空间有地图', '老版文字已变更')
  writeFileSync(customFile, modifiedContent, 'utf-8')
  const r4 = ensureAgentsRulesInjected(customFile)
  check('refreshed block in-place', r4.ok && r4.updated && r4.reason === 'block-refreshed')
  const content4 = readFileSync(customFile, 'utf-8')
  check('still preserved custom rules', content4.includes('# My Custom Rules'))
  check('restored official block text', content4.includes('空间有地图'))

  console.log('conditional workspace injection (0-cost for non-ledger workspaces):')
  const nonLedgerRepo = join(LAB, 'unrelated-repo')
  mkdirSync(nonLedgerRepo, { recursive: true })
  const condTarget = join(LAB, 'COND_AGENTS.md')
  writeFileSync(condTarget, '# User Global\n\n' + searchBlock + '\n', 'utf-8')
  const rSkipNoWrite = ensureAgentsRulesInjected(condTarget, { workspaceRoot: nonLedgerRepo })
  check('non-ledger workspace skips without writing', rSkipNoWrite.ok && rSkipNoWrite.skipped === true && rSkipNoWrite.bytes === 0 && !rSkipNoWrite.updated, JSON.stringify(rSkipNoWrite))
  const rSkipPrune = ensureAgentsRulesInjected(condTarget, { workspaceRoot: nonLedgerRepo, prune: true })
  check('prune=true cleans block for non-ledger workspace', rSkipPrune.ok && rSkipPrune.skipped === true && rSkipPrune.bytes === 0 && !readFileSync(condTarget, 'utf-8').includes(BEGIN_MARKER), JSON.stringify(rSkipPrune))

  console.log('anti-starvation 25% quota:')
  const sel = selectInjectedRules([
    { id: 'CL-1', _score: 0.99, lastInjectedAt: 300 },
    { id: 'CL-2', _score: 0.95, lastInjectedAt: 250 },
    { id: 'CL-3', _score: 0.90, lastInjectedAt: 200 },
    { id: 'CL-4', _score: 0.85, lastInjectedAt: 150 },
    { id: 'CL-OLD', _score: 0.20, lastInjectedAt: 10 },
  ], 4)
  check('anti-starvation reserves slot for oldest rule', sel.starvationGuardActive && sel.selected.some((e) => e.id === 'CL-OLD'), JSON.stringify(sel))

  if (failures === 0) console.log('ALL INJECTION CHECKS PASSED')
} finally {
  rmSync(LAB, { recursive: true, force: true })
}
