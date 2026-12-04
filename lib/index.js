// dsh-memledger — host half.
//
// Registers the 8 MemLedger tools (`ledger_map`, `ledger_check`, `ledger_search`,
// `ledger_add`, `ledger_requirement`, `ledger_verify`, `ledger_suite`,
// `ledger_bootstrap`), conditional workspace rule injection, optional read-only
// GUI routes (`webServer`), and Failure-to-Recall (`tools/post-execute`).

import { registerAgentTools } from './agent-tools.js'
import { ensureAgentsRulesInjected, defaultAgentsMdPath, isMemLedgerWorkspace } from './inject-rules.js'
import { registerRoutes } from './routes.js'
import { registerFailureEcho } from './failure-echo.js'
import { statsRegistry, readActiveRoot } from './stats.js'
import { modelRegistry } from './ml-model.js'

export const name = 'dsh-memledger'

/**
 * Required service: tools.
 * Optional services like webServer are picked up opportunistically
 * to prevent breaking headless builds while powering the Web GUI view.
 */
export const inject = ['tools']

export function apply(ctx) {
  const log = (message) => {
    try {
      ctx.logger?.('memledger')?.warn?.(message)
    } catch {
      // logging must never mask the real work
    }
  }

  // 1. Core: Agent tools (ledger_check, ledger_map, etc.)
  try {
    registerAgentTools(ctx, log)
  } catch (cause) {
    log('agent tools failed to register: ' + (cause instanceof Error ? cause.message : String(cause)))
  }

  // 1b. Stats lifecycle: dispose timers when the plugin context is torn down.
  //     Stats persistence is bound lazily, per workspace — `statsRegistry.get(root)`
  //     binds the first time that workspace is used. Here we just ensure the
  //     registry's flush timers are cleaned up on plugin unload.
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => statsRegistry.dispose(), 'memledger: stats lifecycle')
    } catch {
      // non-critical — timers use unref() as a fallback
    }
  }

  // 1c. ML model lifecycle: save all trained models when the plugin is torn down.
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => modelRegistry.saveAll(), 'memledger: ml lifecycle')
    } catch { }
  }

  // 2. Conditional global rules injection into ~/.dsh/AGENTS.md
  //    Only injects when the active/current workspace actually uses MemLedger,
  //    keeping non-ledger workspaces at 0 bytes overhead.
  try {
    const candidateRoot = (typeof ctx?.config?.workspaceRoot === 'string' && ctx.config.workspaceRoot) ||
      readActiveRoot() ||
      process.cwd()
    const injectRes = ensureAgentsRulesInjected(defaultAgentsMdPath(), {
      workspaceRoot: candidateRoot,
    })
    if (injectRes.ok && isMemLedgerWorkspace(candidateRoot)) {
      statsRegistry.get(candidateRoot).recordInjectedBytes(injectRes.bytes ?? 0)
    } else if (injectRes.reason === 'rule-lint-failed') {
      const count = Array.isArray(injectRes.violations) ? injectRes.violations.length : 1
      if (isMemLedgerWorkspace(candidateRoot)) {
        statsRegistry.get(candidateRoot).recordRuleLintViolation(count)
      }
      log('rule block failed shape lint, preserving existing block: ' + JSON.stringify(injectRes.violations))
    }
  } catch (cause) {
    log('failed to sync agent rules: ' + (cause instanceof Error ? cause.message : String(cause)))
  }

  // 3. Optional: Read-only routes for the GUI client view & recall export
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], () => registerRoutes(ctx, log))
    } else {
      registerRoutes(ctx, log)
    }
  } catch (cause) {
    log('routes failed to mount: ' + (cause instanceof Error ? cause.message : String(cause)))
  }

  // 4. Optional: Failure-to-Recall via tools/post-execute waterfall
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => registerFailureEcho(ctx, log), 'memledger: failure echo')
    } else {
      registerFailureEcho(ctx, log)
    }
  } catch (cause) {
    log('failure-echo failed to mount: ' + (cause instanceof Error ? cause.message : String(cause)))
  }
}

export { LedgerManager, withLedgerLock } from './ledger-manager.js'
export * from './schema.js'
export * from './mem0-adapter.js'
export * from './agent-tools.js'
export * from './scanner-map.js'
export * from './inject-rules.js'
export * from './routes.js'
export * from './suite.js'
export * from './failure-echo.js'
export * from './recall-export.js'
export * from './mcp-server.js'
export * from './hook-handler.js'
export * from './platform-adapters.js'
export * from './cli.js'
export * from './approval.js'
export * from './rule-lint.js'
export { sessionStats, SessionStats, statsRegistry, StatsRegistry } from './stats.js'
