// Anchor parsing, shared by the tools and by LedgerManager.verify.
//
// Real ledgers do not store one clean `path::symbol` per entry. A single anchor
// routinely holds several paths separated by `；` or `;`, wraps each in
// backticks, prefixes them with CJK prose (`引擎 ...`, `包装仓 ...`), and
// sometimes carries prose instead of a path at all (`（无代码改动）...`).
//
// The three-state status is the important part. A two-repo project records
// anchors like `engine/core/` in the wrapper repository, while `engine/`
// lives in the engine repository. Calling those "missing" would report a
// reverted fix on every single run, and a check that cries wolf is worse than
// no check at all. So `dead` is reserved for the case where the anchor's top
// directory does exist under this root and the file still does not.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { caseFoldPath, isCaseInsensitiveFs, pathKey } from './path-case.js'
import { isSafeGitRevision } from './scanner-git.js'

export { pathKey }

/** Compare paths the way Windows and POSIX both write them. */
export function normalizePath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .trim()
}

/**
 * Normalize a target path or glob (e.g. `lib/**\/*.js`, `docs/**`, `lib/*.js`, `lib/`)
 * into a directory prefix ending with `/` when wildcards or trailing slash are present;
 * plain file paths are returned normalized without trailing slash.
 */
export function scopeOf(target) {
  const raw = String(target ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
  if (!raw) return ''
  if (raw.includes('*') || raw.includes('?')) {
    const firstWild = raw.search(/[*?]/)
    const beforeWild = raw.slice(0, firstWild)
    const lastSlash = beforeWild.lastIndexOf('/')
    if (lastSlash === -1) return '/'
    return beforeWild.slice(0, lastSlash + 1)
  }
  if (raw.endsWith('/')) {
    const norm = normalizePath(raw)
    return norm ? `${norm}/` : '/'
  }
  return normalizePath(raw)
}

/**
 * Match an anchored file path against a target path, directory prefix, or glob scope.
 */
export function pathInScope(anchorPath, target, opts = {}) {
  const normAnchor = normalizePath(anchorPath)
  const scoped = scopeOf(target)
  if (!normAnchor || !scoped) return false
  if (scoped === '/') return true
  if (scoped.endsWith('/')) {
    const a = caseFoldPath(normAnchor, opts)
    const s = caseFoldPath(scoped, opts)
    const prefix = s.slice(0, -1)
    return a === prefix || a.startsWith(s) || a.includes('/' + s)
  }
  return samePath(normAnchor, scoped, opts)
}

/** Every file or directory path an anchor mentions, normalized and deduped. */
export function anchorPathsOf(anchor) {
  const raw = String(anchor ?? '')
  if (raw.length === 0) return []
  if (raw.includes('无代码改动')) return []

  const tokens = raw
    .replace(/\\/g, '/')
    .replace(/`/g, ' ')
    .split(/[；;，,、\n\r\t ]+/)

  const paths = []
  for (const token of tokens) {
    const rawBeforeSym = token
      .split('::')[0]
      .replace(/[（）()。.:：]+$/g, '')
      .replace(/^[（(]+/, '')
    const withoutSymbol = rawBeforeSym.replace(/(\.[A-Za-z0-9]{1,8}):L?\d+(?:[-–]L?\d+)?$/i, '$1')
    if (withoutSymbol.length === 0) continue
    const looksLikePath = /^[A-Za-z0-9_@.\-~]+(\/[A-Za-z0-9_@.\-~*]+)+\/?$/.test(withoutSymbol)
    const looksLikeFile = /^[A-Za-z0-9_@.\-~]+\.(py|ts|tsx|js|jsx|mjs|cjs|md|json|ya?ml|sh|ps1|bat|sql|go|rs|java|kt|c|h|cc|cpp|hpp|toml|ini|cfg|txt|env)$/i.test(withoutSymbol)
    if (!looksLikePath && !looksLikeFile) continue
    const normalized = normalizePath(withoutSymbol)
    if (normalized.length > 0 && !paths.includes(normalized)) paths.push(normalized)
  }
  return paths
}

/**
 * Whether an anchored path refers to the same file or subtree the caller named.
 *
 * Anchors mix absolute paths, repo-relative paths and directory-level anchors,
 * so a bare filename must match a nested file and a directory anchor must match
 * anything inside it — in both directions.
 */
export function samePath(anchorPath, target, opts = {}) {
  if (anchorPath.length === 0 || target.length === 0) return false
  if (anchorPath === target) return true
  if (anchorPath.endsWith('/' + target)) return true
  if (target.endsWith('/' + anchorPath)) return true
  if (anchorPath.startsWith(target + '/')) return true
  if (target.startsWith(anchorPath + '/')) return true
  if (isCaseInsensitiveFs(opts?.caseInsensitive)) {
    const a = pathKey(anchorPath, opts)
    const b = pathKey(target, opts)
    if (a.length === 0 || b.length === 0) return false
    if (a === b) return true
    if (a.endsWith('/' + b)) return true
    if (b.endsWith('/' + a)) return true
    if (a.startsWith(b + '/')) return true
    if (b.startsWith(a + '/')) return true
  }
  return false
}

/**
 * The symbol half of an anchor written as `path/to/file.py::symbol`.
 *
 * Entries that anchor a whole file with no symbol return an empty string, and
 * two such entries on the same path do count as a repeat: without a symbol there
 * is nothing else to tell two repairs of the same code apart.
 */
export function symbolOf(anchor) {
  const raw = String(anchor ?? '')
  const at = raw.indexOf('::')
  if (at === -1) return ''
  return raw
    .slice(at + 2)
    .replace(/`/g, ' ')
    .split(/[；;，,、\n\r\t ]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(' ')
    .trim()
}

/**
 * The paths that are genuinely gone from this repository.
 *
 * An entry can name several paths, some here and some in a sibling repository.
 * Reporting the first one would blame a file that was never in this repo, so the
 * dead set is what the message must name.
 */
export function deadPathsOf(root, paths) {
  return paths.filter((path) => {
    const top = path.split('/')[0]
    if (top.length === 0 || path.includes('..')) return false
    return existsSync(join(root, top)) && !existsSync(join(root, path))
  })
}

/**
 * Classify an anchor against a repository root.
 *
 *   alive   — at least one named path exists here
 *   dead    — a named path's top directory exists here yet the path does not:
 *             the file was deleted or renamed, so the fix it recorded may be gone
 *   unknown — no named path and no top directory exists here: the anchor points
 *             into a different repository, so this root cannot judge it
 *   none    — the anchor names no usable path (prose-only anchors)
 */
export function anchorStatus(root, paths) {
  if (paths.length === 0) return 'none'
  if (paths.some((path) => existsSync(join(root, path)))) return 'alive'
  if (deadPathsOf(root, paths).length > 0) return 'dead'
  return 'unknown'
}

/**
 * Check whether a named symbol actually exists in a source file.
 *
 * Uses lightweight regex-based extraction (same patterns as scanner-map.js)
 * rather than a full AST parse — fast enough for per-entry checks while still
 * catching the most common case: "file exists but the function was deleted."
 *
 * Returns:
 *   'found'      — file exists and contains the named symbol definition
 *   'missing'    — file exists but the symbol was not found (likely renamed/deleted)
 *   'unchecked'  — file type not supported or symbol name is empty
 *   'no-file'    — the file itself does not exist
 */
export function symbolStatus(root, filePath, symbolName) {
  if (!symbolName || symbolName.trim().length === 0) return 'unchecked'
  const abs = join(root, filePath)
  if (!existsSync(abs)) return 'no-file'

  let content
  try {
    content = readFileSync(abs, 'utf-8')
  } catch {
    return 'unchecked'
  }

  // Limit file size to avoid blocking on huge files
  if (content.length > 500_000) return 'unchecked'

  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  const name = symbolName.trim().split(/\s+/)[0] // take first word if multi-word

  // Build a set of patterns that would indicate the symbol is defined in this file
  const patterns = []

  // JavaScript / TypeScript
  if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'tsx'].includes(ext)) {
    patterns.push(
      new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|var|type|interface|enum)\\s+${escapeRegex(name)}\\b`),
      new RegExp(`\\b${escapeRegex(name)}\\s*[=:]\\s*(?:function|class|\\()`),
      new RegExp(`export\\s+default\\s+(?:async\\s+)?(?:function|class)\\s+${escapeRegex(name)}\\b`),
    )
  }
  // Python
  else if (ext === 'py') {
    patterns.push(
      new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${escapeRegex(name)}\\b`, 'm'),
      new RegExp(`^${escapeRegex(name)}\\s*=`, 'm'),
    )
  }
  // Go
  else if (ext === 'go') {
    patterns.push(
      new RegExp(`\\bfunc\\s+(?:\\([^)]+\\)\\s+)?${escapeRegex(name)}\\s*\\(`),
      new RegExp(`\\btype\\s+${escapeRegex(name)}\\s+`),
    )
  }
  // Rust
  else if (ext === 'rs') {
    patterns.push(
      new RegExp(`\\b(?:pub\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait)\\s+${escapeRegex(name)}\\b`),
    )
  }
  // Java / Kotlin
  else if (['java', 'kt'].includes(ext)) {
    patterns.push(
      new RegExp(`\\b(?:public|protected|private)?\\s*(?:static\\s+)?(?:final\\s+)?(?:class|interface|enum|record|fun)\\s+${escapeRegex(name)}\\b`),
    )
  }
  // C / C++
  else if (['c', 'h', 'cc', 'cpp', 'hpp'].includes(ext)) {
    patterns.push(
      new RegExp(`\\b${escapeRegex(name)}\\s*\\(`),
      new RegExp(`\\b(?:class|struct|enum)\\s+${escapeRegex(name)}\\b`),
    )
  }
  else {
    return 'unchecked'
  }

  for (const pattern of patterns) {
    if (pattern.test(content)) return 'found'
  }
  return 'missing'
}

/** Escape special regex characters in a symbol name. */
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Detect banned line-number suffixes like `lib/foo.js:120` or `a.py:42`.
 * Ignores Windows drive letters (`C:\...`), URLs (`https://...`), and `::symbol`.
 */
export function hasLineNumberAnchor(anchor) {
  const raw = String(anchor ?? '').replace(/\\/g, '/')
  if (!raw || raw.includes('无代码改动')) return false
  // Split tokens similarly to anchorPathsOf, strip `::symbol` first
  const tokens = raw.replace(/`/g, ' ').split(/[；;，,、\n\r\t ]+/)
  for (const token of tokens) {
    if (!token) continue
    if (/^[a-zA-Z]+:\/\//.test(token)) continue
    const beforeSym = token.split('::')[0]
    // Match `path/file.ext:123` (or `:123-140`, `:L123`) after a file extension or path segment
    if (/[A-Za-z0-9_@.\-~]+\.[A-Za-z0-9]{1,8}:L?\d+(?:[-–]L?\d+)?(?:[）)。.,;；]|$)/i.test(beforeSym)) {
      return true
    }
  }
  return false
}

/**
 * Lightweight symbol definition extractor for nearest-symbol matching.
 * Supports JS/TS, Python, Go, Rust, Java/Kotlin, C/C++.
 */
export function extractSymbolsInFile(root, filePath) {
  const abs = join(root, filePath)
  if (!existsSync(abs)) return []
  let content
  try {
    content = readFileSync(abs, 'utf-8')
  } catch {
    return []
  }
  if (content.length > 500_000) return []
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  const names = new Set()

  const collect = (regex) => {
    for (const m of content.matchAll(regex)) {
      if (m[1]) names.add(m[1])
    }
  }

  if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'tsx'].includes(ext)) {
    collect(/\b(?:export\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)
    collect(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*[=:]\s*(?:async\s+)?(?:function|class|\()/g)
  } else if (ext === 'py') {
    collect(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)
    collect(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)
  } else if (ext === 'go') {
    collect(/\bfunc\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)
    collect(/\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s+/g)
  } else if (ext === 'rs') {
    collect(/\b(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)
  } else if (['java', 'kt'].includes(ext)) {
    collect(/\b(?:public|protected|private)?\s*(?:static\s+)?(?:final\s+)?(?:class|interface|enum|record|fun)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)
  } else if (['c', 'h', 'cc', 'cpp', 'hpp'].includes(ext)) {
    collect(/\b(?:class|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)
    collect(/^\s*[A-Za-z_][A-Za-z0-9_*\s]+\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)
  }

  return [...names]
}

/**
 * Parse an anchor specification including optional line number and class scope:
 *   - `path/to/file.js::symbol`
 *   - `path/to/file.js:120::symbol`
 *   - `path/to/file.js::Class.method`
 */
export function parseAnchorSpec(anchor) {
  const raw = String(anchor ?? '').replace(/\\/g, '/').trim()
  const at = raw.indexOf('::')
  const pathPart = at === -1 ? raw : raw.slice(0, at)
  const symPart = at === -1 ? '' : raw.slice(at + 2).trim()
  let line = null
  const lineMatch = /:L?(\d+)(?:[-–]L?\d+)?$/i.exec(pathPart)
  if (lineMatch) line = Number(lineMatch[1])
  const paths = anchorPathsOf(anchor)
  const cleanSym = symPart.replace(/`/g, '').split(/[；;，,、\n\r\t ]+/)[0] || ''
  let symbol = cleanSym
  let expectScope = []
  if (cleanSym.includes('.')) {
    const segs = cleanSym.split('.').filter(Boolean)
    if (segs.length >= 2) {
      symbol = segs[segs.length - 1]
      expectScope = segs.slice(0, -1)
    }
  } else if (cleanSym.includes('::')) {
    const segs = cleanSym.split('::').filter(Boolean)
    if (segs.length >= 2) {
      symbol = segs[segs.length - 1]
      expectScope = segs.slice(0, -1)
    }
  }
  return { path: paths[0] || '', paths, line, symbol, expectScope }
}

function braceDelta(lineText) {
  let delta = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  for (let i = 0; i < lineText.length; i += 1) {
    const ch = lineText[i]
    const prev = i > 0 ? lineText[i - 1] : ''
    if (!inSingle && !inDouble && !inBacktick && ch === '/' && lineText[i + 1] === '/') break
    if (ch === "'" && !inDouble && !inBacktick && prev !== '\\') inSingle = !inSingle
    else if (ch === '"' && !inSingle && !inBacktick && prev !== '\\') inDouble = !inDouble
    else if (ch === '`' && !inSingle && !inDouble && prev !== '\\') inBacktick = !inBacktick
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '{') delta += 1
      else if (ch === '}') delta -= 1
    }
  }
  return delta
}

/**
 * Extract symbols with line ranges and enclosing scope chain from source content.
 * Supports JS/TS, Python, Go, Rust, Java/Kotlin, and C/C++.
 */
export function extractScopedSymbolsFromContent(filePath, content) {
  if (typeof content !== 'string' || content.length === 0 || content.length > 500_000) return []
  const ext = String(filePath ?? '').split('.').pop()?.toLowerCase() ?? ''
  const lines = content.split(/\r?\n/)
  const results = []

  if (ext === 'py') {
    const stack = []
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      const trimmed = raw.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const indent = raw.search(/\S/)
      while (stack.length > 0 && indent <= stack[stack.length - 1].indent) {
        const popped = stack.pop()
        popped.entry.endLine = i
      }
      const m = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed)
      if (m) {
        const kind = m[1] === 'class' ? 'class' : (stack.some((s) => s.kind === 'class') ? 'method' : 'function')
        const name = m[2]
        const scope = [...stack.map((s) => s.name), name]
        const entry = { name, line: i + 1, endLine: lines.length, scope, kind }
        results.push(entry)
        stack.push({ name, indent, kind, entry })
      }
    }
    while (stack.length > 0) {
      const popped = stack.pop()
      popped.entry.endLine = lines.length
    }
    return results
  }

  const isBraceLang = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'tsx', 'java', 'kt', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp'].includes(ext)
  if (!isBraceLang) return []

  let depth = 0
  const scopeStack = []
  const isJsTs = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'tsx'].includes(ext)
  const isCpp = ['c', 'h', 'cc', 'cpp', 'hpp'].includes(ext)
  const isJava = ['java', 'kt'].includes(ext)
  const isGo = ext === 'go'
  const isRust = ext === 'rs'

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1
    const raw = lines[i]
    const trimmed = raw.trim()
    const delta = braceDelta(raw)
    const prevDepth = depth
    const nextDepth = Math.max(0, depth + delta)

    if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('/*') && !trimmed.startsWith('*')) {
      let matched = null
      if (isJsTs) {
        let m
        if ((m = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed))) {
          matched = { name: m[2], kind: 'class' }
        } else if ((m = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(trimmed))) {
          matched = { name: m[1], kind: 'function' }
        } else if ((m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:function|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/.exec(trimmed))) {
          matched = { name: m[1], kind: 'function' }
        } else if (scopeStack.some((s) => s.kind === 'class') && (m = /^(?:public|private|protected|static|async|get|set|\s)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{?/.exec(trimmed))) {
          if (!['if', 'for', 'while', 'switch', 'catch', 'constructor'].includes(m[1])) {
            matched = { name: m[1], kind: 'method' }
          } else if (m[1] === 'constructor') {
            matched = { name: 'constructor', kind: 'method' }
          }
        }
      } else if (isCpp) {
        let m
        if ((m = /^(?:template\s*<[^>]*>\s*)?(class|struct|enum(?:\s+class)?|namespace)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
          matched = { name: m[2], kind: 'class' }
        } else if ((m = /^[\w:*&\s<>~]+?\b([A-Za-z_]\w*)::([A-Za-z_~]\w*)\s*\([^)]*\)/.exec(trimmed))) {
          matched = { name: m[2], kind: 'prototype', explicitParent: m[1] }
        } else if ((m = /^(?:virtual\s+|static\s+|inline\s+|explicit\s+|constexpr\s+|const\s+)*[\w:*&\s<>]+\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:const\s*)?(?:override\s*)?(?:;\s*$|\{)/.exec(trimmed))) {
          if (!['if', 'for', 'while', 'switch', 'return'].includes(m[1])) {
            const inClass = scopeStack.some((s) => s.kind === 'class')
            matched = { name: m[1], kind: inClass ? (trimmed.endsWith(';') ? 'prototype' : 'method') : 'function' }
          }
        }
      } else if (isJava) {
        let m
        if ((m = /^(?:public|protected|private)?\s*(?:abstract\s+|final\s+)?(class|interface|enum|record)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
          matched = { name: m[2], kind: 'class' }
        } else if ((m = /^(?:public|protected|private)?\s*(?:static\s+|final\s+|synchronized\s+|abstract\s+)*(?:fun\s+|[A-Za-z0-9_<>\[\]]+\s+)([A-Za-z_]\w*)\s*\(/.exec(trimmed))) {
          matched = { name: m[1], kind: scopeStack.some((s) => s.kind === 'class') ? 'method' : 'function' }
        }
      } else if (isGo) {
        let m
        if ((m = /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/.exec(trimmed))) {
          matched = { name: m[1], kind: 'class' }
        } else if ((m = /^func\s+(?:\([^)]*\*?([A-Za-z_]\w*)\)\s+)?([A-Za-z_]\w*)\s*\(/.exec(trimmed))) {
          matched = m[1]
            ? { name: m[2], kind: 'method', explicitParent: m[1] }
            : { name: m[2], kind: 'function' }
        }
      } else if (isRust) {
        let m
        if ((m = /^(?:pub\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(trimmed))) {
          matched = { name: m[2], kind: 'class' }
        } else if ((m = /^impl(?:<[^>]*>)?\s+(?:[A-Za-z_]\w*\s+for\s+)?([A-Za-z_]\w*)/.exec(trimmed))) {
          matched = { name: m[1], kind: 'class' }
        } else if ((m = /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*[<(]/.exec(trimmed))) {
          matched = { name: m[1], kind: scopeStack.some((s) => s.kind === 'class') ? 'method' : 'function' }
        }
      }

      if (matched) {
        const parentNames = matched.explicitParent
          ? [matched.explicitParent]
          : scopeStack.map((s) => s.name)
        const scope = [...parentNames, matched.name]
        const opensBlock = delta > 0 || (trimmed.includes('{') && nextDepth >= prevDepth)
        const entry = {
          name: matched.name,
          line: lineNum,
          endLine: opensBlock ? lines.length : lineNum,
          scope,
          kind: matched.kind,
        }
        results.push(entry)
        if (opensBlock) {
          scopeStack.push({ name: matched.name, kind: matched.kind, openDepth: prevDepth, entry })
        }
      }
    }

    depth = nextDepth
    while (scopeStack.length > 0 && depth <= scopeStack[scopeStack.length - 1].openDepth) {
      const popped = scopeStack.pop()
      popped.entry.endLine = lineNum
    }
  }

  return results
}

/**
 * Return scoped symbol definitions `{ name, line, endLine, scope, kind }` for `filePath`.
 */
export function symbolsWithScope(root, filePath) {
  const abs = join(root, filePath)
  if (!existsSync(abs)) return []
  try {
    const content = readFileSync(abs, 'utf-8')
    return extractScopedSymbolsFromContent(filePath, content)
  } catch {
    return []
  }
}

/**
 * Return the innermost scope chain containing `line` (1-based) in `filePath`.
 */
export function scopeOfSymbolAt(root, filePath, line) {
  const targetLine = Number(line)
  if (!Number.isFinite(targetLine) || targetLine <= 0) return []
  const syms = symbolsWithScope(root, filePath)
  const covering = syms.filter((s) => s.line <= targetLine && targetLine <= s.endLine)
  if (covering.length === 0) return []
  covering.sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line) || b.scope.length - a.scope.length)
  return [...covering[0].scope]
}

/**
 * Read symbols as they existed at `commit` via `git show <commit>:<filePath>`.
 * Returns `[]` gracefully if git/commit/file is unavailable.
 */
export function symbolsAtCommit(root, filePath, commit) {
  const rev = String(commit ?? '').trim()
  if (!rev || rev === '无' || rev === 'HEAD') return []
  if (!isSafeGitRevision(rev)) return []
  const cleanPath = normalizePath(filePath)
  if (!cleanPath) return []
  try {
    const content = execFileSync('git', ['show', `${rev}:${cleanPath}`], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
    return extractScopedSymbolsFromContent(cleanPath, content)
  } catch {
    return []
  }
}

function scopeMatchesExpectation(actualScope, expectScope) {
  if (!Array.isArray(expectScope) || expectScope.length === 0) return true
  let cursor = 0
  for (const part of actualScope) {
    if (part === expectScope[cursor]) cursor += 1
    if (cursor === expectScope.length) return true
  }
  return false
}

/**
 * Scope-aware symbol existence check (Loom #2364 / #2362).
 * Returns `{ status, scopeMatch: 'exact'|'same-name-other-scope'|'missing'|'unchecked', matchedScopes }`.
 */
export function symbolStatusWithScope(root, filePath, symbolName, expectScope = []) {
  if (!symbolName || symbolName.trim().length === 0) {
    return { status: 'unchecked', scopeMatch: 'unchecked', matchedScopes: [] }
  }
  const abs = join(root, filePath)
  if (!existsSync(abs)) {
    return { status: 'no-file', scopeMatch: 'missing', matchedScopes: [] }
  }

  let targetName = symbolName.trim().split(/\s+/)[0]
  let expected = Array.isArray(expectScope) ? expectScope.filter(Boolean) : []
  if (targetName.includes('.')) {
    const segs = targetName.split('.').filter(Boolean)
    if (segs.length >= 2) {
      expected = expected.length > 0 ? expected : segs.slice(0, -1)
      targetName = segs[segs.length - 1]
    }
  }

  const scoped = symbolsWithScope(root, filePath)
  const byName = scoped.filter((s) => s.name === targetName)
  if (expected.length > 0) {
    if (byName.length === 0) {
      const fallback = symbolStatus(root, filePath, targetName)
      if (fallback === 'unchecked') return { status: 'unchecked', scopeMatch: 'unchecked', matchedScopes: [] }
      return { status: 'missing', scopeMatch: 'missing', matchedScopes: [] }
    }
    const exact = byName.filter((s) => scopeMatchesExpectation(s.scope, expected))
    if (exact.length > 0) {
      return { status: 'found', scopeMatch: 'exact', matchedScopes: exact.map((s) => s.scope) }
    }
    return {
      status: 'missing',
      scopeMatch: 'same-name-other-scope',
      matchedScopes: byName.map((s) => s.scope),
    }
  }

  if (byName.length > 0) {
    return { status: 'found', scopeMatch: 'exact', matchedScopes: byName.map((s) => s.scope) }
  }
  const legacy = symbolStatus(root, filePath, targetName)
  return {
    status: legacy,
    scopeMatch: legacy === 'found' ? 'exact' : legacy === 'unchecked' ? 'unchecked' : 'missing',
    matchedScopes: [],
  }
}

function editDistance(a, b) {
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > 3) return 99
  const dp = Array.from({ length: m + 1 }, (_, i) => i)
  for (let j = 1; j <= n; j += 1) {
    let prev = dp[0]
    dp[0] = j
    for (let i = 1; i <= m; i += 1) {
      const tmp = dp[i]
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1])
      prev = tmp
    }
  }
  return dp[m]
}

/**
 * Find the closest symbol in `filePath` when the anchored symbol is missing.
 * Returns candidate symbol name if prefix-matched (len>=4) or edit distance <= 2.
 */
function nearestSymbolInFile(root, filePath, name) {
  const target = String(name ?? '').trim().split(/\s+/)[0]
  if (!target) return null
  const norm = (s) => s.toLowerCase().replace(/_/g, '')
  const targetNorm = norm(target)
  const candidates = extractSymbolsInFile(root, filePath)
  let best = null
  let bestDist = Infinity
  for (const cand of candidates) {
    if (cand === target) continue
    const candNorm = norm(cand)
    const dist = editDistance(targetNorm, candNorm)
    const prefixMatch = targetNorm.length >= 4 && candNorm.length >= 4 &&
      (candNorm.startsWith(targetNorm) || targetNorm.startsWith(candNorm))
    if (dist <= 2 || prefixMatch) {
      const scoreDist = dist <= 2 ? dist : 2.5
      if (scoreDist < bestDist) {
        bestDist = scoreDist
        best = cand
      }
    }
  }
  return best
}

/**
 * Compute graded symbol-level freshness for an anchor.
 *
 * Returns `{ pathStatus, symbolStatus, state, nearestSymbol? }` where:
 *   state ∈ 'alive' | 'renamed' | 'gone' | 'unknown' | 'none'
 */
export function anchorFreshness(root, anchor, options = {}) {
  const paths = anchorPathsOf(anchor)
  const pStatus = anchorStatus(root, paths)
  if (pStatus === 'none') return { pathStatus: 'none', symbolStatus: 'unchecked', state: 'none' }
  if (pStatus === 'unknown') return { pathStatus: 'unknown', symbolStatus: 'unchecked', state: 'unknown' }
  if (pStatus === 'dead') return { pathStatus: 'dead', symbolStatus: 'no-file', state: 'gone' }

  // pathStatus === 'alive'
  const parsed = parseAnchorSpec(anchor)
  const sym = parsed.symbol || symbolOf(anchor)
  if (!sym) return { pathStatus: 'alive', symbolStatus: 'unchecked', state: 'alive' }

  const alivePaths = paths.filter((p) => existsSync(join(root, p)))
  const commit = typeof options?.commit === 'string' ? options.commit.trim() : ''
  let symbolsAtRecord = null
  if (commit && commit !== '无' && commit !== 'HEAD' && alivePaths.length > 0) {
    const hist = symbolsAtCommit(root, alivePaths[0], commit)
    if (hist.length > 0) symbolsAtRecord = hist.map((s) => s.scope.join('.'))
  }

  let sawMissing = false
  let sawOtherScope = false
  let candidate = null
  for (const p of alivePaths) {
    const sRes = symbolStatusWithScope(root, p, sym, parsed.expectScope)
    if (sRes.status === 'found') {
      return {
        pathStatus: 'alive',
        symbolStatus: 'found',
        state: 'alive',
        scopeMatch: sRes.scopeMatch,
        ...(symbolsAtRecord ? { symbolsAtRecord } : {}),
      }
    }
    if (sRes.scopeMatch === 'same-name-other-scope') {
      sawMissing = true
      sawOtherScope = true
      if (!candidate && sRes.matchedScopes.length > 0) {
        candidate = sRes.matchedScopes[0].join('.')
      }
    } else if (sRes.status === 'missing') {
      sawMissing = true
      if (!candidate) candidate = nearestSymbolInFile(root, p, sym)
    }
  }
  if (sawMissing) {
    const scopeMatch = sawOtherScope ? 'same-name-other-scope' : 'missing'
    return candidate
      ? {
          pathStatus: 'alive',
          symbolStatus: 'missing',
          state: 'renamed',
          scopeMatch,
          nearestSymbol: candidate,
          ...(symbolsAtRecord ? { symbolsAtRecord } : {}),
        }
      : {
          pathStatus: 'alive',
          symbolStatus: 'missing',
          state: 'gone',
          scopeMatch,
          ...(symbolsAtRecord ? { symbolsAtRecord } : {}),
        }
  }
  return { pathStatus: 'alive', symbolStatus: 'unchecked', state: 'alive', ...(symbolsAtRecord ? { symbolsAtRecord } : {}) }
}
