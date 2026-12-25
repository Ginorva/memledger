// context-safe.js — Safe accessors for Cordis plugin contexts.
//
// Real Cordis contexts wrap property reads in a Proxy that throws
// `cannot get property "<name>" without inject` when a plugin reads an
// undeclared service or optional property (such as `ctx.config`,
// `ctx.features`, or `ctx.dshVersion`). Plain mock contexts used in unit
// tests return `undefined` instead. Every optional context read must go
// through these helpers so MemLedger behaves identically under both.

export function readOptionalContextProp(ctx, prop, fallback = undefined) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return fallback
  try {
    const val = ctx[prop]
    return val === undefined ? fallback : val
  } catch {
    return fallback
  }
}

export function readOptionalContextConfig(ctx) {
  const config = readOptionalContextProp(ctx, 'config', null)
  return config && typeof config === 'object' ? config : {}
}
