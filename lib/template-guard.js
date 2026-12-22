// template-guard.js — Output-side template variable guard (`{{...}}`).
//
// Host prompt assembly interpolates complete `{{...}}` groups and throws on
// malformed/unregistered template variables, while isolated `{{` without a
// closing `}}` is treated as plain prose.
//
// CRITICAL: Escaping is output-only (recall export, failure-echo note, tool
// echo). Never mutate stored ledger entries or `canonicalEntryPayload`, so
// `approvedSha256` and `scoreFailureMatch` remain untouched.

import { cutHead } from './text-util.js'

export const TEMPLATE_GROUP = /\{\{[^{}]*\}\}/g

function findMatchedOpenPositions(text) {
  const str = String(text ?? '')
  const stack = []
  const matched = new Set()
  for (let i = 0; i < str.length - 1; i += 1) {
    if (str[i] === '{' && str[i + 1] === '{') {
      stack.push(i)
      i += 1
    } else if (str[i] === '}' && str[i + 1] === '}') {
      if (stack.length > 0) {
        matched.add(stack.pop())
      }
      i += 1
    }
  }
  return matched
}

/**
 * Return true only if `text` contains at least one complete `{{...}}` group.
 */
export function hasTemplateGroup(text) {
  if (typeof text !== 'string' || !text.includes('{{') || !text.includes('}}')) return false
  return findMatchedOpenPositions(text).size > 0
}

/**
 * Escape complete `{{...}}` template groups by replacing opening `{{` with `\{\{`,
 * leaving all other characters (including isolated `{{`) verbatim.
 */
export function escapeTemplateGroups(text) {
  if (typeof text !== 'string') return String(text ?? '')
  if (!text.includes('{{') || !text.includes('}}')) return text
  const matched = findMatchedOpenPositions(text)
  if (matched.size === 0) return text

  const positions = [...matched].sort((a, b) => a - b)
  let out = ''
  let cursor = 0
  for (const pos of positions) {
    if (pos > cursor) out += text.slice(cursor, pos)
    out += '\\{\\{'
    cursor = pos + 2
  }
  if (cursor < text.length) out += text.slice(cursor)
  return out
}

function snippetOf(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return cutHead(s, 77, '...', 80)
}

/**
 * Scan export records for complete `{{...}}` template groups (G0 audit).
 * Returns `{ entryId, field, snippet }[]`.
 */
export function scanTemplateGroups(records = []) {
  const findings = []
  for (const r of records) {
    if (!r || typeof r !== 'object') continue
    const entryId = String(r.id || '')
    const candidates = [
      ['title', r.title],
      ['text', r.text],
      ['why', r.meta?.why],
      ['tradeoff', r.meta?.tradeoff],
      ['verify', r.meta?.verify],
    ]
    if (Array.isArray(r.meta?.signals)) {
      r.meta.signals.forEach((sig, idx) => {
        candidates.push([`signals[${idx}]`, sig])
      })
    }
    for (const [field, val] of candidates) {
      if (typeof val === 'string' && hasTemplateGroup(val)) {
        findings.push({ entryId, field, snippet: snippetOf(val) })
      }
    }
  }
  return findings
}
