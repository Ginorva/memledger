// mcp-server.js — Zero-dependency MCP (Model Context Protocol) stdio server for MemLedger.
//
// Exposes MemLedger's tools (`ledger_map`, `ledger_check`, `ledger_search`,
// `ledger_add`, etc.) to any MCP-compatible client (Claude Code, Codex, Cursor,
// Windsurf, Cline) over JSON-RPC 2.0 stdio.
//
// Wire format compatibility:
//   - Primary: newline-delimited JSON-RPC 2.0 (MCP stdio spec 2024-11-05 .. 2025-06-18)
//   - Fallback: Content-Length LSP-style framing (auto-detected from first incoming message)

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildToolSpecs, READONLY_TOOLS, TOOL_MODES } from './agent-tools.js'
import { statsRegistry } from './stats.js'
import { modelRegistry } from './ml-model.js'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

function readPackageVersion() {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    return typeof parsed?.version === 'string' ? parsed.version : '0.2.0'
  } catch {
    return '0.2.0'
  }
}

export function fileUriToPath(uri) {
  if (typeof uri !== 'string' || uri.length === 0) return null
  try {
    if (uri.startsWith('file://')) {
      return resolve(fileURLToPath(uri))
    }
    return resolve(uri)
  } catch {
    return null
  }
}

function toolAnnotations(name) {
  if (READONLY_TOOLS.has(name)) {
    return {
      title: name,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  }
  return {
    title: name,
    readOnlyHint: false,
    destructiveHint: name === 'ledger_bootstrap',
    idempotentHint: false,
    openWorldHint: false,
  }
}

export function parseMcpArgs(argv = []) {
  const out = {
    root: '',
    mode: 'core',
    platform: 'mcp',
    tools: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--read-only' || token === '--readonly') {
      out.mode = 'readonly'
    } else if (token.startsWith('--root=')) {
      out.root = token.slice('--root='.length)
    } else if (token === '--root' && argv[i + 1]) {
      out.root = argv[++i]
    } else if (token.startsWith('--mode=')) {
      const m = token.slice('--mode='.length)
      if (TOOL_MODES.includes(m)) out.mode = m
    } else if (token === '--mode' && argv[i + 1]) {
      const m = argv[++i]
      if (TOOL_MODES.includes(m)) out.mode = m
    } else if (token.startsWith('--platform=')) {
      out.platform = token.slice('--platform='.length) || 'mcp'
    } else if (token === '--platform' && argv[i + 1]) {
      out.platform = argv[++i] || 'mcp'
    } else if (token.startsWith('--tools=')) {
      out.tools = token.slice('--tools='.length).split(',').map((s) => s.trim()).filter(Boolean)
    } else if (token === '--tools' && argv[i + 1]) {
      out.tools = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    }
  }
  return out
}

/**
 * Create a self-contained MCP JSON-RPC 2.0 server instance.
 * `handleMessage(msg)` can also be invoked directly in unit tests.
 */
export function createMcpServer(options = {}) {
  const mode = TOOL_MODES.includes(options.mode) ? options.mode : 'core'
  const platform = typeof options.platform === 'string' && options.platform ? options.platform : 'mcp'
  const explicitWorkspaceRoot = typeof options.root === 'string' && options.root.length > 0
    ? resolve(options.root)
    : ''
  const includeTools = Array.isArray(options.tools) && options.tools.length > 0 ? options.tools : null
  const log = typeof options.log === 'function'
    ? options.log
    : (msg) => { process.stderr.write(`[memledger-mcp] ${msg}\n`) }

  const specs = buildToolSpecs({
    mode,
    includeTools,
    config: options.config,
  })
  const toolMap = new Map(specs.map((spec) => [spec.name, spec]))
  const pkgVersion = readPackageVersion()

  let workspaceRoot = explicitWorkspaceRoot
  let clientInfo = null
  let clientCapabilities = null
  let initialized = false
  let framing = 'ndjson' // auto-switches to 'lsp' if Content-Length header arrives
  let nextServerReqId = 1
  const pendingClientRequests = new Map()
  let writeFn = options.write ?? ((chunk) => process.stdout.write(chunk))

  function encodeFrame(payload) {
    const json = JSON.stringify(payload)
    if (framing === 'lsp') {
      const len = Buffer.byteLength(json, 'utf-8')
      return `Content-Length: ${len}\r\n\r\n${json}`
    }
    return json + '\n'
  }

  function sendMessage(payload) {
    try {
      writeFn(encodeFrame(payload))
    } catch (err) {
      log(`write failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function requestClient(method, params = {}) {
    const id = `ml-srv-${nextServerReqId++}`
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pendingClientRequests.delete(id)
        rejectReq(new Error(`timeout waiting for client response to ${method}`))
      }, 2000)
      if (timer.unref) timer.unref()
      pendingClientRequests.set(id, {
        resolve: (value) => { clearTimeout(timer); resolveReq(value) },
        reject: (err) => { clearTimeout(timer); rejectReq(err) },
      })
      sendMessage({ jsonrpc: '2.0', id, method, params })
    })
  }

  async function refreshRootsFromClient() {
    if (explicitWorkspaceRoot) return
    if (!clientCapabilities?.roots) return
    try {
      const res = await requestClient('roots/list', {})
      const roots = Array.isArray(res?.roots) ? res.roots : []
      for (const item of roots) {
        const local = fileUriToPath(item?.uri)
        if (local) {
          workspaceRoot = local
          break
        }
      }
    } catch {
      // Best-effort: fallback remains MEMLEDGER_ROOT or process.cwd()
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      }
    }

    // Handle responses to server->client requests (e.g. roots/list)
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = pendingClientRequests.get(msg.id)
      if (pending) {
        pendingClientRequests.delete(msg.id)
        if (msg.error) pending.reject(new Error(msg.error.message || 'client error'))
        else pending.resolve(msg.result)
      }
      return null
    }

    const { id, method, params } = msg
    const isNotification = id === undefined || id === null

    if (typeof method !== 'string') {
      if (isNotification) return null
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } }
    }

    // Notifications
    if (method === 'notifications/initialized' || method === 'initialized') {
      initialized = true
      refreshRootsFromClient().catch(() => {})
      return null
    }
    if (method === 'notifications/cancelled' || method === 'notifications/roots/list_changed') {
      if (method === 'notifications/roots/list_changed') {
        refreshRootsFromClient().catch(() => {})
      }
      return null
    }
    if (isNotification) {
      return null
    }

    // Requests
    if (method === 'initialize') {
      const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION
      clientInfo = params?.clientInfo ?? null
      clientCapabilities = params?.capabilities ?? null
      if (!explicitWorkspaceRoot && Array.isArray(params?.workspaceFolders) && params.workspaceFolders[0]?.uri) {
        const local = fileUriToPath(params.workspaceFolders[0].uri)
        if (local) workspaceRoot = local
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'dsh-memledger',
            version: pkgVersion,
          },
          instructions:
            'MemLedger: spatial repo map + temporal decision ledger. Call ledger_map on new repos and ledger_check before modifying tracked files.',
        },
      }
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: specs.map((spec) => ({
            name: spec.name,
            description: spec.description,
            inputSchema: spec.parameters,
            annotations: toolAnnotations(spec.name),
          })),
        },
      }
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : ''
      const spec = toolMap.get(toolName)
      if (!spec) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown or disabled tool: ${toolName}` },
        }
      }
      const args = params?.arguments === undefined ? {} : params.arguments
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid tool arguments: expected object' },
        }
      }
      try {
        const exec = {
          channel: 'mcp',
          platform,
          workspaceRoot: workspaceRoot || undefined,
          clientInfo,
          isByPerson: false,
        }
        const value = await spec.execute(args, exec)
        const text = typeof value?.message === 'string'
          ? value.message
          : JSON.stringify(value)
        // Persist stats promptly in case client terminates stdio shortly after call.
        try {
          const usedRoot = typeof value?.root === 'string' && value.root ? value.root : workspaceRoot
          if (usedRoot) statsRegistry.get(usedRoot).flush()
        } catch { /* best-effort */ }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }],
            structuredContent: value,
            isError: false,
          },
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `MemLedger tool error (${toolName}): ${errMsg}` }],
            isError: true,
          },
        }
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }
  }

  function attachStdio(input = process.stdin, output = process.stdout) {
    writeFn = (chunk) => output.write(chunk)
    let buffer = Buffer.alloc(0)
    let queue = Promise.resolve()

    const dispatchRaw = (rawJson) => {
      queue = queue.then(async () => {
        let parsed
        try {
          parsed = JSON.parse(rawJson)
        } catch {
          sendMessage({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          })
          return
        }
        const reply = await handleMessage(parsed)
        if (reply !== null && reply !== undefined) {
          sendMessage(reply)
        }
      }).catch((err) => {
        log(`dispatch error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    const drainBuffer = () => {
      while (buffer.length > 0) {
        // Trim leading CR/LF/whitespace
        let start = 0
        while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d || buffer[start] === 0x20 || buffer[start] === 0x09)) {
          start += 1
        }
        if (start > 0) buffer = buffer.subarray(start)
        if (buffer.length === 0) break

        // Detect Content-Length header vs newline-delimited JSON
        const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii')
        if (/^Content-Length:/i.test(headPreview)) {
          framing = 'lsp'
          let sepIdx = buffer.indexOf('\r\n\r\n')
          let sepLen = 4
          if (sepIdx === -1) {
            sepIdx = buffer.indexOf('\n\n')
            sepLen = 2
          }
          if (sepIdx === -1) break
          const headerText = buffer.subarray(0, sepIdx).toString('ascii')
          const match = /Content-Length:\s*(\d+)/i.exec(headerText)
          if (!match) {
            buffer = buffer.subarray(sepIdx + sepLen)
            continue
          }
          const contentLen = Number(match[1])
          const bodyStart = sepIdx + sepLen
          if (buffer.length < bodyStart + contentLen) break
          const body = buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf-8')
          buffer = buffer.subarray(bodyStart + contentLen)
          dispatchRaw(body)
        } else {
          const nlIdx = buffer.indexOf(0x0a)
          if (nlIdx === -1) break
          const line = buffer.subarray(0, nlIdx).toString('utf-8').replace(/\r$/, '').trim()
          buffer = buffer.subarray(nlIdx + 1)
          if (line.length > 0) {
            dispatchRaw(line)
          }
        }
      }
    }

    input.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8')
      buffer = Buffer.concat([buffer, buf])
      drainBuffer()
    })

    const shutdown = () => {
      queue.finally(() => {
        try { statsRegistry.dispose() } catch { /* best-effort */ }
        try { modelRegistry.saveAll() } catch { /* best-effort */ }
      })
    }

    input.on('end', shutdown)
    input.on('close', shutdown)

    return {
      shutdown: () => queue,
    }
  }

  return {
    mode,
    platform,
    specs,
    getWorkspaceRoot: () => workspaceRoot,
    isInitialized: () => initialized,
    handleMessage,
    attachStdio,
    get uri() {
      return workspaceRoot ? pathToFileURL(workspaceRoot).href : ''
    },
  }
}
