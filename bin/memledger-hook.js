#!/usr/bin/env node
import { handleHookPayload } from '../lib/hook-handler.js'
import { statsRegistry } from '../lib/stats.js'

function parseArgs(argv) {
  let root
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--root=')) root = argv[i].slice('--root='.length)
    else if (argv[i] === '--root' && argv[i + 1]) root = argv[++i]
  }
  return { root }
}

const chunks = []
process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf-8')))
process.stdin.on('end', () => {
  const raw = Buffer.concat(chunks).toString('utf-8').trim()
  if (!raw) process.exit(0)
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    process.exit(0)
  }
  const { root } = parseArgs(process.argv.slice(2))
  const res = handleHookPayload(payload, { root })
  try { statsRegistry.dispose() } catch { /* best-effort */ }
  if (res.pushed && res.output) {
    process.stdout.write(JSON.stringify(res.output) + '\n')
  }
  process.exit(0)
})
process.stdin.on('error', () => process.exit(0))
