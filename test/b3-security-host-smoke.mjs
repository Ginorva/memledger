// b3-security-host-smoke.mjs — B3 verification for #1, #12, #15, #2, #16, and #9:
// scope-fence realpath/relative semantics, routes loopback/Host/Origin/root fence,
// host contract capability probe, unified managed-block boundary, injection snapshots.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertPathInRoot, checkLoopbackRequest, isPathInside } from '../lib/scope-fence.js'
import { registerRoutes } from '../lib/routes.js'
import { probeHostContract, satisfiesDshRange } from '../lib/host-contract.js'
import {
  BEGIN_MARKER,
  END_MARKER,
  ensureAgentsRulesInjected,
  findManagedBlock,
  inspectRulesStatus,
  removeAgentsRulesBlock,
} from '../lib/inject-rules.js'
import { buildInjectionSnapshot, diffInjectionSnapshots } from '../lib/injection-snapshot.js'

let passed = 0
function check(name, fn) {
  fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

async function checkAsync(name, fn) {
  await fn()
  console.log(`  PASS  ${name}`)
  passed += 1
}

const root = mkdtempSync(join(tmpdir(), 'ml-b3-'))
try {
  const repoA = join(root, 'repo')
  const repoEvil = join(root, 'repo-evil')
  mkdirSync(join(repoA, 'lib'), { recursive: true })
  mkdirSync(repoEvil, { recursive: true })

  console.log('1. scope-fence (#12/#15):')
  check('isPathInside allows nested existing and non-existing leaf paths', () => {
    assert.equal(isPathInside(repoA, repoA), true)
    assert.equal(isPathInside(join(repoA, 'lib'), repoA), true)
    assert.equal(isPathInside(join(repoA, 'lib', 'future', 'new.js'), repoA), true)
  })

  check('isPathInside rejects sibling prefix attack (/repo vs /repo-evil)', () => {
    assert.equal(isPathInside(repoEvil, repoA), false)
    assert.equal(isPathInside(join(repoEvil, 'secret.txt'), repoA), false)
  })

  check('isPathInside rejects .. traversal and null bytes', () => {
    assert.equal(isPathInside(join(repoA, '..', 'repo-evil', 'x.js'), repoA), false)
    assert.equal(isPathInside(`${repoA}\0.js`, repoA), false)
  })

  check('assertPathInRoot returns generic SCOPE_VIOLATION without leaking existence', () => {
    const res = assertPathInRoot(join(repoEvil, 'missing.txt'), [repoA])
    assert.equal(res.ok, false)
    assert.equal(res.code, 'SCOPE_VIOLATION')
    assert.equal(res.reason.includes('repo-evil'), false)
  })

  console.log('2. loopback & routes guard (#1/#15):')
  check('checkLoopbackRequest accepts GET loopback and rejects remote/rebinding/cross-site/POST', () => {
    assert.equal(checkLoopbackRequest({ method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin' } }).ok, true)
    assert.equal(checkLoopbackRequest({ method: 'POST' }).status, 405)
    assert.equal(checkLoopbackRequest({ socket: { remoteAddress: '203.0.113.5' } }).status, 403)
    assert.equal(checkLoopbackRequest({ headers: { host: 'evil.example.com' } }).status, 403)
    assert.equal(checkLoopbackRequest({ headers: { origin: 'https://evil.example.com' } }).status, 403)
    assert.equal(checkLoopbackRequest({ headers: { origin: 'null' } }).status, 403)
    assert.equal(checkLoopbackRequest({ headers: { 'sec-fetch-site': 'cross-site' } }).status, 403)
  })

  const handlers = new Map()
  const mockCtx = {
    effect(fn) { return fn() },
    get(name) {
      if (name === 'webServer') {
        return { register(spec) { handlers.set(spec.path, spec.handler); return () => {} } }
      }
      return undefined
    },
  }
  registerRoutes(mockCtx, () => {}, { allowedRoots: [repoA] })

  await checkAsync('all mounted routes block non-loopback host, POST, and escaped ?root=', async () => {
    const statusHandler = handlers.get('/api/memledger/status')
    assert.equal(typeof statusHandler, 'function')
    const call = async (req) => {
      let code = 0
      let body = ''
      await statusHandler(req, { writeHead(c) { code = c }, end(t) { body = t } })
      return { code, json: JSON.parse(body || '{}') }
    }
    const okRes = await call({ url: `/api/memledger/status?root=${encodeURIComponent(repoA)}`, socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:8080' } })
    assert.equal(okRes.code, 200)
    const escRes = await call({ url: `/api/memledger/status?root=${encodeURIComponent(repoEvil)}` })
    assert.equal(escRes.code, 403)
    const rebindRes = await call({ url: `/api/memledger/status?root=${encodeURIComponent(repoA)}`, headers: { host: 'attacker.local' } })
    assert.equal(rebindRes.code, 403)
    const postRes = await call({ method: 'POST', url: `/api/memledger/status?root=${encodeURIComponent(repoA)}` })
    assert.equal(postRes.code, 405)
    const nullRes = await call({ url: `/api/memledger/status?root=${encodeURIComponent(repoA + '\0x')}` })
    assert.equal(nullRes.code, 403)
  })

  console.log('3. host contract probe (#2):')
  check('probeHostContract detects missing required tools.register and rc.2-rc.4 compatibility', () => {
    const emptyRes = probeHostContract({})
    assert.equal(emptyRes.ok, false)
    assert.deepEqual(emptyRes.missingRequired, ['tools.register'])

    const okCtx = {
      dshVersion: '0.3.0-rc.4',
      features: { guidance: true },
      effect() {},
      on() {},
      get(name) {
        if (name === 'tools') return { register() {} }
        if (name === 'webServer') return { register() {} }
        return undefined
      },
    }
    const okRes = probeHostContract(okCtx)
    assert.equal(okRes.ok, true)
    assert.equal(okRes.versionCompatible, true)
    assert.equal(okRes.capabilities.guidance, true)
    assert.equal(satisfiesDshRange('0.3.0-rc.3', '>=0.3.0-alpha.1 <0.4.0-0'), true)
  })

  console.log('4. unified managed-block boundary (#16):')
  check('findManagedBlock classifies absent/valid/unclosed/inverted/duplicate accurately', () => {
    assert.equal(findManagedBlock('plain text').state, 'absent')
    assert.equal(findManagedBlock(`a\n${BEGIN_MARKER}\nbody\n${END_MARKER}\nb`).state, 'valid')
    assert.equal(findManagedBlock(`a\n${BEGIN_MARKER}\nbody`).state, 'unclosed')
    assert.equal(findManagedBlock(`${END_MARKER}\nbody\n${BEGIN_MARKER}`).state, 'inverted')
    assert.equal(findManagedBlock(`${BEGIN_MARKER}1${END_MARKER}\n${BEGIN_MARKER}2${END_MARKER}`).state, 'duplicate')
  })

  check('inject/remove/inspect refuse to silently corrupt malformed markers', () => {
    const badFile = join(root, 'BAD_AGENTS.md')
    const original = `# User rules\n${BEGIN_MARKER}\nunclosed content\n`
    writeFileSync(badFile, original, 'utf-8')
    const st = inspectRulesStatus(badFile)
    assert.equal(st.ok, false)
    assert.equal(st.blockState, 'unclosed')
    const rm = removeAgentsRulesBlock(badFile)
    assert.equal(rm.ok, false)
    assert.equal(rm.reason, 'managed-block-malformed')
    const inj = ensureAgentsRulesInjected(badFile)
    assert.equal(inj.ok, false)
    assert.equal(inj.reason, 'managed-block-malformed')
    assert.equal(readFileSync(badFile, 'utf-8'), original)
  })

  console.log('5. injection surface snapshot (#9):')
  check('buildInjectionSnapshot is clean and diffInjectionSnapshots catches drift', () => {
    const s1 = buildInjectionSnapshot({ version: '0.5.1' })
    const s2 = buildInjectionSnapshot({ version: '0.5.2' })
    assert.equal(s1.variants.search.hasBeginEnd, true)
    assert.equal(s1.variants.search.versionStampLastLine, true)
    assert.equal(s1.variants.search.hasNestedComment, false)
    assert.equal(s1.variants.search.hasInvisibleUnicode, false)
    assert.equal(s1.variants.search.lintOk, true)
    assert.equal(s1.coreTools.ok, true)
    assert.deepEqual(diffInjectionSnapshots(s1, s2), [], 'version bump alone must keep prefixHash & contract identical')

    const tampered = JSON.parse(JSON.stringify(s1))
    tampered.variants.search.prefixHash = 'deadbeefdeadbeef'
    const drifts = diffInjectionSnapshots(s1, tampered)
    assert.equal(drifts.some((d) => d.field === 'variants.search.prefixHash'), true)
  })

  console.log(`\nALL B3 SECURITY/HOST CHECKS PASSED (${passed} checks)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
