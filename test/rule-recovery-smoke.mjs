// Smoke test for rule-chain failover recovery, repo mirror, KV-prefix stability assertion,
// volatile-field-position lint, and injection cost telemetry (12-14 #2/#3).

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BEGIN_MARKER,
  buildRuleBlock,
  ensureAgentsRulesInjected,
  inspectRuleChain,
  ruleBlockPrefixOf,
} from '../lib/inject-rules.js'
import { lintRuleBlock } from '../lib/rule-lint.js'
import { statsRegistry } from '../lib/stats.js'
import { runCli } from '../lib/cli.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-rule-recovery')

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
  mkdirSync(join(LAB, 'docs'), { recursive: true })
  writeFileSync(join(LAB, 'docs', '变更台账.md'), '# 项目变更台账（append-only）\n<!-- 决策索引:BEGIN -->\n<!-- 决策索引:END -->\n<!-- 条目:BEGIN -->\n<!-- 条目:END -->\n', 'utf-8')

  const hostPath = join(LAB, 'home', '.dsh', 'AGENTS.md')
  const fallbackPath = join(LAB, 'home', '.agents', 'AGENTS.md')
  const mirrorPath = join(LAB, 'docs', '.memledger', 'agents-block.md')

  try {
    // 1. Normal host injection writes host + repo mirror and leaves fallback empty (total live path <= 1)
    const rNormal = ensureAgentsRulesInjected(hostPath, {
      workspaceRoot: LAB,
      fallbackPath,
      mirrorPath,
    })
    const cNormal = inspectRuleChain(LAB, { hostPath, fallbackPath, mirrorPath })
    check(
      '1. normal injection writes host & repo mirror while fallback stays absent',
      rNormal.ok && cNormal.hostPresent && !cNormal.fallbackPresent && cNormal.repoMirrorPresent && cNormal.recovery === 'host',
      JSON.stringify(cNormal),
    )

    // 2. Host unwritable -> failover writes fallback (~/.agents/AGENTS.md)
    rmSync(hostPath, { force: true })
    const rFailover = ensureAgentsRulesInjected(hostPath, {
      workspaceRoot: LAB,
      fallbackPath,
      mirrorPath,
      simulateHostUnwritable: true,
    })
    const cFailover = inspectRuleChain(LAB, { hostPath, fallbackPath, mirrorPath })
    check(
      '2. unwritable host fails over to fallback path (~/.agents/AGENTS.md)',
      rFailover.ok && rFailover.failover === true && cFailover.fallbackPresent && cFailover.recovery === 'fallback',
      JSON.stringify({ rFailover, cFailover }),
    )

    // 3. When host recovers, fallback block is cleaned up so active global path <= 1
    const rRecovered = ensureAgentsRulesInjected(hostPath, {
      workspaceRoot: LAB,
      fallbackPath,
      mirrorPath,
    })
    const cRecovered = inspectRuleChain(LAB, { hostPath, fallbackPath, mirrorPath })
    check(
      '3. host recovery prunes fallback block so global block count <= 1',
      rRecovered.ok && cRecovered.hostPresent && !cRecovered.fallbackPresent && cRecovered.recovery === 'host',
      JSON.stringify(cRecovered),
    )

    // 4. Deleting both host & fallback leaves repo-mirror as recovery source
    rmSync(hostPath, { force: true })
    rmSync(fallbackPath, { force: true })
    const cMirrorOnly = inspectRuleChain(LAB, { hostPath, fallbackPath, mirrorPath })
    check(
      '4. wiping ~/.dsh leaves repo-mirror intact and reports recovery=repo-mirror',
      !cMirrorOnly.hostPresent && !cMirrorOnly.fallbackPresent && cMirrorOnly.repoMirrorPresent && cMirrorOnly.recovery === 'repo-mirror',
      JSON.stringify(cMirrorOnly),
    )

    // 5. ruleBlockPrefixOf stays byte-for-byte identical when only version changes (search & pointers)
    const pSearchA = ruleBlockPrefixOf('search', { version: '0.3.2' }).join('\n')
    const pSearchB = ruleBlockPrefixOf('search', { version: '0.4.0-rc.1' }).join('\n')
    const pPtrA = ruleBlockPrefixOf('pointers', { version: '0.3.2' }).join('\n')
    const pPtrB = ruleBlockPrefixOf('pointers', { version: '0.4.0-rc.1' }).join('\n')
    check(
      '5. ruleBlockPrefixOf is byte-identical across version bumps for both variants',
      pSearchA === pSearchB && pPtrA === pPtrB,
    )

    // 6. Version stamp is strictly the last line inside markers for both variants
    for (const v of ['search', 'pointers']) {
      const blk = buildRuleBlock(v, { version: '0.3.2' })
      const innerLines = blk.split(/\r?\n/).filter((l) => l && !l.startsWith('<!--'))
      check(
        `6.${v}. last line inside block is version stamp`,
        innerLines[innerLines.length - 1].startsWith('[memledger-rules:'),
        innerLines[innerLines.length - 1],
      )
    }

    // 7. Identical content does not rewrite target file (mtime unchanged)
    ensureAgentsRulesInjected(hostPath, { workspaceRoot: LAB, fallbackPath, mirrorPath })
    const mtime1 = statSync(hostPath).mtimeMs
    const rIdemp = ensureAgentsRulesInjected(hostPath, { workspaceRoot: LAB, fallbackPath, mirrorPath })
    const mtime2 = statSync(hostPath).mtimeMs
    check('7. up-to-date injection skips disk write (mtime preserved)', rIdemp.reason === 'up-to-date' && mtime1 === mtime2)

    // 8. volatile-field-position lint warns when version/date sits in leading lines without blocking
    const volatileHead = `${BEGIN_MARKER}\n[memledger-rules: v0.3.2 | variant=search]\n0. **建需求**：先建。\n<!-- END DSH-MEMLEDGER-RULES -->`
    const vLint = lintRuleBlock(volatileHead, { variant: 'search' })
    check(
      '8. volatile-field-position emits warning when version stamp is at head',
      vLint.warnings.some((w) => w.rule === 'volatile-field-position'),
      JSON.stringify(vLint.warnings),
    )

    // 9. injectionCostStats reports 'insufficient' below 20 samples and computes p95 once >= 20
    const st = statsRegistry.get(LAB)
    st.injectionCostHistory = []
    for (let i = 0; i < 10; i += 1) st.recordInjectionCost(1500 + i * 10, 1)
    const insufficient = st.injectionCostStats()
    for (let i = 0; i < 10; i += 1) st.recordInjectionCost(1600 + i * 10, 1)
    const ready = st.injectionCostStats()
    check(
      '9. injectionCostStats reports insufficient (<20) and ready with p95 (>=20)',
      insufficient.status === 'insufficient' && ready.status === 'ready' && ready.p95 >= 1680,
      JSON.stringify({ insufficient, ready }),
    )

    // 10. ledger_map exposes rules recovery & CLI doctor outputs rulesChain
    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
    const registered = new Map()
    mod.apply({
      effect: (fn) => fn(),
      get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
      logger: () => ({ warn: () => {} }),
    })
    const mapRes = await registered.get('ledger_map').execute({ root: LAB })
    let docOut = ''
    await runCli(['doctor', '--root', LAB, '--json'], { stdout: (s) => { docOut += s }, stderr: () => {} })
    const docJson = JSON.parse(docOut)
    check(
      '10. ledger_map & CLI doctor report rules recovery state',
      typeof mapRes.rules?.recovery === 'string' && typeof docJson.rulesChain?.recovery === 'string',
      JSON.stringify({ mapRules: mapRes.rules, docChain: docJson.rulesChain }),
    )

    console.log(failures === 0 ? '\nALL RULE RECOVERY CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
