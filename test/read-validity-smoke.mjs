// Smoke test for read-time validity enforcement & pipeline filtering (12-09 #1, arXiv 2609.08258v2).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { canonicalEntryHash, evaluateApproval, setEntryApproval } from '../lib/approval.js'
import { validityOf } from '../lib/validity.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-read-validity')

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
  writeFileSync(join(LAB, 'src', 'pay.js'), 'export function charge() { return true }\n', 'utf-8')
  writeFileSync(join(LAB, 'src', 'other.js'), 'export function other() { return true }\n', 'utf-8')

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
    // Add revoked entry & live replacement on same anchor
    const eRevoked = await addTool.execute({
      root: LAB,
      title: '旧支付重试策略已回退',
      type: '修复',
      status: '已回退',
      anchor: 'src/pay.js::charge',
      why: '旧支付重试引起重复扣款，必须禁止',
      tradeoff: '等幂等键上线后再考虑重试',
      keywords: ['支付重试', 'charge', 'retryToken'],
    }, { agent: { id: 'ses-1' } })

    const eLive = await addTool.execute({
      root: LAB,
      title: `结案 ${eRevoked.entryId} 启用幂等支付队列`,
      type: '决策',
      status: '已落地',
      anchor: 'src/pay.js::charge',
      why: '改用幂等支付队列替代裸重试，已验证安全',
      keywords: ['支付重试', '幂等队列', 'retryToken'],
      force: true,
    }, { agent: { id: 'ses-1' } })

    // 1. Default search excludes superseded entry in pipeline & returns live entry
    const srDefault = await searchTool.execute({ root: LAB, query: 'retryToken' })
    check(
      '1. superseded entry excluded in default search',
      srDefault.entries.every((e) => e.id !== eRevoked.entryId) &&
        srDefault.entries.some((e) => e.id === eLive.entryId),
      JSON.stringify(srDefault.entries),
    )

    // 2. Under same anchor key, live entry ranks ahead of non-superseded revoked entry
    const mgr = new LedgerManager(LAB)
    await addTool.execute({
      root: LAB,
      title: '未取代的已回退条目测试排序',
      type: '修复',
      status: '已回退',
      anchor: 'src/other.js::other',
      why: '未取代但已回退，用于测同锚点 live 优先',
      tradeoff: '重启条件',
      keywords: ['sameAnchorSort', 'other'],
    }, { agent: { id: 'ses-1' } })
    const liveOther = await addTool.execute({
      root: LAB,
      title: '同锚点已落地新方案',
      type: '修复',
      status: '已落地',
      anchor: 'src/other.js::other',
      why: '新方案已落地',
      keywords: ['sameAnchorSort', 'other'],
      force: true,
    }, { agent: { id: 'ses-1' } })
    const rankedSameAnchor = mgr.search({ query: 'sameAnchorSort', anchor: 'src/other.js' })
    check(
      '2. live entry ranks before revoked entry within same anchor key',
      rankedSameAnchor.length >= 1 && rankedSameAnchor[0].id === liveOther.entryId,
      JSON.stringify(rankedSameAnchor.map((e) => ({ id: e.id, status: e.status }))),
    )

    // 3. check.js related path excludes superseded and revoked entries
    const chkRelated = await checkTool.execute({
      root: LAB,
      paths: ['src/other.js'],
      query: 'retryToken',
    })
    check(
      '3. check.js related path folds superseded & revoked entries',
      !chkRelated.message.includes(`${eRevoked.entryId}[`) &&
        chkRelated.message.includes(`${eLive.entryId}[`),
      chkRelated.message,
    )

    // 4. Output carries validity.state & validity.reason
    const chkPay = await checkTool.execute({ root: LAB, paths: ['src/pay.js'] })
    const surfacedLive = chkPay.verdicts[0]?.entries?.find((e) => e.id === eLive.entryId)
    check(
      '4. surfaced entries include validity.state and validity.reason',
      surfacedLive?.validity?.state === 'valid' && surfacedLive?.validity?.reason === 'active',
      JSON.stringify(surfacedLive?.validity),
    )

    // 5. Non-superseded shelved/revoked entry still surfaces as deny (veto) in check
    await addTool.execute({
      root: LAB,
      title: '单独搁置的禁区方案',
      type: '决策',
      status: '搁置',
      anchor: 'src/veto.js::forbidden',
      why: '存在严重并发竞态，禁止使用',
      tradeoff: '重写锁机制后重启',
      keywords: ['禁区', 'forbidden'],
    }, { agent: { id: 'ses-1' } })
    writeFileSync(join(LAB, 'src', 'veto.js'), 'export function forbidden() {}\n', 'utf-8')
    const chkVeto = await checkTool.execute({ root: LAB, paths: ['src/veto.js'] })
    check(
      '5. veto/shelved entry still surfaces in ledger_check (no regression)',
      chkVeto.verdicts[0]?.verdict === 'shelved' && chkVeto.verdicts[0]?.entries?.length === 1,
      JSON.stringify(chkVeto.verdicts[0]),
    )

    // 6. Legacy entries without explicit validity fields evaluate cleanly
    const legacyVal = validityOf({ id: 'CL-20260101-01', status: '已落地' })
    check('6. legacy entry defaults to valid/active', legacyVal.state === 'valid' && legacyVal.reason === 'active')

    // 7. approvedSha256 invariant holds & evaluateApproval marks revoked+tampered as stale with revoked=true
    setEntryApproval(LAB, eLive.entryId, 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const liveRec = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === eLive.entryId)
    const hBefore = canonicalEntryHash(liveRec)
    const revTampered = evaluateApproval({ ...liveRec, status: '已回退', why: 'tampered reason' })
    check(
      '7. approvedSha256 unchanged and evaluateApproval marks tampered revoked entry stale with revoked=true',
      evaluateApproval(liveRec).state === 'approved' &&
        hBefore === liveRec.approvedSha256 &&
        revTampered.state === 'stale' &&
        revTampered.revoked === true,
      JSON.stringify(revTampered),
    )

    // 8. Adding an entry touching same anchor/keywords as a revoked entry surfaces conflict reminder
    const reAdd = await addTool.execute({
      root: LAB,
      title: '尝试再次引入禁区方案',
      type: '新功能',
      status: '进行中',
      anchor: 'src/veto.js::forbidden',
      why: '测试写入侧显影与已撤回条目冲突',
      keywords: ['禁区', '重新引入'],
      force: true,
    }, { agent: { id: 'ses-2' } })
    check(
      '8. ledger_add surfaces warning when touching earlier revoked/shelved entries',
      reAdd.ok === true && reAdd.message.includes('与已撤回/搁置条目'),
      reAdd.message,
    )

    // 9. search all=true exposes structured revokedBy field on superseded entry
    const srAll = await searchTool.execute({ root: LAB, query: 'retryToken', all: true })
    const oldItem = srAll.entries.find((e) => e.id === eRevoked.entryId)
    check(
      '9. search all=true carries structured revokedBy & validity.state=revoked',
      Boolean(oldItem) && oldItem.revokedBy === eLive.entryId && oldItem.validity?.state === 'revoked',
      JSON.stringify(oldItem),
    )

    // 10. validityOf catches expired invalidAt and anchor-dead
    const expVal = validityOf({ id: 'CL-1', status: '已落地', invalidAt: '2020-01-01T00:00:00Z' })
    const deadVal = validityOf({ id: 'CL-2', status: '已落地' }, { anchorFresh: { pathStatus: 'dead', state: 'gone' } })
    check(
      '10. validityOf classifies expired invalidAt and anchor-dead accurately',
      expVal.state === 'revoked' && expVal.reason === 'expired' && deadVal.state === 'stale' && deadVal.reason === 'anchor-dead',
    )

    console.log(failures === 0 ? '\nALL READ VALIDITY CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
