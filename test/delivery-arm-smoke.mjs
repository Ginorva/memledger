// Smoke test for shadow delivery control arm & 3-stage funnel telemetry (12-12 #3 / 12-09 #3).

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureAgentsRulesInjected } from '../lib/inject-rules.js'
import { statsRegistry } from '../lib/stats.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-delivery-arm')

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
  writeFileSync(join(LAB, 'src', 'app.js'), 'export function main() { return 1 }\n', 'utf-8')

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  mod.apply({
    effect: (fn) => fn(),
    get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const searchTool = registered.get('ledger_search')
  const checkTool = registered.get('ledger_check')

  try {
    await addTool.execute({
      root: LAB,
      title: '对照臂实测记录',
      type: '决策',
      status: '已落地',
      anchor: 'src/app.js::main',
      why: '验证 shadow 对照臂不送达模型',
      keywords: ['shadowArm', 'main'],
    }, { agent: { id: 'ses-1' } })

    const st = statsRegistry.get(LAB)

    // 1. shadow mode suppresses delivery in search & check while recording shadowHits
    const srShadow = await searchTool.execute({ root: LAB, query: 'shadowArm' }, { deliveryMode: 'shadow' })
    const ckShadow = await checkTool.execute({ root: LAB, paths: ['src/app.js'] }, { deliveryMode: 'shadow' })
    check(
      '1. shadow mode suppresses delivered entries and records shadowHits without inflating searchHits',
      srShadow.entries.length === 0 &&
        ckShadow.verdicts[0].verdict === 'unrecorded' &&
        st.shadowHits >= 2 &&
        st.searchHits === 0,
      JSON.stringify({ srShadow, ckShadow: ckShadow.verdicts[0], shadowHits: st.shadowHits, searchHits: st.searchHits }),
    )

    // 2. shadow mode skips AGENTS.md file injection (0 bytes)
    const shadowAgents = join(LAB, 'AGENTS.md')
    const injShadow = ensureAgentsRulesInjected(shadowAgents, { workspaceRoot: LAB, deliveryMode: 'shadow' })
    check(
      '2. shadow mode skips rule block injection (0 bytes, no file created)',
      injShadow.ok && injShadow.skipped === true && injShadow.bytes === 0 && !existsSync(shadowAgents),
      JSON.stringify(injShadow),
    )

    // 3. Full mode delivers normally and stats.toJSON().recall exposes 3-stage funnel
    const srFull = await searchTool.execute({ root: LAB, query: 'shadowArm', detail: true })
    st.recordCited(1, [srFull.entries[0]?.id])
    st.recordInfluenced(1)
    const jsonStats = st.toJSON()
    check(
      '3. full mode delivers entries and stats exposes delivered/expanded/cited/influenced funnel',
      srFull.entries.length === 1 &&
        jsonStats.recall.delivered >= 1 &&
        jsonStats.recall.expanded >= 1 &&
        jsonStats.recall.cited === 1 &&
        jsonStats.recall.influenced === 1 &&
        jsonStats.recall.shadowHits >= 2,
      JSON.stringify(jsonStats.recall),
    )

    console.log(failures === 0 ? '\nALL DELIVERY ARM CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
