// Smoke test for read-only retrospective secret scan & export neutralization (12-12 #2).

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { detectSecrets, scanEntries, redactForExport } from '../lib/secret-scan.js'
import { canonicalEntryHash, setEntryApproval, evaluateApproval } from '../lib/approval.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { writeRecallExport } from '../lib/recall-export.js'
import { runCli } from '../lib/cli.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-secret-scan')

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
  mkdirSync(join(LAB, 'docs'), { recursive: true })
  writeFileSync(join(LAB, 'src', 'svc.js'), 'export function connect() { return true }\nexport function disconnect() { return false }\n', 'utf-8')

  const skToken = 'sk-retrospectiveLeak998877665544'
  const bearerTok = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signaturePart1234'
  const dbUrl = 'postgres://admin:superSecretDbPass9@db.internal:5432/prod'
  const pemKey = '-----BEGIN EC PRIVATE KEY----- MIIBukSecretBody -----END EC PRIVATE KEY-----'
  const awsKey = 'AKIAIOSFODNN7EXAMPLE'

  // Seed a legacy ledger directly on disk containing pre-existing secrets
  writeFileSync(join(LAB, 'docs', '变更台账.md'), `# 项目变更台账（append-only）

<!-- 决策索引:BEGIN -->
<!-- 决策索引:END -->

<!-- 条目:BEGIN -->

### CL-20261201-01 · 历史凭据泄露条目一

- **日期**：2026-12-01
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：历史调试时把密钥记进台账
- **改动**：检查连接串
- **为什么**：保留历史排查记录 ${skToken}
- **取舍**：无
- **锚点**：src/svc.js::connect
- **commit**：abc123
- **验收**：node test.mjs
- **信号**：Authorization: ${bearerTok}, ${dbUrl}
- **关键词**：连接串, 鉴权

### CL-20261201-02 · 历史凭据泄露条目二

- **日期**：2026-12-01
- **类型**：修复
- **状态**：已落地
- **仓**：本仓
- **背景**：私钥与 AWS 密钥残留
- **改动**：排查凭证
- **为什么**：记录 ${awsKey} 与 ${pemKey}
- **取舍**：无
- **锚点**：src/svc.js::disconnect
- **commit**：def456
- **验收**：node test.mjs
- **关键词**：私钥, aws

<!-- 条目:END -->
`, 'utf-8')

  try {
    // 1. sk-... recognized as openai
    const fSk = detectSecrets(`failed with ${skToken}`)
    check('1. sk-... detected as openai', fSk.some((f) => f.category === 'openai'), JSON.stringify(fSk))

    // 2. Authorization: Bearer ... recognized as bearer
    const fBearer = detectSecrets(`Authorization: ${bearerTok}`)
    check('2. Authorization: Bearer detected as bearer', fBearer.some((f) => f.category === 'bearer'), JSON.stringify(fBearer))

    // 3. Findings never echo raw secret substrings
    const entries = new LedgerManager(LAB).readPrimaryEntries()
    const scanFull = scanEntries(entries, { limit: 50 })
    const serialized = JSON.stringify(scanFull.findings)
    check(
      '3. findings never echo raw secret text',
      scanFull.findings.length >= 4 &&
        !serialized.includes(skToken) &&
        !serialized.includes('superSecretDbPass9') &&
        !serialized.includes(awsKey) &&
        !serialized.includes('MIIBukSecretBody'),
      serialized,
    )

    // 4. PRIVATE KEY block detected
    check('4. PRIVATE KEY detected as private_key', detectSecrets(pemKey).some((f) => f.category === 'private_key'))

    // 5. URL password detected
    check('5. URL password detected as url_password', detectSecrets(dbUrl).some((f) => f.category === 'url_password'))

    // 6. ledger_verify action='secrets' is strictly read-only (mtime & file content unchanged)
    setEntryApproval(LAB, 'CL-20261201-01', 'approve', { channel: 'cli', approvedBy: 'operator:lead' })
    const ledgerPath = join(LAB, 'docs', '变更台账.md')
    const beforeContent = readFileSync(ledgerPath, 'utf-8')
    const beforeMtime = statSync(ledgerPath).mtimeMs
    const beforeHash = canonicalEntryHash(new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === 'CL-20261201-01'))

    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
    const registered = new Map()
    mod.apply({
      effect: (fn) => fn(),
      get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
      logger: () => ({ warn: () => {} }),
    })
    const verifyTool = registered.get('ledger_verify')
    const checkTool = registered.get('ledger_check')

    const verifyRes = await verifyTool.execute({ root: LAB, action: 'secrets' })
    const afterContent = readFileSync(ledgerPath, 'utf-8')
    const afterMtime = statSync(ledgerPath).mtimeMs
    check(
      '6. ledger_verify action=secrets finds stored secrets without modifying ledger file',
      verifyRes.ok === true &&
        verifyRes.readonly === true &&
        verifyRes.findings.length >= 4 &&
        !JSON.stringify(verifyRes).includes(skToken) &&
        beforeContent === afterContent &&
        beforeMtime === afterMtime,
      JSON.stringify(verifyRes),
    )

    // 7. Truncation sets truncated=true and exact squeezedOut count
    const truncatedRes = await verifyTool.execute({ root: LAB, action: 'secrets', limit: 2 })
    check(
      '7. truncated scan reports squeezedOut > 0 accurately',
      truncatedRes.truncated === true &&
        truncatedRes.findings.length === 2 &&
        truncatedRes.squeezedOut === scanFull.totalMatches - 2 &&
        truncatedRes.squeezedOut > 0,
      JSON.stringify(truncatedRes),
    )

    // 8. Export neutralizes secrets without changing primary ledger
    writeRecallExport(LAB)
    const exportMd = readFileSync(join(LAB, 'docs', '记忆导出.md'), 'utf-8')
    const exportJsonl = readFileSync(join(LAB, 'docs', '记忆导出.jsonl'), 'utf-8')
    check(
      '8. export artifacts neutralize secrets while primary ledger remains untouched',
      !exportMd.includes(skToken) &&
        !exportMd.includes('superSecretDbPass9') &&
        !exportJsonl.includes(skToken) &&
        exportMd.includes('凭据中和体检：') &&
        readFileSync(ledgerPath, 'utf-8') === beforeContent &&
        redactForExport(skToken).includes('«redacted:openai»'),
    )

    // 9. approvedSha256 remains identical after export neutralization & secret scan
    const afterEntry = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === 'CL-20261201-01')
    check(
      '9. approvedSha256 unchanged and evaluateApproval stays approved',
      canonicalEntryHash(afterEntry) === beforeHash && evaluateApproval(afterEntry).state === 'approved',
    )

    // 10. ledger_check preserves verdict & warns about existing secret findings
    const chkRes = await checkTool.execute({ root: LAB, paths: ['src/svc.js'] })
    let cliVerifyOut = ''
    const cliCode = await runCli(['verify', '--secrets', '--root', LAB, '--json'], {
      stdout: (s) => { cliVerifyOut += s },
      stderr: () => {},
    })
    check(
      '10. ledger_check preserves verdict and CLI verify --secrets works',
      chkRes.verdicts[0].verdict === 'already-done' &&
        chkRes.message.includes('action=secrets') &&
        cliCode === 0 &&
        JSON.parse(cliVerifyOut).readonly === true,
      JSON.stringify({ verdict: chkRes.verdicts[0].verdict, msg: chkRes.message }),
    )

    console.log(failures === 0 ? '\nALL SECRET SCAN CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
