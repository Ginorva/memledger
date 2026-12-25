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
import { supportsHostGuidance } from './guidance.js'
import { CFG, initConfig } from './scoring.js'
import { readOptionalContextConfig } from './context-safe.js'

export const name = 'dsh-memledger'

/**
 * Required service: tools.
 * Optional services like webServer are picked up opportunistically
 * to prevent breaking headless builds while powering the Web GUI view.
 */
export const inject = ['tools']

export function apply(ctx) {
  const degradedReasons = []
  const log = (message) => {
    try {
      ctx.logger?.('memledger')?.warn?.(message)
    } catch {
      // logging must never mask the real work
    }
  }

  // 1. Core: Agent tools (ledger_check, ledger_map, etc.)
  try {
    const reg = registerAgentTools(ctx, log)
    if (reg && reg.total > 0 && reg.registered < reg.total) {
      const failures = Array.isArray(reg.failures) ? reg.failures : []
      log(`partial tool registration (${reg.registered}/${reg.total}): ${JSON.stringify(failures)}`)
      degradedReasons.push({ stage: 'tools', message: `partial registration (${reg.registered}/${reg.total})` })
      for (const f of failures) {
        statsRegistry._default.recordToolRegistrationFailure(f.name, f.reason)
      }
    }
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause)
    degradedReasons.push({ stage: 'tools', message: msg })
    log('agent tools failed to register: ' + msg)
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
    initConfig(ctx)
    const ctxConfig = readOptionalContextConfig(ctx)
    const candidateRoot = (typeof ctxConfig.workspaceRoot === 'string' && ctxConfig.workspaceRoot) ||
      readActiveRoot() ||
      process.cwd()
    const hostGuidance = supportsHostGuidance(ctx)
    const deliveryMode = ctxConfig.deliveryMode === 'shadow' ? 'shadow' : CFG.deliveryMode
    const preferredVariant = ctxConfig.ruleVariant === 'descriptive' || CFG.ruleVariant === 'descriptive'
      ? 'descriptive'
      : (hostGuidance ? 'pointers' : 'search')
    const injectRes = ensureAgentsRulesInjected(defaultAgentsMdPath(), {
      workspaceRoot: candidateRoot,
      deliveryMode,
      variant: preferredVariant,
    })
    if (injectRes.ok && isMemLedgerWorkspace(candidateRoot)) {
      const st = statsRegistry.get(candidateRoot)
      st.recordInjectedBytes(injectRes.bytes ?? 0)
      st.recordInjectionCost(injectRes.bytes ?? 0, injectRes.bytes > 0 ? 1 : 0)
      st.recordRuleRecovery(injectRes.failover ? 'fallback' : 'host')
    } else if (injectRes.reason === 'rule-lint-failed') {
      const count = Array.isArray(injectRes.violations) ? injectRes.violations.length : 1
      if (isMemLedgerWorkspace(candidateRoot)) {
        statsRegistry.get(candidateRoot).recordRuleLintViolation(count)
      }
      log('rule block failed shape lint, preserving existing block: ' + JSON.stringify(injectRes.violations))
    }
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause)
    degradedReasons.push({ stage: 'rules', message: msg })
    log('failed to sync agent rules: ' + msg)
  }

  // 3. Optional: Read-only routes for the GUI client view & recall export
  try {
    const routeOpts = { getDegradedReasons: () => [...degradedReasons] }
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (webCtx) => {
        try {
          // Cordis passes the injected child context here. Register route
          // effects on it so they unload with webServer (and don't leak when
          // the dependency is replaced). Mock hosts may omit the argument.
          registerRoutes(webCtx || ctx, log, routeOpts)
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause)
          degradedReasons.push({ stage: 'routes', message: msg })
          log('routes failed to mount: ' + msg)
        }
      })
    } else {
      registerRoutes(ctx, log, routeOpts)
    }
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause)
    degradedReasons.push({ stage: 'routes', message: msg })
    log('routes failed to mount: ' + msg)
  }

  // 4. Optional: Failure-to-Recall via tools/post-execute waterfall
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => registerFailureEcho(ctx, log), 'memledger: failure echo')
    } else {
      registerFailureEcho(ctx, log)
    }
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause)
    degradedReasons.push({ stage: 'failureEcho', message: msg })
    log('failure-echo failed to mount: ' + msg)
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
export * from './tool-contract.js'
export * from './json-util.js'
export * from './template-guard.js'
export * from './redact.js'
export * from './secret-scan.js'
export * from './validity.js'
export * from './gap-card.js'
export * from './rule-coverage.js'
export * from './guidance.js'
export * from './ledger-chain.js'
export * from './citation.js'
export * from './machine-verify.js'
export * from './patrol.js'
export * from './review.js'
export * from './eval-loop.js'
export * from './vault.js'
export * from './crypto-vault.js'
export { sessionStats, SessionStats, statsRegistry, StatsRegistry } from './stats.js'
