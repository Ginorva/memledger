// Smoke test for strict Cordis Proxy safety across the entire plugin lifecycle,
// degraded-reason observability, and non-destructive markEntryAdopted behavior.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LedgerManager } from '../lib/ledger-manager.js'
import { probeHostContract } from '../lib/host-contract.js'
import { supportsHostGuidance } from '../lib/guidance.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(tmpdir(), `memledger-strict-cordis-${process.pid}-${Date.now()}`)

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log('  PASS  ' + label)
  else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function makeStrictCordisProxy(target, undeclaredProps = new Set(['config', 'features', 'dshVersion'])) {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === 'string' && undeclaredProps.has(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return Reflect.get(obj, prop, receiver)
    },
  })
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  const wsDir = join(LAB, 'workspace')
  const homeDir = join(LAB, 'home')
  mkdirSync(join(wsDir, 'docs'), { recursive: true })
  mkdirSync(join(homeDir, '.dsh'), { recursive: true })

  const prevHome = process.env.HOME
  const prevProfile = process.env.USERPROFILE
  const prevDshHome = process.env.DSH_HOME
  const prevCwd = process.cwd()

  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  process.env.DSH_HOME = join(homeDir, '.dsh')

  try {
    const mgr = new LedgerManager(wsDir)
    mgr.initWorkspace([])
    process.chdir(wsDir)

    const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)

    const logs = []
    const registeredTools = new Map()
    const routes = new Map()
    const events = new Map()
    const injected = []
    const disposers = []

    const webServer = {
      register(spec) {
        routes.set(spec.path, spec)
        return () => routes.delete(spec.path)
      },
    }

    const strictOuterCtx = makeStrictCordisProxy({
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
        return typeof d === 'function' ? d : () => {}
      },
      get(name, strict) {
        if (name === 'tools') {
          return {
            register(spec) {
              registeredTools.set(spec.name, spec)
              return () => registeredTools.delete(spec.name)
            },
          }
        }
        if (name === 'dsh-tools') return { defineTool() {} }
        if (name === 'webServer') return undefined
        if (strict === false) return undefined
        throw new Error('missing service: ' + name)
      },
      inject(deps, cb) {
        injected.push({ deps, cb })
        return () => {}
      },
      on(event, handler) {
        events.set(event, handler)
        return () => events.delete(event)
      },
      logger() {
        return { warn: (msg) => logs.push(String(msg)) }
      },
    })

    let applyErr = null
    try {
      mod.apply(strictOuterCtx)
    } catch (err) {
      applyErr = err
    }
    check('1. apply() does not throw on strict Cordis Proxy', applyErr === null, applyErr && applyErr.stack)
    check('2. all 8 agent tools register cleanly under strict Proxy', registeredTools.size === 8, String(registeredTools.size))
    check(
      '3. step 2 (AGENTS.md rule sync) succeeds without throwing on ctx.config',
      existsSync(join(homeDir, '.dsh', 'AGENTS.md')) && !logs.some((l) => l.includes('failed to sync agent rules')),
      JSON.stringify(logs),
    )
    check(
      '4. supportsHostGuidance still detects dsh-tools even when ctx.features/ctx.config throw',
      supportsHostGuidance(strictOuterCtx) === true,
    )
    const contract = probeHostContract(strictOuterCtx)
    check('5. probeHostContract handles strict Proxy without throwing', contract.ok === true && contract.capabilities.guidance === true)
    check('6. tools/post-execute hook mounts cleanly under strict Proxy', events.has('tools/post-execute'))

    // Fire delayed webServer injection with a strict child context
    const strictWebChild = makeStrictCordisProxy({
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
        return typeof d === 'function' ? d : () => {}
      },
      get(name) {
        if (name === 'webServer') return webServer
        return undefined
      },
    })
    for (const item of injected) {
      if (item.deps.includes('webServer')) item.cb(strictWebChild)
    }
    check('7. all 11 GUI routes mount on strict webServer child context', routes.size === 11, String(routes.size))
    check('8. zero error/degradation warnings logged across all 4 apply() stages', logs.length === 0, JSON.stringify(logs))

    // Verify /api/memledger/status answers 200 and exposes clean chainIntegrity
    const statusRoute = routes.get('/api/memledger/status')
    let statusCode = 0
    let statusJson = null
    if (statusRoute) {
      await statusRoute.handler(
        { method: 'GET', url: `/api/memledger/status?root=${encodeURIComponent(wsDir)}`, headers: { host: '127.0.0.1:8080' }, socket: { remoteAddress: '127.0.0.1' } },
        {
          writeHead(c) { statusCode = c },
          end(t) { statusJson = JSON.parse(t) },
        },
      )
    }
    check('9. /api/memledger/status returns 200 with ok=true under strict Proxy', statusCode === 200 && statusJson?.ok === true, JSON.stringify(statusJson))

    // Verify markEntryAdopted preserves CRLF and does not rewrite when already adopted
    const addRes = mgr.add({
      id: 'CL-20261225-01',
      title: '严格代理回归条目',
      date: '2026-12-25',
      type: '修复',
      status: '已落地',
      repo: '本仓',
      background: '测试严格代理',
      change: '新增守卫',
      why: '防止 Cordis 未注入属性读取崩溃',
      tradeoff: '无',
      anchor: 'lib/index.js::apply',
      commit: 'HEAD',
      verify: 'node test/cordis-strict-smoke.mjs',
      keywords: ['cordis', 'strict-proxy'],
    })
    check('10. ledger add succeeds in temp workspace', addRes.success === true, JSON.stringify(addRes))

    // Convert ledger to CRLF to verify CRLF preservation during markEntryAdopted
    const ledgerPath = mgr.getLedgerPath()
    const crlfRaw = readFileSync(ledgerPath, 'utf-8').replace(/\r?\n/g, '\r\n')
    writeFileSync(ledgerPath, crlfRaw, 'utf-8')
    const adopted1 = mgr.markEntryAdopted('CL-20261225-01', ['lib/index.js'])
    const afterFirstAdopt = readFileSync(ledgerPath, 'utf-8')
    const adopted2 = mgr.markEntryAdopted('CL-20261225-01', ['lib/index.js'])
    check(
      '11. markEntryAdopted preserves CRLF and skips redundant rewrite when unchanged',
      adopted1.ok === true &&
        afterFirstAdopt.includes('\r\n') &&
        !/[^\r]\n/.test(afterFirstAdopt) &&
        adopted2.ok === true &&
        adopted2.unchanged === true,
      JSON.stringify({ adopted1, adopted2 }),
    )

    for (const d of disposers.reverse()) d()
  } finally {
    process.chdir(prevCwd)
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    rmSync(LAB, { recursive: true, force: true })
  }

  if (failures === 0) {
    console.log('\nALL STRICT CORDIS CHECKS PASSED')
    process.exit(0)
  }
  console.log(`\n${failures} CHECK(S) FAILED`)
  process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
