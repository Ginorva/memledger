// Smoke test for Phase 2 (Adversarial Review + Outcome-Based Auto-Eval/ML)
// and Security Enhancements (DSN/JWT/PrivateNet redaction, strictSecretBlock,
// External Vault Storage, .gitignore hygiene, AES-256-GCM export/import).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { redactSecrets, redactPrivateNetwork } from '../lib/redact.js'
import { detectSecrets } from '../lib/secret-scan.js'
import { decryptVaultBundle, encryptVaultBundle } from '../lib/crypto-vault.js'
import { handleHookPayload } from '../lib/hook-handler.js'
import { modelRegistry } from '../lib/ml-model.js'
import { runCli } from '../lib/cli.js'
import { statsRegistry } from '../lib/stats.js'
import { scoreEntry } from '../lib/scoring.js'
import { selectAdversarialCandidates } from '../lib/review.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-phase2-sec')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function write(base, relative, body) {
  const target = join(base, relative)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, body, 'utf-8')
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })

  // 1. Enhanced Secret & Private-Net Redaction + strictSecretBlock
  const fakeAliKey = ['LTAI', '5tAbCdEfGhIjKlMnOpQr'].join('')
  const fakeTxKey = ['AKID', '1234567890abcdef1234567890'].join('')
  const fakeNpmTok = ['npm_', '1234567890abcdefghijklmnop'].join('')
  const fakeGoogleKey = ['AIza', 'SyD1234567890abcdef1234567890abcdef1'].join('')
  const fakeSkTok = ['sk-', 'liveSecretToken1234567890'].join('')
  const dsn = redactSecrets('redis://:myRedisPass99@cache.local:6379/0')
  const jwt = redactSecrets('token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig9876543210')
  const gKey = redactSecrets(`key ${fakeGoogleKey}`)
  const cnKeys = redactSecrets(`ali=${fakeAliKey} tx=${fakeTxKey} npm=${fakeNpmTok}`)
  const privNet = redactPrivateNetwork('connect 10.20.30.40 and 192.168.1.50 and 100.64.12.8/24 and api.internal and oa.intra and \\\\fileserver.corp\\share\\sec.txt but keep 127.0.0.1')
  const scanHits = detectSecrets(`redis://:pw99@h.oa 100.64.5.6 \\\\nas.corp\\dept ${fakeAliKey}`, { includePrivateNet: true })
  check(
    '1a. empty-user DSN, JWT, Google/Aliyun/Tencent/npm keys, CGNAT, internal hosts, and UNC shares redacted & scanned cleanly',
    !dsn.includes('myRedisPass99') &&
      dsn.includes('<REDACTED:secret>') &&
      !jwt.includes('eyJhbGci') &&
      jwt.includes('<REDACTED:jwt>') &&
      !gKey.includes('AIzaSyD') &&
      gKey.includes('<REDACTED:google-key>') &&
      cnKeys.includes('<REDACTED:aliyun-key>') &&
      cnKeys.includes('<REDACTED:tencent-key>') &&
      cnKeys.includes('<REDACTED:npm-token>') &&
      !privNet.includes('10.20.30.40') &&
      !privNet.includes('192.168.1.50') &&
      !privNet.includes('100.64.12.8') &&
      !privNet.includes('api.internal') &&
      !privNet.includes('oa.intra') &&
      !privNet.includes('fileserver.corp') &&
      privNet.includes('<REDACTED:unc-path>') &&
      privNet.includes('127.0.0.1') &&
      scanHits.some((h) => h.category === 'url_password') &&
      scanHits.some((h) => h.category === 'private_ip') &&
      scanHits.some((h) => h.category === 'unc_path') &&
      scanHits.some((h) => h.category === 'aliyun'),
    JSON.stringify({ dsn, jwt, gKey, cnKeys, privNet, scanHits }),
  )

  const STRICT_REPO = join(LAB, 'strict-repo')
  write(STRICT_REPO, 'src/api.js', 'export function call() { return true }\n')
  write(STRICT_REPO, '.memledger.json', JSON.stringify({ strictSecretBlock: true, redactPrivateNet: true }, null, 2))

  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  const registered = new Map()
  const routes = new Map()
  mod.apply({
    effect: (fn) => fn(),
    webServer: {
      register: (spec) => {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    },
    get: (name) => {
      if (name === 'tools') return { register: (spec) => { registered.set(spec.name, spec); return () => {} } }
      if (name === 'webServer') return { register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path) } }
      return undefined
    },
    logger: () => ({ warn: () => {} }),
  })
  const addTool = registered.get('ledger_add')
  const checkTool = registered.get('ledger_check')
  const verifyTool = registered.get('ledger_verify')
  const mapTool = registered.get('ledger_map')

  const blockedRes = await addTool.execute({
    root: STRICT_REPO,
    title: '泄露密钥拦截测试',
    type: '修复',
    status: '已落地',
    anchor: 'src/api.js::call',
    why: `使用 ${fakeSkTok} 连接网关。`,
    keywords: ['密钥', 'call'],
  })
  check(
    '1b. strictSecretBlock refuses write with raw secret instead of persisting',
    blockedRes.ok === false && blockedRes.verdict === 'secret-blocked' && !existsSync(join(STRICT_REPO, 'docs', '变更台账.md')),
    JSON.stringify(blockedRes),
  )

  // 2. External Vault Storage + .gitignore Hygiene
  const PUB_REPO = join(LAB, 'public-code-repo')
  const VAULT_DIR = join(LAB, 'private-vault')
  write(PUB_REPO, 'src/engine.js', 'export function runEngine() { return 42 }\n')
  write(PUB_REPO, 'test/ok.test.mjs', 'console.log("ENGINE_OK")\n')

  let secOut = ''
  const secCode = await runCli(
    ['security', '--external', '--storage-root', VAULT_DIR, '--gitignore', '--root', PUB_REPO, '--json'],
    { stdout: (s) => { secOut += s }, stderr: () => {} },
  )
  const gitignoreText = readFileSync(join(PUB_REPO, '.gitignore'), 'utf-8')
  check(
    '2a. CLI security configures external vault & .gitignore hygiene',
    secCode === 0 &&
      existsSync(join(PUB_REPO, '.memledger.json')) &&
      gitignoreText.includes('# BEGIN MEMLEDGER HYGIENE') &&
      gitignoreText.includes('docs/.memledger/'),
    secOut,
  )

  const mapExt = await mapTool.execute({ root: PUB_REPO })
  const addExt = await addTool.execute({
    root: PUB_REPO,
    title: '外部存储隔离记录',
    type: '修复',
    status: '待验证',
    anchor: 'src/engine.js::runEngine',
    why: '公网仓库不保留内部决策台账，台账落在外部私密 Vault 目录。',
    verify: 'node test/ok.test.mjs',
    keywords: ['隔离存储', 'runEngine'],
  })
  const verifyExt = await verifyTool.execute({ root: PUB_REPO, action: 'anchors' })
  check(
    '2b. external vault stores docs outside public repo while checking code anchors in public repo',
    mapExt.ok === true &&
      addExt.ok === true &&
      verifyExt.ok === true &&
      !existsSync(join(PUB_REPO, 'docs', '变更台账.md')) &&
      !existsSync(join(PUB_REPO, 'docs', '项目结构.md')) &&
      existsSync(join(VAULT_DIR, 'docs', '变更台账.md')) &&
      existsSync(join(VAULT_DIR, 'docs', '项目结构.md')),
    JSON.stringify({ mapExt, addExt, verifyExt }),
  )

  // 2c. External vault isolates hook cache & stealth .git/info/exclude & --template
  handleHookPayload({
    session_id: 'ext-s1',
    cwd: PUB_REPO,
    tool_name: 'Bash',
    tool_response: { exitCode: 1, stderr: 'Error: isolated hook signal' },
  }, { root: PUB_REPO, flush: false })
  const STEALTH_REPO = join(LAB, 'stealth-repo')
  write(STEALTH_REPO, '.git/info/exclude', '# existing exclude\n')
  let exclOut = ''
  const exclCode = await runCli(
    ['security', '--git-exclude', '--ignore-ledger', '--template', '--root', STEALTH_REPO, '--json'],
    { stdout: (s) => { exclOut += s }, stderr: () => {} },
  )
  const exclJson = JSON.parse(exclOut)
  const exclText = readFileSync(join(STEALTH_REPO, '.git', 'info', 'exclude'), 'utf-8')
  check(
    '2c. hook cache stays in external vault & --git-exclude + --template keep .gitignore untouched',
    !existsSync(join(PUB_REPO, 'docs')) &&
      exclCode === 0 &&
      exclText.includes('# BEGIN MEMLEDGER HYGIENE') &&
      exclText.includes('docs/变更台账.md') &&
      !existsSync(join(STEALTH_REPO, '.gitignore')) &&
      String(exclJson.template || '').includes('# BEGIN MEMLEDGER HYGIENE'),
    exclOut,
  )

  // 3. AES-256-GCM Encrypted Export & Restore
  const ENC_FILE = join(LAB, 'backup.memledger.enc')
  const expRes = encryptVaultBundle(PUB_REPO, { outPath: ENC_FILE, passphrase: 'vault-pass-2026' })
  const encRaw = readFileSync(ENC_FILE, 'utf-8')
  const wrongPass = decryptVaultBundle(ENC_FILE, { passphrase: 'wrong-password', dryRun: true })
  const tamperedObj = JSON.parse(encRaw)
  tamperedObj.ciphertext = 'AAAA' + tamperedObj.ciphertext.slice(4)
  const TAMPERED_FILE = join(LAB, 'tampered.enc')
  writeFileSync(TAMPERED_FILE, JSON.stringify(tamperedObj), 'utf-8')
  const tamperDec = decryptVaultBundle(TAMPERED_FILE, { passphrase: 'vault-pass-2026', dryRun: true })

  const RESTORE_DIR = join(LAB, 'restored-vault')
  let impOut = ''
  const impCode = await runCli(
    ['import', '--in', ENC_FILE, '--passphrase', 'vault-pass-2026', '--root', RESTORE_DIR, '--json'],
    { stdout: (s) => { impOut += s }, stderr: () => {} },
  )
  check(
    '3. AES-256-GCM export hides plaintext, fails closed on wrong pass/tamper, and restores identically',
    expRes.ok === true &&
      !encRaw.includes('外部存储隔离记录') &&
      wrongPass.ok === false &&
      tamperDec.ok === false &&
      impCode === 0 &&
      readFileSync(join(RESTORE_DIR, 'docs', '变更台账.md'), 'utf-8') === readFileSync(join(VAULT_DIR, 'docs', '变更台账.md'), 'utf-8'),
    JSON.stringify({ expRes, wrongPass, tamperDec, impOut }),
  )

  // 4. Phase 2A Adversarial Review
  const REV_REPO = join(LAB, 'review-repo')
  write(REV_REPO, 'src/core.js', 'export function validFn() { return 1 }\nexport function hollowFn() { return 2 }\nexport function bareFn() { return 3 }\n')
  write(REV_REPO, 'test/ok.test.mjs', 'console.log("OK")\n')

  const rPass = await addTool.execute({
    root: REV_REPO,
    title: '有效因果与探针条目',
    type: '修复',
    status: '待验证',
    anchor: 'src/core.js::validFn',
    why: '修复边界条件导致的空指针崩溃，并通过探针脚本复现验证。',
    verify: 'node test/ok.test.mjs',
    keywords: ['空指针', 'validFn'],
  })
  const rHollow = await addTool.execute({
    root: REV_REPO,
    title: '修复空洞原因条目',
    type: '修复',
    status: '待验证',
    anchor: 'src/core.js::hollowFn',
    why: '修复空洞原因条目',
    keywords: ['空洞', 'hollowFn'],
  })
  const rBare = await addTool.execute({
    root: REV_REPO,
    title: '缺少实证的修复条目',
    type: '修复',
    status: '待验证',
    anchor: 'src/core.js::bareFn',
    why: '这里说明了原因文字，但没有任何测试、探针或报错信号支撑。',
    keywords: ['缺证据', 'bareFn'],
  })

  const revToolRes = await verifyTool.execute({ root: REV_REPO, action: 'review' })
  const byId = new Map((revToolRes.reviewSummary?.results ?? []).map((r) => [r.entryId, r]))
  check(
    '4a. deterministic adversarial review passes backed entry, challenges tautology, and flags missing evidence',
    byId.get(rPass.entryId)?.verdict === 'pass' &&
      byId.get(rHollow.entryId)?.verdict === 'challenged' &&
      byId.get(rBare.entryId)?.verdict === 'needs-evidence',
    JSON.stringify(revToolRes),
  )

  const chkRev = await checkTool.execute({ root: REV_REPO, paths: ['src/core.js'] })
  const hollowItem = chkRev.verdicts[0]?.entries?.find((e) => e.id === rHollow.entryId)
  const passItem = chkRev.verdicts[0]?.entries?.find((e) => e.id === rPass.entryId)
  check(
    '4b. ledger_check promotes review-passed entry and blocks challenged entry in evidenceGate',
    passItem?.approval === 'machine-verified' &&
      passItem?.verifiedBy === 'adversarial-check' &&
      passItem?.status === '已落地' &&
      hollowItem?.reviewVerdict === 'challenged' &&
      chkRev.evidenceGate?.sufficient === false,
    JSON.stringify({ passItem, hollowItem, gate: chkRev.evidenceGate }),
  )

  let pktOut = ''
  const pktCode = await runCli(
    ['review', rBare.entryId, '--packet', '--root', REV_REPO, '--json'],
    { stdout: (s) => { pktOut += s }, stderr: () => {} },
  )
  const pktJson = JSON.parse(pktOut)
  let recOut = ''
  const recCode = await runCli(
    ['review', rBare.entryId, '--record', 'pass', '--reviewer', 'fresh-subagent', '--root', REV_REPO, '--json'],
    { stdout: (s) => { recOut += s }, stderr: () => {} },
  )
  const recJson = JSON.parse(recOut)
  check(
    '4c. CLI review --packet builds isolated falsification packet & --record pass promotes entry',
    pktCode === 0 &&
      pktJson.anchorSnippet?.includes('bareFn') &&
      pktJson.falsificationPrompt?.includes('尝试证伪') &&
      recCode === 0 &&
      recJson.verdict === 'pass',
    JSON.stringify({ pktJson, recJson }),
  )

  // 5. Phase 2B Outcome-Based Auto-Eval & Behavioral ML Learning
  await addTool.execute({
    root: REV_REPO,
    title: '记录信号以触发 ML 闭环',
    type: '修复',
    status: '已落地',
    anchor: 'src/core.js::validFn',
    why: '加入信号 E_ML_TEST 验证无 add 场景下的行为学习。',
    force: true,
    signals: ['E_ML_TEST'],
    keywords: ['ML', 'E_ML_TEST'],
  })
  await checkTool.execute({ root: REV_REPO, paths: ['src/core.js'] })
  const samplesBefore = modelRegistry.get(REV_REPO).sampleCount
  const cachePath = join(REV_REPO, 'hook-cache.json')
  handleHookPayload({
    session_id: 'eval-s1',
    cwd: REV_REPO,
    tool_name: 'Bash',
    tool_response: { exitCode: 1, stderr: 'Error: E_ML_TEST failed' },
  }, { root: REV_REPO, cachePath, flush: false, deliveryMode: 'full' })
  handleHookPayload({
    session_id: 'eval-s1',
    cwd: REV_REPO,
    tool_name: 'Bash',
    tool_response: { exitCode: 0, stdout: 'fixed' },
  }, { root: REV_REPO, cachePath, flush: false, deliveryMode: 'full' })
  const samplesAfter = modelRegistry.get(REV_REPO).sampleCount

  // Seed shadow vs full arm outcomes (>= 5 each) for shadowComparison
  const st = statsRegistry.get(REV_REPO)
  for (let i = 0; i < 5; i += 1) {
    st.observeDeliveryOutcome({ deliveryMode: 'full', isError: false })
    st.observeDeliveryOutcome({ deliveryMode: 'shadow', isError: i < 2 })
  }

  const evalToolRes = await verifyTool.execute({ root: REV_REPO, action: 'eval' })
  const evalSum = evalToolRes.evalSummary
  check(
    '5a. behavioral outcome updates ML sampleCount & computeAutoEval yields accuracy + shadow comparison',
    samplesAfter > samplesBefore &&
      evalToolRes.ok === true &&
      evalSum?.outcomes?.totalOutcomes >= 1 &&
      evalSum?.outcomes?.outcomeAccuracy !== null &&
      evalSum?.shadowComparison?.status === 'ready' &&
      evalSum?.shadowComparison?.errorReduction > 0,
    JSON.stringify({ samplesBefore, samplesAfter, evalSum }),
  )

  const revHandler = routes.get('/api/memledger/reviews')
  const evalHandler = routes.get('/api/memledger/eval')
  let rStatus = 0; let rBody = ''
  await revHandler({ url: `/api/memledger/reviews?root=${encodeURIComponent(REV_REPO)}` }, { writeHead(c) { rStatus = c }, end(b) { rBody = b } })
  let eStatus = 0; let eBody = ''
  await evalHandler({ url: `/api/memledger/eval?root=${encodeURIComponent(REV_REPO)}` }, { writeHead(c) { eStatus = c }, end(b) { eBody = b } })
  const rParsed = JSON.parse(rBody)
  const eParsed = JSON.parse(eBody)
  check(
    '5b. /api/memledger/reviews and /api/memledger/eval routes return valid snapshots',
    rStatus === 200 &&
      rParsed.ok === true &&
      Boolean(rParsed.selectionSummary) &&
      eStatus === 200 &&
      eParsed.evaluation?.ok === true &&
      eParsed.evaluation?.shadowComparison?.verdict === 'effective' &&
      eParsed.evaluation?.mlModel?.eval?.evaluatedSamples >= 1,
    JSON.stringify({ rStatus, eStatus, rParsed, eParsed }),
  )

  // 6. Module 1: Configurable Uncovered High-Risk Trigger + DSH/CLI Subagent Dispatch
  const SUB_REPO = join(LAB, 'subagent-repo')
  write(SUB_REPO, 'src/covered.js', 'export function safeFn() { return 1 }\n')
  write(SUB_REPO, 'src/doconly.js', 'export function docFn() { return 2 }\n')
  write(SUB_REPO, 'src/risky.js', 'export function riskyFn() { return 3 }\n')
  write(SUB_REPO, 'test/ok.test.mjs', 'console.log("SUB_OK")\n')
  write(SUB_REPO, 'mock-subagent.mjs', [
    'const entryId = process.env.MEMLEDGER_REVIEW_ENTRY || ""',
    'const prompt = process.env.MEMLEDGER_REVIEW_PROMPT || ""',
    'const out = {',
    '  verdict: prompt.includes("riskyFn") ? "challenged" : "pass",',
    '  score: prompt.includes("riskyFn") ? 20 : 95,',
    '  challenges: prompt.includes("riskyFn") ? ["独立子代理发现因果未经实证闭环"] : [],',
    '  summary: "isolated-readonly-subagent"',
    '}',
    'console.log(JSON.stringify(out))',
  ].join('\n'))
  write(SUB_REPO, '.memledger.json', JSON.stringify({
    review: {
      onlyHighRisk: true,
      uncoveredOnly: true,
      subagent: true,
      runner: 'command',
      command: `node "${join(SUB_REPO, 'mock-subagent.mjs').replace(/\\/g, '/')}"`,
      maxPerRun: 2,
    },
  }, null, 2))

  const suiteTool = registered.get('ledger_suite')
  await suiteTool.execute({
    root: SUB_REPO,
    action: 'add',
    program: 'sub-app',
    title: 'safeFn 契约保护',
    covers: ['src/covered.js'],
    run: 'node test/ok.test.mjs',
    expect: { exit: 0, contains: ['SUB_OK'] },
  })

  const eCovered = await addTool.execute({
    root: SUB_REPO,
    title: '受契约覆盖的修复',
    type: '修复',
    status: '待验证',
    anchor: 'src/covered.js::safeFn',
    why: '已有契约测试覆盖，不应浪费子代理 Token 复核。',
    keywords: ['契约覆盖', 'safeFn'],
  })
  const eLowRisk = await addTool.execute({
    root: SUB_REPO,
    title: '纯文档说明更新',
    type: '文档',
    status: '待验证',
    anchor: 'src/doconly.js::docFn',
    why: '补充模块说明文档与注释。',
    keywords: ['文档', 'docFn'],
  })
  const eRisky = await addTool.execute({
    root: SUB_REPO,
    title: '无契约高风险重构',
    type: '重构',
    status: '待验证',
    anchor: 'src/risky.js::riskyFn',
    why: '重构核心状态流转逻辑，避免竞态条件。',
    verify: 'node test/ok.test.mjs',
    keywords: ['重构', 'riskyFn'],
  })

  const sel = selectAdversarialCandidates(SUB_REPO)
  check(
    '6a. configurable filter selects ONLY uncovered high-risk entries and skips covered & low-risk',
    sel.candidates.length === 1 &&
      sel.candidates[0].entry.id === eRisky.entryId &&
      sel.skippedCovered.some((x) => x.entryId === eCovered.entryId) &&
      sel.skippedLowRisk.some((x) => x.entryId === eLowRisk.entryId),
    JSON.stringify(sel),
  )

  let cliSubOut = ''
  const cliSubCode = await runCli(
    ['review', '--pending', '--subagent', '--root', SUB_REPO, '--json'],
    { stdout: (s) => { cliSubOut += s }, stderr: () => {} },
  )
  const cliSubJson = JSON.parse(cliSubOut)
  check(
    '6b. CLI review --subagent dispatches isolated readonly runner and records subagent verdict',
    cliSubCode === 1 && // challenged => exit 1
      cliSubJson.subagentDispatched === 1 &&
      cliSubJson.subagentSucceeded === 1 &&
      cliSubJson.challenged === 1 &&
      cliSubJson.results[0]?.reviewer === 'subagent:command',
    cliSubOut,
  )

  // DSH fallback packet queue when runner='none' + direct verdict callback via ledger_verify
  write(SUB_REPO, '.memledger.json', JSON.stringify({
    review: { onlyHighRisk: true, uncoveredOnly: true, subagent: true, runner: 'none', maxPerRun: 2 },
  }, null, 2))
  const eDshQueue = await addTool.execute({
    root: SUB_REPO,
    title: 'DSH 委派队列高风险条目',
    type: '部署',
    status: '待验证',
    anchor: 'src/risky.js::riskyFn',
    why: '生产部署变更尚未运行回归契约。',
    force: true,
    verify: 'node test/ok.test.mjs',
    keywords: ['部署', 'riskyFn'],
  })
  const dshQueueRes = await verifyTool.execute({ root: SUB_REPO, action: 'review', subagent: true })
  const dshRecordRes = await verifyTool.execute({
    root: SUB_REPO,
    action: 'review',
    entryId: eDshQueue.entryId,
    verdict: 'pass',
    tags: [],
  })
  check(
    '6c. DSH verify action=review queues isolated subagentPrompt when no CLI runner & records DSH subagent verdict',
    dshQueueRes.reviewSummary?.pendingReviewPackets?.some((p) => p.entryId === eDshQueue.entryId && p.subagentPrompt.includes('尝试证伪')) &&
      dshRecordRes.ok === true &&
      dshRecordRes.reviewSummary?.verdict === 'pass' &&
      dshRecordRes.reviewSummary?.reviewer === 'subagent:dsh',
    JSON.stringify({ dshQueueRes, dshRecordRes }),
  )

  // 7. Module 4: Full 8-dim features, suite regression attribution, shadow hook & outcome scoring
  const stSub = statsRegistry.get(SUB_REPO)
  const chkSub = await checkTool.execute({ root: SUB_REPO, paths: ['src/covered.js', 'src/risky.js'], query: '重构 riskyFn' })
  const covFeat = stSub._checkFeaturesByEntry.get(eCovered.entryId)
  const riskFeat = stSub._checkFeaturesByEntry.get(eRisky.entryId)
  check(
    '7a. check.js populates full 8-dim ML features (hasContract=1 vs 0, repairCount, keywordOverlap, bm25Affinity)',
    Array.isArray(covFeat) &&
      covFeat[6] === 1 &&
      Array.isArray(riskFeat) &&
      riskFeat[6] === 0 &&
      riskFeat[5] > 0 &&
      riskFeat[7] > 0,
    JSON.stringify({ covFeat, riskFeat }),
  )

  // Suite regression -> ML negative update, then resolution -> ML positive update
  const mlBeforeSuite = modelRegistry.get(SUB_REPO).sampleCount
  stSub.recordSuiteRunOutcome('sub-app', {
    cases: [{ id: 'C-001', ok: false }],
  }, [{ id: 'C-001', covers: ['src/covered.js'], weight: 3, from: eCovered.entryId }])
  stSub.recordSuiteRunOutcome('sub-app', {
    cases: [{ id: 'C-001', ok: true }],
  }, [{ id: 'C-001', covers: ['src/covered.js'], weight: 3, from: eCovered.entryId }])
  const mlAfterSuite = modelRegistry.get(SUB_REPO)
  check(
    '7b. suite regression and resolution feed weighted outcomes to ML & compute online Brier/logLoss',
    mlAfterSuite.sampleCount >= mlBeforeSuite + 2 &&
      mlAfterSuite.outcomeCounts.bySource['suite-regression'] >= 1 &&
      mlAfterSuite.outcomeCounts.bySource['suite-resolved'] >= 1 &&
      mlAfterSuite.evaluate().brierScore !== null,
    JSON.stringify(mlAfterSuite.summary()),
  )

  // Outcome-aware scoring: noisy non-immune entry is penalized while immune entry is protected
  const normalEntry = { id: 'CL-N1', status: '已落地', anchor: 'src/risky.js::riskyFn', date: new Date().toISOString().slice(0, 10) }
  const immuneEntry = { id: 'CL-I1', status: '搁置', anchor: 'src/risky.js::riskyFn', date: new Date().toISOString().slice(0, 10) }
  const sClean = scoreEntry(normalEntry, 'src/risky.js', {}, SUB_REPO)
  const sNoisy = scoreEntry(normalEntry, 'src/risky.js', { noisyCount: 4 }, SUB_REPO)
  const sImmuneClean = scoreEntry(immuneEntry, 'src/risky.js', {}, SUB_REPO)
  const sImmuneNoisy = scoreEntry(immuneEntry, 'src/risky.js', { noisyCount: 4 }, SUB_REPO)
  check(
    '7c. scoring.js down-weights noisy non-immune entries while keeping negative-memory entries immune',
    sNoisy < sClean && sImmuneNoisy >= sImmuneClean,
    JSON.stringify({ sClean, sNoisy, sImmuneClean, sImmuneNoisy }),
  )

  // Shadow mode in hook-handler suppresses failure-echo note and records shadowStats
  const shBefore = stSub.shadowStats.shadowOutcomes
  const shHookRes = handleHookPayload({
    session_id: 'shadow-s1',
    cwd: SUB_REPO,
    tool_name: 'Bash',
    tool_response: { exitCode: 1, stderr: 'Error: shadow probe failed' },
  }, { root: SUB_REPO, cachePath: join(SUB_REPO, 'hook-cache.json'), flush: false, deliveryMode: 'shadow' })
  check(
    '7d. hook-handler in shadow mode records shadowOutcomes without pushing failure note',
    shHookRes.pushed === false && stSub.shadowStats.shadowOutcomes === shBefore + 1 && stSub.shadowStats.shadowErrors >= 1,
    JSON.stringify({ shHookRes, shadowStats: stSub.shadowStats }),
  )

  rmSync(LAB, { recursive: true, force: true })
  console.log(failures === 0 ? '\nALL PHASE 2 & SECURITY CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
