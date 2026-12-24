// Smoke test for the host-side GUI route registration.
//
// Regression guard for the "台账与地图一直加载中" incident:
// real Cordis contexts throw when a plugin reads an undeclared property such as
// `ctx.config`. The GUI route sub-plugin only injects `webServer`, so that
// optional config read aborted registerRoutes() before the first route was
// installed. The browser's fetch then received 404 forever.
//
// This test models the real lifecycle (webServer arrives after apply, inject
// callback receives a child context with only webServer injected) and asserts
// that every route is installed, disposed, and restored without relying on the
// ambient test host.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const HOME = mkdtempSync(join(tmpdir(), 'memledger-routes-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.DSH_HOME = join(HOME, '.dsh')
process.env.MEMLEDGER_ALLOWED_ROOTS = ''

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log('  PASS  ' + label)
  else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

const EXPECTED_ROUTES = [
  '/api/memledger/status',
  '/api/memledger/entries',
  '/api/memledger/map',
  '/api/memledger/stats',
  '/api/memledger/suites',
  '/api/memledger/recall-export',
  '/api/memledger/rules-status',
  '/api/memledger/patrol',
  '/api/memledger/reviews',
  '/api/memledger/eval',
  '/api/memledger/autopsy',
]

async function main() {
  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)

  const logs = []
  const registeredTools = new Map()
  const routes = new Map()
  const injected = []
  let webServerReady = false

  const webServer = {
    register(route) {
      if (routes.has(route.path)) throw new Error('duplicate route: ' + route.path)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }

  const outerTarget = {
    effect(fn, label) {
      const dispose = fn()
      if (typeof dispose !== 'function') return () => {}
      return dispose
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
      if (name === 'webServer') return webServerReady ? webServer : undefined
      if (strict === false) return undefined
      throw new Error('missing service: ' + name)
    },
    inject(deps, callback) {
      injected.push({ deps, callback })
      return () => {}
    },
    logger() {
      return { warn: (message) => logs.push(String(message)) }
    },
  }
  const outerCtx = new Proxy(outerTarget, {
    get(target, prop, receiver) {
      // Cordis throws when a plugin reads an undeclared service directly.
      if (prop === 'config') throw new Error('cannot get property "config" without inject')
      return Reflect.get(target, prop, receiver)
    },
  })

  let applyError = null
  try {
    mod.apply(outerCtx, {})
  } catch (cause) {
    applyError = cause
  }
  check('apply does not throw on a real-Cordis-like context', applyError === null, applyError && applyError.stack)
  check('registers the agent tools', registeredTools.size === 8, String(registeredTools.size))
  check('mounted a webServer inject subscription', injected.some(({ deps }) => deps.includes('webServer')), JSON.stringify(injected.map((x) => x.deps)))
  check('no GUI routes are installed before webServer is ready', routes.size === 0, JSON.stringify([...routes.keys()]))
  check('no route-registration error was logged', !logs.some((line) => line.includes('routes failed to mount')), JSON.stringify(logs))

  function fireInject() {
    const disposers = []
    const childTarget = {
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return typeof dispose === 'function' ? dispose : () => {}
      },
      get(name, strict) {
        if (name === 'webServer') return webServer
        if (strict === false) return undefined
        return undefined
      },
    }
    const childCtx = new Proxy(childTarget, {
      get(target, prop, receiver) {
        if (prop === 'config') throw new Error('cannot get property "config" without inject')
        return Reflect.get(target, prop, receiver)
      },
    })
    for (const { deps, callback } of injected) {
      if (deps.includes('webServer')) callback(childCtx)
    }
    return disposers
  }

  webServerReady = true
  const disposers = fireInject()
  for (const route of EXPECTED_ROUTES) {
    check('mounted ' + route, routes.has(route), JSON.stringify([...routes.keys()]))
  }
  check('all 11 GUI routes are mounted', routes.size === EXPECTED_ROUTES.length, String(routes.size))
  check('routes own effect disposers', disposers.length === EXPECTED_ROUTES.length, String(disposers.length))
  check('registration did not emit an error log', !logs.some((line) => line.includes('routes failed to mount')), JSON.stringify(logs))

  const status = routes.get('/api/memledger/status')
  let statusCode = 0
  let payload = null
  if (status) {
    await status.handler(
      { method: 'GET', url: '/api/memledger/status?root=' + encodeURIComponent(ROOT), headers: { host: '127.0.0.1:12345' }, socket: { remoteAddress: '127.0.0.1' } },
      {
        writeHead(code) { statusCode = code },
        end(text) { payload = JSON.parse(text) },
      },
    )
  }
  check('a mounted route answers a loopback request with 200 JSON', statusCode === 200 && payload?.ok === true, 'status=' + statusCode + ' body=' + JSON.stringify(payload)?.slice(0, 200))

  for (const dispose of disposers.reverse()) dispose()
  check('disposing the webServer-injected context removes all GUI routes', routes.size === 0, JSON.stringify([...routes.keys()]))

  const restored = fireInject()
  check('a later webServer injection restores all 11 GUI routes', routes.size === EXPECTED_ROUTES.length, String(routes.size))
  for (const dispose of restored.reverse()) dispose()
  check('second disposal leaves no leaked routes', routes.size === 0, String(routes.size))

  if (failures === 0) {
    console.log('ALL ROUTE REGISTRATION CHECKS PASSED')
    return 0
  }
  console.log(failures + ' CHECK(S) FAILED')
  return 1
}

let code = 1
try {
  code = await main()
} catch (cause) {
  console.error('TEST HARNESS CRASHED:', cause && cause.stack ? cause.stack : cause)
} finally {
  rmSync(HOME, { recursive: true, force: true })
}
process.exit(code)
