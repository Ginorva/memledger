// routes.js — optional read-only HTTP routes for DSH Web GUI client view.
//
// Serves:
//   GET /api/memledger/status   → ledger counts, map status, workspace root
//   GET /api/memledger/entries  → parsed change ledger entries with filters
//   GET /api/memledger/map      → codebase skeleton map data & raw markdown
//
// Follows graceful degradation: if ctx.webServer is absent or disabled,
// it logs cleanly and returns false. It never throws into apply().

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { LedgerManager } from './ledger-manager.js'
import { parseLedgerMarkdown } from './markdown-parser.js'
import { MAP_RELATIVE, scanCodebaseMap } from './scanner-map.js'
import { statsRegistry, readActiveRoot } from './stats.js'
import { discoverPrograms, listSuites, readRuns, suiteHealth } from './suite.js'
import { supersessionMap, entryKey } from './supersede.js'
import { buildRecallExportEntries, RECALL_EXPORT_RELATIVE } from './recall-export.js'
import { inspectRulesStatus, defaultAgentsMdPath } from './inject-rules.js'
import { buildToolSpecs } from './agent-tools.js'
import { lintCoreToolSpecs } from './rule-lint.js'
import { readChainRecords, verifyChain } from './ledger-chain.js'
import { readPatrolReport } from './patrol.js'
import { readAnchorAliases, readMachineVerified } from './machine-verify.js'
import { readAdversarialReviews, selectAdversarialCandidates } from './review.js'
import { computeAutoEval } from './eval-loop.js'
import { resolveStorageRoot } from './vault.js'
import { ledgerPathOf } from './workspace-resolver.js'
import { assertPathInRoot, checkLoopbackRequest } from './scope-fence.js'
import { runGitAutopsy } from './autopsy.js'

const STATUS_PATH = '/api/memledger/status'
const ENTRIES_PATH = '/api/memledger/entries'
const MAP_PATH = '/api/memledger/map'
const STATS_PATH = '/api/memledger/stats'
const SUITES_PATH = '/api/memledger/suites'
const RECALL_EXPORT_PATH = '/api/memledger/recall-export'
const RULES_STATUS_PATH = '/api/memledger/rules-status'
const PATROL_PATH = '/api/memledger/patrol'
const REVIEWS_PATH = '/api/memledger/reviews'
const EVAL_PATH = '/api/memledger/eval'
const AUTOPSY_PATH = '/api/memledger/autopsy'
const LEDGER_RELATIVE = join('docs', '变更台账.md')

const PENDING_STATUSES = ['未做', '搁置', '待验证', '已回退', '已废弃', '进行中']

function headerCwd(record) {
  const header = record?.header ?? record?.session
  const cwd = header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

function liveSessionCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  try {
    const sessions = ctx.get('sessions', false)
    if (sessions === undefined || typeof sessions.get !== 'function') return undefined
    return headerCwd(sessions.get(sessionId))
  } catch {
    return undefined
  }
}

async function restoredSessionCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  try {
    const query = ctx.get('sessionQuery', false)
    if (query !== undefined && typeof query.readSession === 'function') {
      const cwd = headerCwd(await query.readSession(sessionId))
      if (cwd !== undefined) return cwd
    }
  } catch {
    // fall through
  }
  return undefined
}

/**
 * Walk upward from `start` to find the nearest directory containing
 * a ledger or map file.  Returns `start` unchanged when none is found.
 * This mirrors agent-tools' `readRoot` logic so that the GUI resolves
 * the same root the tools recorded stats against.
 */
function walkToLedgerRoot(start) {
  let cursor = start
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(cursor, LEDGER_RELATIVE)) || existsSync(join(cursor, MAP_RELATIVE))) {
      return cursor
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return start
}

function readOptionalContextConfig(ctx) {
  if (!ctx || typeof ctx !== 'object') return {}
  try {
    // Cordis throws when a plugin reads an undeclared service. `config` is
    // optional here: declaration-only mock contexts and older DSH builds may
    // not expose it, and a missing config must never abort route registration.
    const config = ctx.config
    return config && typeof config === 'object' ? config : {}
  } catch {
    return {}
  }
}

function getAllowedRoots(ctx, options = {}) {
  if (Array.isArray(options?.allowedRoots) && options.allowedRoots.length > 0) {
    return options.allowedRoots.filter((r) => typeof r === 'string' && r.trim().length > 0)
  }
  const contextConfig = readOptionalContextConfig(ctx)
  if (Array.isArray(contextConfig.allowedRoots) && contextConfig.allowedRoots.length > 0) {
    return contextConfig.allowedRoots.filter((r) => typeof r === 'string' && r.trim().length > 0)
  }
  const envRoots = process.env.MEMLEDGER_ALLOWED_ROOTS
  if (typeof envRoots === 'string' && envRoots.trim().length > 0) {
    return envRoots.split(/[;,]/).map((s) => s.trim()).filter(Boolean)
  }
  return []
}

async function resolveRoot(ctx, url, allowedRoots = []) {
  const explicit = url.searchParams.get('root')
  if (typeof explicit === 'string' && explicit.length > 0) {
    if (explicit.includes('\0')) {
      const err = new Error('invalid root parameter')
      err.statusCode = 403
      throw err
    }
    if (allowedRoots.length > 0) {
      const check = assertPathInRoot(explicit, allowedRoots)
      if (!check.ok) {
        const err = new Error('root outside allowed scope')
        err.statusCode = 403
        throw err
      }
      return { root: check.resolved, source: 'query' }
    }
    return { root: resolve(explicit), source: 'query' }
  }

  // The agent tools resolve their root from the *session* cwd (see `readRoot`
  // in agent-tools.js, which reads `exec.agent.session.header.cwd`). The GUI
  // must resolve the same directory, so the session cwd wins whenever the
  // request carries one; `process.cwd()` is only the last-resort fallback.
  const sessionId = url.searchParams.get('session')
  const fromSession = liveSessionCwd(ctx, sessionId) ?? (await restoredSessionCwd(ctx, sessionId))
  if (fromSession !== undefined) {
    const walked = walkToLedgerRoot(resolve(fromSession))
    return { root: walked, source: 'session' }
  }

  if (process.env.MEMLEDGER_ROOT) return { root: resolve(process.env.MEMLEDGER_ROOT), source: 'env' }

  // No session id on the request: use the workspace the agent last wrote to,
  // so the dashboard reads the same ledger the tool calls just recorded into.
  const lastActive = readActiveRoot()
  if (lastActive !== undefined) return { root: resolve(lastActive), source: 'last-active' }

  const fromProcess = walkToLedgerRoot(process.cwd())
  if (fromProcess !== process.cwd() || existsSync(join(process.cwd(), LEDGER_RELATIVE))) {
    return { root: fromProcess, source: 'walk' }
  }

  return { root: process.cwd(), source: 'cwd' }
}

function sendJson(response, status, payload) {
  const text = JSON.stringify(payload)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  })
  response.end(text)
}

function readEntries(root) {
  const ledgerPath = ledgerPathOf(root)
  if (!existsSync(ledgerPath)) return []
  try {
    return parseLedgerMarkdown(readFileSync(ledgerPath, 'utf-8'))
  } catch {
    return []
  }
}

export function registerRoutes(ctx, log = () => {}, options = {}) {
  let webServer
  try {
    webServer = ctx.get('webServer', false)
  } catch {
    webServer = undefined
  }

  if (webServer === undefined || typeof webServer.register !== 'function') {
    log('webServer not available; GUI read-only routes skipped')
    return false
  }

  if (typeof ctx.effect !== 'function') {
    log('effect service absent; skipping route registration')
    return false
  }

  const allowedRoots = getAllowedRoots(ctx, options)
  const rawWebServer = webServer
  webServer = {
    register(spec) {
      return rawWebServer.register({
        ...spec,
        handler: async (request, response) => {
          const guard = checkLoopbackRequest(request)
          if (!guard.ok) {
            sendJson(response, guard.status || 403, { ok: false, error: guard.reason })
            return
          }
          try {
            const url = new URL(request.url ?? spec.path, 'http://localhost')
            const qRoot = url.searchParams.get('root')
            if (qRoot) {
              if (qRoot.includes('\0')) {
                sendJson(response, 403, { ok: false, error: 'invalid root parameter' })
                return
              }
              if (allowedRoots.length > 0) {
                const fence = assertPathInRoot(qRoot, allowedRoots)
                if (!fence.ok) {
                  sendJson(response, 403, { ok: false, error: 'root outside allowed scope' })
                  return
                }
              }
            }
            const qPath = url.searchParams.get('path')
            if (qPath) {
              if (qPath.includes('\0')) {
                sendJson(response, 403, { ok: false, error: 'invalid path parameter' })
                return
              }
              if (allowedRoots.length > 0) {
                const fence = assertPathInRoot(qPath, allowedRoots)
                if (!fence.ok) {
                  sendJson(response, 403, { ok: false, error: 'path outside allowed scope' })
                  return
                }
              }
            }
          } catch {
            // fall through to inner handler error handling
          }
          return spec.handler(request, response)
        },
      })
    },
  }

  // 1. Status route
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: STATUS_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? STATUS_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const entries = readEntries(root)
            const pending = entries.filter((e) => PENDING_STATUSES.includes(e.status))
            const pendingConflictsCount = entries.filter((e) => e.conflictState === 'pending').length
            const primary = new LedgerManager(root).readPrimaryEntries()
            const chainRes = verifyChain(primary, readChainRecords(root))
            const mapPath = join(resolveStorageRoot(root), MAP_RELATIVE)
            const hasMap = existsSync(mapPath)

            sendJson(response, 200, {
              ok: true,
              root,
              rootSource: source,
              hasLedger: existsSync(ledgerPathOf(root)),
              totalCount: entries.length,
              pendingCount: pending.length,
              pendingConflictsCount,
              chainIntegrity: { ok: chainRes.ok, head: chainRes.head, brokenAt: chainRes.brokenAt, affectedGroup: chainRes.affectedGroup },
              hasMap,
              mapPath,
              stats: statsRegistry.get(root).toJSON(),
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: status route',
  )

  // 2. Entries route
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: ENTRIES_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? ENTRIES_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const ledgerPath = ledgerPathOf(root)
            if (!existsSync(ledgerPath)) {
              sendJson(response, 200, { ok: true, root, rootSource: source, entries: [] })
              return
            }
            const manager = new LedgerManager(root)
            const all = manager.reload()
            const supersededBy = supersessionMap(all)
            const query = url.searchParams.get('q') ?? ''
            const status = url.searchParams.get('status')
            const searchResults = manager.search({ query, status: status || undefined })
            const entries = searchResults.map((e) => ({
              ...e,
              supersededBy: supersededBy.get(entryKey(e)) || null,
            }))
            sendJson(response, 200, {
              ok: true,
              root,
              rootSource: source,
              entries,
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: entries route',
  )

  // 3. Map route — with per-root TTL cache to avoid redundant scans.
  //
  // The codebase map is expensive to generate (it reads every file in the tree).
  // The agent tools already persist the result to docs/项目结构.md, so this
  // route prefers reading that file. A full rescan only happens when the cached
  // file is absent or older than 30 seconds (configurable via MEMLEDGER_MAP_TTL).
  const _mapCache = new Map()  // root → { data, ts }
  const MAP_TTL_MS = Number(process.env.MEMLEDGER_MAP_TTL) || 30_000

  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: MAP_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? MAP_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const mapPath = join(resolveStorageRoot(root), MAP_RELATIVE)
            const forceRefresh = url.searchParams.get('refresh') === '1'

            // Check TTL cache
            const cached = _mapCache.get(root)
            const now = Date.now()
            if (!forceRefresh && cached && (now - cached.ts) < MAP_TTL_MS) {
              sendJson(response, 200, {
                ok: true,
                root,
                rootSource: source,
                hasMap: true,
                mapPath,
                fileCount: cached.data.fileCount,
                symbolCount: cached.data.symbolCount,
                files: cached.data.files,
                markdown: cached.data.markdown,
                cached: true,
              })
              return
            }

            // Try to read from the persisted map file first (avoids full scan
            // when the tool already wrote it). Only fall back to a live scan
            // when the file doesn't exist or was explicitly refreshed.
            let markdown = ''
            let mapData
            if (!forceRefresh && existsSync(mapPath)) {
              markdown = readFileSync(mapPath, 'utf-8')
              // Light metadata scan: cheaper than full scan, extracts only counts
              mapData = scanCodebaseMap(root, { metadataOnly: false })
            } else {
              mapData = scanCodebaseMap(root, {})
              if (existsSync(mapPath)) {
                markdown = readFileSync(mapPath, 'utf-8')
              }
            }

            // Update cache
            const cacheEntry = {
              fileCount: mapData.fileCount,
              symbolCount: mapData.symbolCount,
              files: mapData.files,
              markdown,
            }
            _mapCache.set(root, { data: cacheEntry, ts: now })

            sendJson(response, 200, {
              ok: true,
              root,
              rootSource: source,
              hasMap: existsSync(mapPath),
              mapPath,
              fileCount: mapData.fileCount,
              symbolCount: mapData.symbolCount,
              files: mapData.files,
              markdown,
              cached: false,
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: map route',
  )

  // 4. Stats route — per-workspace effectiveness statistics endpoint
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: STATS_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? STATS_PATH, 'http://localhost')
            const { root } = await resolveRoot(ctx, url)
            const stats = statsRegistry.get(root)
            sendJson(response, 200, {
              ok: true,
              root,
              ...stats.toJSON(),
              summary: stats.toCompactSummary(),
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: stats route',
  )

  // 5. Suites route — contract suites, run history and debts, for the GUI tab.
  //
  // Read-only on purpose: the GUI shows the score, it does not run the commands.
  // An unauthenticated localhost POST that spawns processes is not a feature.
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: SUITES_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? SUITES_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const suites = listSuites(root)
            const programs = discoverPrograms(root)
            const health = suiteHealth(root, readEntries(root))
            const runs = readRuns(root)
            const payload = suites.map((suite) => {
              // Partial runs (selected by a diff) are evidence, not a program
              // score; the trend only shows full runs.
              const programRuns = runs.filter((run) => run.program === suite.program && !run.partial)
              const last = programRuns.length > 0 ? programRuns[programRuns.length - 1] : null
              const lastById = new Map((last?.cases ?? []).map((result) => [result.id, result]))
              return {
                program: suite.program,
                description: programs.find((program) => program.name === suite.program)?.description ?? '',
                version: suite.version,
                drift: Boolean(suite.drift),
                broken: suite.broken ?? '',
                cases: suite.cases.map((c) => ({
                  id: c.id,
                  title: c.title,
                  from: c.from,
                  covers: c.covers,
                  weight: c.weight,
                  status: c.status,
                  seenFail: c.seenFail,
                  last: lastById.get(c.id) ?? null,
                })),
                last: last
                  ? { ts: last.ts, score: last.score, passed: last.passed, total: last.total, failed: last.failed, ms: last.ms }
                  : null,
                history: programRuns.slice(-10).map((run) => ({
                  ts: run.ts,
                  score: run.score,
                  passed: run.passed,
                  total: run.total,
                })),
                debts: health.debts.filter((debt) => debt.program === suite.program),
                regressionDebts: (health.regressionDebts ?? []).filter((debt) => debt.program === suite.program),
              }
            })
            sendJson(response, 200, {
              ok: true,
              root,
              rootSource: source,
              programs: payload,
              totalCases: health.cases,
              issues: health.issues,
              debts: health.debts,
              regressionDebts: health.regressionDebts ?? [],
              unadopted: health.unadopted,
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: suites route',
  )

  // 6. Recall export route — read-only adapter shape for dsh-recall-rebuild (kind: markdown/json)
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: RECALL_EXPORT_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? RECALL_EXPORT_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const entries = buildRecallExportEntries(root)
            sendJson(response, 200, {
              ok: true,
              root,
              rootSource: source,
              exportPath: join(resolveStorageRoot(root), RECALL_EXPORT_RELATIVE),
              total: entries.length,
              entries,
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: recall-export route',
  )

  // 7. Rules status route — exposes rule block version, lint health, and tool schema budget
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: RULES_STATUS_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? RULES_STATUS_PATH, 'http://localhost')
            const targetPath = url.searchParams.get('path') || defaultAgentsMdPath()
            const variant = url.searchParams.get('variant') === 'pointers' ? 'pointers' : 'search'
            const rulesStatus = inspectRulesStatus(targetPath, variant)
            const coreBudget = lintCoreToolSpecs(buildToolSpecs({ mode: 'core' }))
            sendJson(response, 200, {
              ...rulesStatus,
              coreToolsBudget: coreBudget,
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: rules-status route',
  )

  // 8. Patrol status route — read-only zero-human patrol report, machine-verified & alias counts
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: PATROL_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? PATROL_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const report = readPatrolReport(root)
            const mv = readMachineVerified(root)
            const aliases = readAnchorAliases(root)
            sendJson(response, 200, {
              ok: true,
              root,
              rootSource: source,
              machineVerifiedCount: mv.size,
              anchorAliasCount: aliases.size,
              report,
            })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: patrol route',
  )

  // 9. Adversarial reviews route — read-only falsification verdicts
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: REVIEWS_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? REVIEWS_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const reviews = Object.fromEntries(readAdversarialReviews(root).entries())
            let selectionSummary = null
            try {
              const sel = selectAdversarialCandidates(root)
              selectionSummary = {
                policy: sel.policy,
                highRiskUncoveredCandidates: sel.candidates.map((c) => ({ entryId: c.entry.id, riskReasons: c.risk.riskReasons })),
                skippedCoveredCount: sel.skippedCovered.length,
                skippedLowRiskCount: sel.skippedLowRisk.length,
              }
            } catch { /* best-effort */ }
            sendJson(response, 200, { ok: true, root, rootSource: source, reviews, selectionSummary })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: reviews route',
  )

  // 10. Auto-Eval route — read-only outcome accuracy & shadow ROI metrics
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: EVAL_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? EVAL_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const evaluation = computeAutoEval(root, { persist: false })
            sendJson(response, 200, { ok: true, root, rootSource: source, evaluation })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: eval route',
  )

  // 11. Autopsy route — read-only 30s git history risk scan for instant cold-start value
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: AUTOPSY_PATH,
        handler: async (request, response) => {
          try {
            const url = new URL(request.url ?? AUTOPSY_PATH, 'http://localhost')
            const { root, source } = await resolveRoot(ctx, url)
            const rawDays = Number(url.searchParams.get('days'))
            const rawTop = Number(url.searchParams.get('top'))
            const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(365, Math.floor(rawDays)) : 90
            const topN = Number.isFinite(rawTop) && rawTop >= 1 ? Math.min(10, Math.floor(rawTop)) : 5
            const report = runGitAutopsy(root, { days, topN })
            sendJson(response, 200, { ok: report.ok, root, rootSource: source, ...report })
          } catch (cause) {
            sendJson(response, 500, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
          }
        },
      }),
    'memledger: autopsy route',
  )

  return true
}
