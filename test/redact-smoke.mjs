// Smoke test for write-side secret redaction (12-07 #1).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { redactSecrets, redactDeep, redactEntryFields, containsSecret } from '../lib/redact.js'
import { canonicalEntryHash, evaluateApproval, setEntryApproval } from '../lib/approval.js'
import { scoreFailureMatch } from '../lib/failure-echo.js'
import { LedgerManager } from '../lib/ledger-manager.js'
import { runCli } from '../lib/cli.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-redact')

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
  writeFileSync(join(LAB, 'src', 'auth.js'), 'export function callApi() { return true }\n', 'utf-8')

  try {
    // 1. Authorization: Bearer sk-abc... is redacted
    const authErr = 'HTTP 401 failed for Authorization: Bearer sk-live1234567890abcdef'
    const rAuth = redactSecrets(authErr)
    check(
      '1. Authorization Bearer token redacted and original secret absent',
      rAuth.includes('<REDACTED:auth>') && !rAuth.includes('sk-live1234567890abcdef'),
      rAuth,
    )

    // 2. ghp_ GitHub token redacted
    const gh = redactSecrets('git push failed using ghp_1234567890abcdef1234567890abcdef')
    check(
      '2. ghp_ GitHub token redacted',
      gh.includes('<REDACTED:github-token>') && !gh.includes('ghp_1234567890abcdef'),
      gh,
    )

    // 3. AKIA... AWS key redacted
    const aws = redactSecrets('aws client failed with AKIAIOSFODNN7EXAMPLE')
    check(
      '3. AWS AKIA key redacted',
      aws.includes('<REDACTED:aws-key>') && !aws.includes('AKIAIOSFODNN7EXAMPLE'),
      aws,
    )

    // 4. PRIVATE KEY block redacted as a whole
    const pem = 'key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAxyz\n-----END RSA PRIVATE KEY-----\nend'
    const rPem = redactSecrets(pem)
    check(
      '4. PRIVATE KEY block replaced completely',
      rPem.includes('<REDACTED:private-key>') && !rPem.includes('MIIEpAIBAAKCAQEAxyz'),
      rPem,
    )

    // 5. URL query ?token=... and &access_token=... redacted
    const urlStr = 'GET https://api.example.com/v1/items?token=secretTok999&access_token=accTok888'
    const rUrl = redactSecrets(urlStr)
    check(
      '5. URL token & access_token query params redacted',
      rUrl.includes('?token=<REDACTED:secret>') &&
        rUrl.includes('&access_token=<REDACTED:secret>') &&
        !rUrl.includes('secretTok999') &&
        !rUrl.includes('accTok888'),
      rUrl,
    )

    // 6. Normal Chinese/English technical prose and api_*/key_* identifiers remain byte-for-byte unchanged
    const prose = '使用 token 分词优化 api_gateway_index 与 key_management_v2（api-remote-access p95 延迟从 120ms 降至 15ms，no secrets here）。'
    check(
      '6. ordinary technical prose & api_*/key_* identifiers untouched',
      redactSecrets(prose) === prose && containsSecret(prose) === false,
      redactSecrets(prose),
    )

    // 7. redactDeep handles nested objects & arrays
    const deep = redactDeep({ a: ['sk-abcdef1234567890'], nested: { cfg: 'api_key="myTopSecret99"' } })
    check(
      '7. redactDeep redacts nested objects and arrays',
      deep.a[0] === '<REDACTED:key>' &&
        deep.nested.cfg.includes('<REDACTED:secret>') &&
        !JSON.stringify(deep).includes('myTopSecret99'),
      JSON.stringify(deep),
    )

    // 8. After ledger_add, raw token is absent from docs/变更台账.md & marked redacted
    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
    const registered = new Map()
    mod.apply({
      effect: (fn) => fn(),
      get: (name) => (name === 'tools' ? { register: (spec) => { registered.set(spec.name, spec); return () => {} } } : undefined),
      logger: () => ({ warn: () => {} }),
    })
    const addTool = registered.get('ledger_add')
    const rawBearer = 'sk-secretTestValue987654321'
    const addRes = await addTool.execute({
      root: LAB,
      title: '外部接口鉴权失败处理',
      type: '修复',
      status: '已落地',
      anchor: 'src/auth.js::callApi',
      why: `修复 api_key=${rawBearer} 导致的 401 报错`,
      signals: [`Authorization: Bearer ${rawBearer}`],
      keywords: ['鉴权', 'callApi'],
    }, { agent: { id: 'ses-redact' } })
    const ledgerRaw = readFileSync(join(LAB, 'docs', '变更台账.md'), 'utf-8')
    check(
      '8. written ledger omits raw token and records redacted=true',
      addRes.ok === true &&
        !ledgerRaw.includes(rawBearer) &&
        ledgerRaw.includes('<REDACTED:auth>') &&
        ledgerRaw.includes('已脱敏'),
      ledgerRaw,
    )

    // 9. canonicalEntryHash after write-side redaction remains identical on CLI approve (no stale)
    let approveOut = ''
    const approveCode = await runCli(
      ['approve', addRes.entryId, '--root', LAB, '--json'],
      { stdout: (s) => { approveOut += s }, stderr: () => {}, channel: 'cli' },
    )
    const persisted = new LedgerManager(LAB).readPrimaryEntries().find((e) => e.id === addRes.entryId)
    const evalRes = evaluateApproval(persisted)
    check(
      '9. canonicalEntryHash matches persisted redacted entry (approvedSha256 not stale)',
      approveCode === 0 &&
        persisted?.redacted === true &&
        persisted?.approvedSha256 === canonicalEntryHash(persisted) &&
        evalRes.state === 'approved',
      JSON.stringify({ approveOut, evalRes }),
    )

    // 10. Bonus: scoreFailureMatch matches new raw error containing a different token against redacted signal
    const echoMatch = scoreFailureMatch(persisted, 'Request failed: Authorization: Bearer sk-anotherBrandNewToken999999')
    check(
      '10. scoreFailureMatch normalizes both sides so redacted signals still recall',
      echoMatch.signalHits >= 1 && echoMatch.score > 0,
      JSON.stringify(echoMatch),
    )

    // 11. Bonus: redactEntryFields does not touch controlled fields
    const rFields = redactEntryFields({ id: 'CL-20261207-01', anchor: 'src/auth.js::token', signals: ['ghp_1234567890abcdef1234567890abcdef'] })
    check('11. redactEntryFields preserves id/anchor while redacting signals', rFields.id === 'CL-20261207-01' && rFields.anchor === 'src/auth.js::token')

    console.log(failures === 0 ? '\nALL REDACT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
