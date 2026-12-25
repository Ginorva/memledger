#!/usr/bin/env node
// release-gate.mjs — Pre-release & pre-upgrade safety gate for dsh-memledger.
//
// Prevents shipping a broken plugin or breaking the workspace ledger during upgrades:
//   1. Version parity across package.json, plugin manifests, rule/MCP fallbacks, SKILL.md, scripts.
//   2. Strict Cordis Proxy & route registration smoke tests, plus distribution bundle builds.
//   3. Real-ledger non-pollution guard: hashes the repo's real ledger & sidecars before
//      and after tests to prove tests never touch real ledger files.
//   4. Self-ledger integrity gate: anchors, chain replay, and no stale machine-verified receipts.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { readChainRecords, verifyChain } from '../lib/ledger-chain.js'
import { readMachineVerified } from '../lib/machine-verify.js'
import { canonicalEntryHash } from '../lib/entry-hash.js'

const ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))))

const LEDGER_GUARD_FILES = [
  'docs/变更台账.md',
  'docs/变更台账.chain.jsonl',
  'docs/.memledger/machine-verified.json',
  'docs/.memledger/pending.jsonl',
]

function fileSha256(absPath) {
  if (!existsSync(absPath)) return 'MISSING'
  return createHash('sha256').update(readFileSync(absPath)).digest('hex')
}

function snapshotLedgerFiles() {
  const map = new Map()
  for (const rel of LEDGER_GUARD_FILES) {
    map.set(rel, fileSha256(join(ROOT, rel)))
  }
  return map
}

function checkVersionParity(failures) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
  const ver = String(pkg.version || '').trim()
  const claudePlugin = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf-8'))
  const codexPlugin = JSON.parse(readFileSync(join(ROOT, '.codex-plugin', 'plugin.json'), 'utf-8'))
  const skillRaw = readFileSync(join(ROOT, 'skills', 'memledger', 'SKILL.md'), 'utf-8')
  const injectRaw = readFileSync(join(ROOT, 'lib', 'inject-rules.js'), 'utf-8')
  const mcpRaw = readFileSync(join(ROOT, 'lib', 'mcp-server.js'), 'utf-8')
  const wbRaw = readFileSync(join(ROOT, 'scripts', 'build-workbuddy-connector.mjs'), 'utf-8')
  const probeRaw = readFileSync(join(ROOT, 'scripts', 'probe-distribution.mjs'), 'utf-8')

  const checks = [
    ['.claude-plugin/plugin.json version', claudePlugin.version === ver, `${claudePlugin.version} vs ${ver}`],
    ['.codex-plugin/plugin.json version', codexPlugin.version === ver, `${codexPlugin.version} vs ${ver}`],
    ['skills/memledger/SKILL.md version', new RegExp(`^version:\\s*"${ver.replace(/\./g, '\\.')}"`, 'm').test(skillRaw), ver],
    ['lib/inject-rules.js fallback version', injectRaw.includes(`'${ver}'`), ver],
    ['lib/mcp-server.js fallback version', mcpRaw.includes(`'${ver}'`), ver],
    ['scripts/build-workbuddy-connector.mjs fallback version', wbRaw.includes(`'${ver}'`), ver],
    ['scripts/probe-distribution.mjs user-agent version', probeRaw.includes(`dsh-memledger-probe/${ver}`), ver],
  ]

  for (const [label, ok, detail] of checks) {
    if (ok) {
      console.log(`  PASS  version parity: ${label} (${ver})`)
    } else {
      failures.push(`version parity failed: ${label} (${detail})`)
      console.log(`  FAIL  version parity: ${label} (${detail})`)
    }
  }
}

function runScript(relPath, failures) {
  try {
    execFileSync(process.execPath, [join(ROOT, relPath)], {
      cwd: ROOT,
      stdio: 'inherit',
      timeout: 60_000,
    })
    console.log(`  PASS  script: ${relPath}`)
  } catch (err) {
    failures.push(`script failed: ${relPath} (${err.message})`)
    console.log(`  FAIL  script: ${relPath}`)
  }
}

async function checkEntrypointImports(failures) {
  for (const rel of ['lib/index.js', 'lib/mcp-server.js', 'lib/cli.js', 'lib/hook-handler.js']) {
    try {
      await import(pathToFileURL(join(ROOT, rel)).href)
      console.log(`  PASS  ESM import: ${rel}`)
    } catch (err) {
      failures.push(`ESM import failed: ${rel} (${err.message})`)
      console.log(`  FAIL  ESM import: ${rel} -> ${err.message}`)
    }
  }
}

function checkSelfLedgerIntegrity(failures) {
  const mgr = new LedgerManager(ROOT)
  if (!mgr.hasLedger()) {
    console.log('  PASS  self-ledger: skipped (no docs/变更台账.md)')
    return
  }
  const verifyRes = mgr.verify()
  if (verifyRes.ok) {
    console.log(`  PASS  self-ledger anchors (${verifyRes.oks.length} alive)`)
  } else {
    failures.push(`self-ledger anchor check failed: ${verifyRes.fails.join('; ')}`)
    console.log(`  FAIL  self-ledger anchors: ${verifyRes.fails.join('; ')}`)
  }

  const primary = mgr.readPrimaryEntries()
  const chainRes = verifyChain(primary, readChainRecords(ROOT))
  if (chainRes.ok) {
    console.log(`  PASS  self-ledger chain replay (${primary.length} entries, prefix=${chainRes.legacyPrefixCount}, chained=${chainRes.chainedCount})`)
  } else {
    failures.push(`self-ledger chain replay failed: ${chainRes.brokenReason} at #${chainRes.brokenAt} (${chainRes.entryId || ''})`)
    console.log(`  FAIL  self-ledger chain replay: ${chainRes.brokenReason} at #${chainRes.brokenAt} (${chainRes.entryId || ''})`)
  }

  const mvMap = readMachineVerified(ROOT)
  const staleMv = []
  for (const e of primary) {
    const rec = mvMap.get(e.id)
    if (rec && canonicalEntryHash(e) !== rec.sha256) {
      staleMv.push(e.id)
    }
  }
  if (staleMv.length === 0) {
    console.log(`  PASS  self-ledger machine-verified hashes (${mvMap.size} checked, 0 stale)`)
  } else {
    failures.push(`stale machine-verified entries: ${staleMv.join(', ')}`)
    console.log(`  FAIL  stale machine-verified entries: ${staleMv.join(', ')}`)
  }
}

async function main() {
  const failures = []
  console.log('=== MemLedger Release & Upgrade Gate ===')

  console.log('\n[1/5] Version parity checks...')
  checkVersionParity(failures)

  console.log('\n[2/5] Entrypoint ESM import checks...')
  await checkEntrypointImports(failures)

  console.log('\n[3/5] Strict host & ledger regression tests (with real-ledger hash guard)...')
  const before = snapshotLedgerFiles()
  runScript('test/cordis-strict-smoke.mjs', failures)
  runScript('test/route-registration-smoke.mjs', failures)
  runScript('test/ledger-chain-smoke.mjs', failures)
  runScript('test/distribution-smoke.mjs', failures)
  const after = snapshotLedgerFiles()
  for (const rel of LEDGER_GUARD_FILES) {
    if (before.get(rel) !== after.get(rel)) {
      failures.push(`real ledger file mutated by test run: ${rel}`)
      console.log(`  FAIL  real ledger mutated during tests: ${rel}`)
    }
  }
  if (!failures.some((f) => f.includes('real ledger file mutated'))) {
    console.log('  PASS  real-ledger non-pollution guard (0 bytes altered by tests)')
  }

  console.log('\n[4/5] Bundle build & strict validation...')
  runScript('scripts/build-claude-bundle.mjs', failures)
  runScript('scripts/build-workbuddy-connector.mjs', failures)

  console.log('\n[5/5] Self-ledger integrity gate (anchors + chain replay + machine-verified)...')
  checkSelfLedgerIntegrity(failures)

  console.log('')
  if (failures.length === 0) {
    console.log('ALL RELEASE GATE CHECKS PASSED')
    process.exit(0)
  }
  console.log(`RELEASE GATE FAILED (${failures.length} issue(s)):`)
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}

main().catch((err) => {
  console.error('RELEASE GATE CRASHED:', err)
  process.exit(1)
})
