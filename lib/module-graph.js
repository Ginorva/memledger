// module-graph.js — Zero-dependency static module dependency graph, focus pack,
// and module health analyzer.
//
// Combines four existing signals into one shared structure:
//   1. Spatial skeleton & static imports (`scanner-map.js` + regex edges)
//   2. Temporal history & regression hints (`LedgerManager` + `anchorFreshness`)
//   3. Contract coverage (`suite.js` `casesCovering`)
//   4. Git churn & untested hotspots (`autopsy.js` `runGitAutopsy`)
//
// Deliberate 80/20 static-analysis boundaries (zero AST/LSP dependencies):
//   - Covers JS/TS (`import`/`export from`/`require`), Python (`import`/`from`),
//     and Go (`import`).
//   - Does NOT resolve dynamic `import()`, tsconfig path aliases, reflection,
//     or runtime plugin registries.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { anchorFreshness, anchorPathsOf, normalizePath, pathInScope, samePath } from './anchors.js'
import { writeFileAtomic } from './atomic-write.js'
import { runGitAutopsy } from './autopsy.js'
import { LedgerManager } from './ledger-manager.js'
import { scanCodebaseMap } from './scanner-map.js'
import { REVOKED_STATUSES } from './schema.js'
import { casesCovering, discoverPrograms, isTestPath } from './suite.js'
import { entryKey, liveEntries, supersessionMap } from './supersede.js'
import { cutHead } from './text-util.js'
import { resolveStorageRoot } from './vault.js'

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'])
const CODE_EXTS = new Set([...JS_EXTS, '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp'])
const JS_TRY_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts']
const SUBMODULE_CONTAINERS = new Set(['src', 'lib', 'app', 'packages', 'apps', 'internal', 'cmd'])
const RISK_STATUSES = new Set(['已回退', '搁置', '待验证'])

const STATIC_LIMITATIONS =
  '静态正则仅覆盖 JS/TS/Python/Go 的常规 import/export from/require；不包含动态 import()、tsconfig 路径别名或运行时注册。'

/**
 * Strip `//` line comments and `/* ... *\/` block comments while preserving
 * string literals so URLs (`https://...`) and examples inside quotes stay intact.
 */
function stripJsComments(source) {
  let out = ''
  const len = source.length
  let i = 0
  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < len) {
        const c = source[i]
        out += c
        if (c === '\\' && i + 1 < len) {
          out += source[i + 1]
          i += 2
          continue
        }
        i += 1
        if (c === quote) break
      }
      continue
    }

    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i += 1
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }

    out += ch
    i += 1
  }
  return out
}

function stripPyComments(source) {
  return source
    .split(/\r?\n/)
    .map((line) => {
      let inSingle = false
      let inDouble = false
      for (let i = 0; i < line.length; i += 1) {
        const c = line[i]
        if (c === '\\' && (inSingle || inDouble)) {
          i += 1
          continue
        }
        if (c === "'" && !inDouble) inSingle = !inSingle
        else if (c === '"' && !inSingle) inDouble = !inDouble
        else if (c === '#' && !inSingle && !inDouble) return line.slice(0, i)
      }
      return line
    })
    .join('\n')
}

/**
 * Extract raw static import specifiers from a source file.
 * Returns `{ spec: string, kind: 'js' | 'py' | 'go' }[]`.
 */
export function extractStaticImports(filePath, content) {
  const ext = extname(filePath).toLowerCase()
  const specs = []
  const seen = new Set()
  const push = (spec, kind) => {
    const clean = String(spec ?? '').trim()
    if (!clean) return
    const key = `${kind}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    specs.push({ spec: clean, kind })
  }

  if (JS_EXTS.has(ext)) {
    const code = stripJsComments(String(content ?? ''))
    let m
    // 1. Side-effect import: `import 'spec'`
    const sideEffectRe = /(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g
    while ((m = sideEffectRe.exec(code)) !== null) {
      push(m[1], 'js')
    }
    // 2. Named/default/namespace import & re-export: `import ... from 'spec'` | `export ... from 'spec'`
    // Forbid crossing `;` or quotes so a side-effect import never swallows the next statement.
    const fromRe = /\b(?:import|export)\b[^;'"]*\bfrom\s*['"]([^'"]+)['"]/g
    while ((m = fromRe.exec(code)) !== null) {
      if (m[0].length > 400) continue
      push(m[1], 'js')
    }
    // 3. CommonJS require('spec')
    const reqRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((m = reqRe.exec(code)) !== null) {
      push(m[1], 'js')
    }
    return specs
  }

  if (ext === '.py') {
    const code = stripPyComments(String(content ?? ''))
    const lines = code.split(/\r?\n/)
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      const fromMatch = line.match(/^from\s+(\.*[\w.]*)\s+import\s+/)
      if (fromMatch && fromMatch[1]) {
        push(fromMatch[1], 'py')
        continue
      }
      const impMatch = line.match(/^import\s+(.+)$/)
      if (impMatch) {
        const parts = impMatch[1].split(',')
        for (const part of parts) {
          const mod = part.trim().split(/\s+as\s+/)[0].trim()
          if (/^[\w.]+$/.test(mod)) push(mod, 'py')
        }
      }
    }
    return specs
  }

  if (ext === '.go') {
    const code = stripJsComments(String(content ?? ''))
    const blockRe = /\bimport\s*\(([\s\S]*?)\)/g
    let m
    while ((m = blockRe.exec(code)) !== null) {
      const inner = m[1]
      const strRe = /"([^"]+)"/g
      let sm
      while ((sm = strRe.exec(inner)) !== null) {
        push(sm[1], 'go')
      }
    }
    const singleRe = /\bimport\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/g
    while ((m = singleRe.exec(code)) !== null) {
      push(m[1], 'go')
    }
    return specs
  }

  return specs
}

function readGoModulePrefix(root) {
  const goMod = join(root, 'go.mod')
  if (!existsSync(goMod)) return null
  try {
    const text = readFileSync(goMod, 'utf-8')
    const match = text.match(/^\s*module\s+(\S+)/m)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

/**
 * Resolve one raw import specifier to repository-relative file path(s).
 * Returns an array (usually 0 or 1 path; Go package imports may expand to files in a dir).
 */
function resolveImportTargets(fromFile, item, fileSet, filesByDir, goModulePrefix) {
  const { spec, kind } = item
  const fromDir = posix.dirname(fromFile)

  if (kind === 'js') {
    // Only resolve relative paths (or explicit root-relative); external packages stay external
    if (!spec.startsWith('./') && !spec.startsWith('../')) return []
    const cleanSpec = spec.split(/[?#]/)[0]
    const base = posix.normalize(posix.join(fromDir === '.' ? '' : fromDir, cleanSpec))
    if (base.startsWith('../') || base === '..') return []
    if (fileSet.has(base)) return [base]

    // Handle TypeScript NodeNext `.js` -> `.ts`/`.tsx` remapping
    const specExt = posix.extname(base).toLowerCase()
    const withoutExt = specExt ? base.slice(0, -specExt.length) : base
    if (specExt === '.js' || specExt === '.mjs' || specExt === '.cjs') {
      const alts = specExt === '.js'
        ? ['.ts', '.tsx', '.jsx']
        : specExt === '.mjs'
          ? ['.mts']
          : ['.cts']
      for (const alt of alts) {
        const cand = withoutExt + alt
        if (fileSet.has(cand)) return [cand]
      }
    }

    for (const ext of JS_TRY_EXTS) {
      const cand = base + ext
      if (fileSet.has(cand)) return [cand]
    }
    for (const ext of JS_TRY_EXTS) {
      const cand = posix.join(base, 'index' + ext)
      if (fileSet.has(cand)) return [cand]
    }
    return []
  }

  if (kind === 'py') {
    let baseDir = ''
    let modPart = spec
    const dotMatch = spec.match(/^(\.+)(.*)$/)
    if (dotMatch) {
      const levelsUp = dotMatch[1].length - 1
      let cursor = fromDir === '.' ? '' : fromDir
      for (let i = 0; i < levelsUp; i += 1) {
        cursor = cursor.includes('/') ? posix.dirname(cursor) : ''
      }
      baseDir = cursor
      modPart = dotMatch[2]
    }
    const relMod = modPart ? modPart.replace(/\./g, '/') : ''
    const base = posix.normalize(posix.join(baseDir, relMod)).replace(/^\.\//, '')
    if (!base || base === '.') {
      const initCand = baseDir ? posix.join(baseDir, '__init__.py') : '__init__.py'
      return fileSet.has(initCand) ? [initCand] : []
    }
    if (fileSet.has(base + '.py')) return [base + '.py']
    const initCand = posix.join(base, '__init__.py')
    if (fileSet.has(initCand)) return [initCand]
    return []
  }

  if (kind === 'go') {
    if (!goModulePrefix || !spec.startsWith(goModulePrefix)) return []
    const relDir = spec.slice(goModulePrefix.length).replace(/^\/+/, '').replace(/\/+$/, '')
    const dirFiles = filesByDir.get(relDir || '.') || []
    return dirFiles.filter((p) => p.endsWith('.go') && !p.endsWith('_test.go'))
  }

  return []
}

/**
 * Derive a human-meaningful module id from a repo-relative path.
 */
export function moduleOfPath(relPath, programSet = new Set()) {
  const norm = normalizePath(relPath)
  if (!norm) return '(root)'
  const parts = norm.split('/')
  if (parts.length === 1) return '(root)'

  const first = parts[0]
  if (programSet.has(first)) {
    if (parts.length >= 3 && SUBMODULE_CONTAINERS.has(parts[1])) {
      return `${first}/${parts[1]}/${parts[2]}`
    }
    return first
  }
  if (parts.length >= 3 && SUBMODULE_CONTAINERS.has(first)) {
    return `${first}/${parts[1]}`
  }
  return first
}

/**
 * Tarjan's Strongly Connected Components (O(V + E)).
 * Returns cycles sorted deterministically; excludes singleton nodes unless self-looping.
 */
export function findCycles(adjacency) {
  let index = 0
  const indices = new Map()
  const lowlink = new Map()
  const stack = []
  const onStack = new Set()
  const cycles = []

  const nodes = [...adjacency.keys()].sort()

  function strongConnect(v) {
    indices.set(v, index)
    lowlink.set(v, index)
    index += 1
    stack.push(v)
    onStack.add(v)

    const neighbors = adjacency.get(v) || []
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc = []
      while (true) {
        const w = stack.pop()
        onStack.delete(w)
        scc.push(w)
        if (w === v) break
      }
      if (scc.length > 1) {
        scc.sort()
        cycles.push(scc)
      }
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) strongConnect(node)
  }

  cycles.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
  return cycles
}

/**
 * Build the full file-level and module-level static dependency graph for `root`.
 */
export function buildModuleGraph(root, options = {}) {
  const rawImportsByFile = new Map()
  const mapData = options.mapData && Array.isArray(options.mapData.files) && options.rawImportsByFile
    ? options.mapData
    : scanCodebaseMap(root, {
      ...options,
      onFileContent(relPath, content) {
        const norm = normalizePath(relPath)
        rawImportsByFile.set(norm, extractStaticImports(norm, content))
      },
    })

  const rawMap = options.rawImportsByFile instanceof Map ? options.rawImportsByFile : rawImportsByFile
  const files = mapData.files.map((f) => ({
    ...f,
    path: normalizePath(f.path),
    isTest: isTestPath(f.path),
    isCode: CODE_EXTS.has(extname(f.path).toLowerCase()),
  }))

  const fileSet = new Set(files.map((f) => f.path))
  const fileMap = new Map(files.map((f) => [f.path, f]))
  const filesByDir = new Map()
  for (const f of files) {
    const dir = posix.dirname(f.path)
    if (!filesByDir.has(dir)) filesByDir.set(dir, [])
    filesByDir.get(dir).push(f.path)
  }

  const goModulePrefix = files.some((f) => f.path.endsWith('.go')) ? readGoModulePrefix(root) : null

  const importsByFile = new Map()
  const importedByFile = new Map()
  const prodImportedByFile = new Map()
  const externalByFile = new Map()
  const edges = []

  for (const f of files) {
    importsByFile.set(f.path, [])
    importedByFile.set(f.path, [])
    prodImportedByFile.set(f.path, [])
    externalByFile.set(f.path, [])
  }

  for (const f of files) {
    const raws = rawMap.get(f.path) || []
    const resolvedSet = new Set()
    const extSet = new Set()
    for (const item of raws) {
      const targets = resolveImportTargets(f.path, item, fileSet, filesByDir, goModulePrefix)
      if (targets.length === 0) {
        if (!item.spec.startsWith('./') && !item.spec.startsWith('../')) {
          extSet.add(item.spec)
        }
        continue
      }
      for (const target of targets) {
        if (target === f.path) continue
        resolvedSet.add(target)
      }
    }
    const resolved = [...resolvedSet].sort()
    importsByFile.set(f.path, resolved)
    externalByFile.set(f.path, [...extSet].sort())
    for (const target of resolved) {
      edges.push({ from: f.path, to: target, fromTest: f.isTest })
      importedByFile.get(target).push(f.path)
      if (!f.isTest) {
        prodImportedByFile.get(target).push(f.path)
      }
    }
  }

  for (const f of files) {
    importedByFile.get(f.path).sort()
    prodImportedByFile.get(f.path).sort()
    f.imports = importsByFile.get(f.path)
    f.importedBy = importedByFile.get(f.path)
    f.prodImportedBy = prodImportedByFile.get(f.path)
    f.fanOut = f.imports.length
    f.fanIn = f.prodImportedBy.length
    f.testFanIn = f.importedBy.length - f.fanIn
    f.externalImports = externalByFile.get(f.path)
  }

  // Build program set (exclude root itself so single-package repos split by subdirectories)
  const rootNorm = normalizePath(root)
  const programSet = new Set()
  for (const p of discoverPrograms(root)) {
    if (normalizePath(p.dir) !== rootNorm) programSet.add(p.name)
  }

  // Aggregate modules
  const moduleMap = new Map()
  for (const f of files) {
    const modId = moduleOfPath(f.path, programSet)
    f.moduleId = modId
    if (!moduleMap.has(modId)) {
      moduleMap.set(modId, {
        id: modId,
        files: [],
        codeFiles: 0,
        testFiles: 0,
        lineCount: 0,
        symbolCount: 0,
        internalEdgeCount: 0,
        importsSet: new Set(),
        importedBySet: new Set(),
      })
    }
    const mod = moduleMap.get(modId)
    mod.files.push(f.path)
    if (f.isTest) mod.testFiles += 1
    else if (f.isCode) mod.codeFiles += 1
    mod.lineCount += f.lineCount
    mod.symbolCount += f.symbols.length
  }

  const moduleAdj = new Map()
  const moduleEdgesMap = new Map()
  for (const modId of moduleMap.keys()) {
    moduleAdj.set(modId, new Set())
  }

  for (const e of edges) {
    if (e.fromTest) continue
    const fromMod = fileMap.get(e.from)?.moduleId
    const toMod = fileMap.get(e.to)?.moduleId
    if (!fromMod || !toMod) continue
    if (fromMod === toMod) {
      moduleMap.get(fromMod).internalEdgeCount += 1
      continue
    }
    moduleMap.get(fromMod).importsSet.add(toMod)
    moduleMap.get(toMod).importedBySet.add(fromMod)
    moduleAdj.get(fromMod).add(toMod)
    const key = `${fromMod}->${toMod}`
    moduleEdgesMap.set(key, (moduleEdgesMap.get(key) || 0) + 1)
  }

  const modules = [...moduleMap.values()]
    .map((m) => ({
      id: m.id,
      files: m.files.sort(),
      fileCount: m.files.length,
      codeFiles: m.codeFiles,
      testFiles: m.testFiles,
      lineCount: m.lineCount,
      symbolCount: m.symbolCount,
      internalEdgeCount: m.internalEdgeCount,
      imports: [...m.importsSet].sort(),
      importedBy: [...m.importedBySet].sort(),
      fanOut: m.importsSet.size,
      fanIn: m.importedBySet.size,
    }))
    .sort((a, b) => b.fanIn - a.fanIn || a.id.localeCompare(b.id))

  const moduleEdges = [...moduleEdgesMap.entries()]
    .map(([key, weight]) => {
      const [from, to] = key.split('->')
      return { from, to, weight }
    })
    .sort((a, b) => b.weight - a.weight || a.from.localeCompare(b.from))

  // File-level SCC over production code only (avoid test fixtures causing false cycles)
  const prodFileAdj = new Map()
  for (const f of files) {
    if (f.isTest) continue
    prodFileAdj.set(f.path, f.imports.filter((target) => !fileMap.get(target)?.isTest))
  }
  const fileCycles = findCycles(prodFileAdj)
  const moduleCycles = findCycles(new Map([...moduleAdj.entries()].map(([k, v]) => [k, [...v].sort()])))

  return {
    root,
    fileCount: mapData.fileCount,
    symbolCount: mapData.symbolCount,
    moduleCount: modules.length,
    edgeCount: edges.length,
    truncated: Boolean(mapData.truncated),
    truncatedReason: mapData.truncatedReason || null,
    files,
    fileMap,
    edges,
    importsByFile,
    importedByFile,
    modules,
    moduleEdges,
    fileCycles,
    moduleCycles,
    limitations: STATIC_LIMITATIONS,
  }
}

function matchScopeFiles(graph, scope) {
  const normScope = normalizePath(scope)
  if (!normScope) return []
  return graph.files
    .filter((f) =>
      samePath(f.path, normScope) ||
      f.moduleId === normScope ||
      f.path.startsWith(normScope + '/') ||
      pathInScope(f.path, normScope)
    )
    .map((f) => f.path)
}

function hasSuiteJson(dir) {
  const suiteDir = join(resolveStorageRoot(dir), 'docs', '验收')
  if (!existsSync(suiteDir)) return false
  try {
    return readdirSync(suiteDir).some((f) => f.endsWith('.json'))
  } catch {
    return false
  }
}

function hasPrimaryLedger(dir) {
  try {
    return existsSync(join(resolveStorageRoot(dir), 'docs', '变更台账.md'))
  } catch {
    return false
  }
}

/**
 * Collect owning context roots for suites or ledgers: the package root itself
 * plus up to 2 ancestor repos that hold `docs/验收/*.json` or `docs/变更台账.md`.
 * Ancestor matches are always scoped by `prefix` so sibling packages never leak in.
 */
function resolveContextRoots(root, kind) {
  const start = resolve(root)
  const check = kind === 'suite' ? hasSuiteJson : hasPrimaryLedger
  const roots = []
  if (check(start)) {
    roots.push({ contextRoot: start, prefix: '' })
  }
  let cursor = start
  for (let depth = 0; depth < 2; depth += 1) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
    if (check(cursor)) {
      roots.push({ contextRoot: cursor, prefix: normalizePath(relative(cursor, start)) })
    }
  }
  return roots
}

function collectLedgerSignals(root, targetPaths = null) {
  const byPath = new Map()
  const matchedEntries = []
  const seenIds = new Set()
  let hasLedger = false
  const ctxRoots = resolveContextRoots(root, 'ledger')

  for (const { contextRoot, prefix } of ctxRoots) {
    const expandedTargets = targetPaths && prefix
      ? targetPaths.map((p) => `${prefix}/${p}`)
      : targetPaths
    try {
      const manager = new LedgerManager(contextRoot)
      const primary = manager.readPrimaryEntries()
      if (primary.length === 0) continue
      hasLedger = true
      const supMap = supersessionMap(primary)
      const live = liveEntries(primary)

      for (const entry of live) {
        if (seenIds.has(entry.id)) continue
        if (REVOKED_STATUSES.has(entry.status) && entry.status !== '已回退' && entry.status !== '搁置') continue
        let paths = anchorPathsOf(entry.anchor)
        if (prefix) {
          paths = paths
            .filter((p) => p === prefix || p.startsWith(prefix + '/'))
            .map((p) => (p === prefix ? '' : p.slice(prefix.length + 1)))
            .filter(Boolean)
          if (paths.length === 0) continue
        }
        seenIds.add(entry.id)
        const isRisk = RISK_STATUSES.has(entry.status)
        const isRepair = entry.type === '修复'

        for (const p of paths) {
          const cur = byPath.get(p) || { entries: 0, repairs: 0, rollbacks: 0, shelved: 0, ids: [] }
          cur.entries += 1
          if (isRepair) cur.repairs += 1
          if (entry.status === '已回退') cur.rollbacks += 1
          if (entry.status === '搁置') cur.shelved += 1
          if (cur.ids.length < 5) cur.ids.push(entry.id)
          byPath.set(p, cur)
        }

        if (targetPaths) {
          const hit = paths.some((p) => targetPaths.some((t) => samePath(p, t))) ||
            (prefix && anchorPathsOf(entry.anchor).some((p) => expandedTargets.some((t) => samePath(p, t))))
          if (!hit) continue
          const key = entryKey(entry)
          const supersededCount = (supMap.get(key) || []).length
          let freshState = 'unknown'
          try {
            freshState = anchorFreshness(contextRoot, entry.anchor, { commit: entry.commit }).state || 'unknown'
          } catch {
            freshState = 'unknown'
          }
          matchedEntries.push({
            id: entry.id,
            type: entry.type || '',
            status: entry.status || '',
            title: String(entry.title || ''),
            anchor: String(entry.anchor || ''),
            supersededCount,
            freshState,
            riskScore: (entry.status === '已回退' ? 4 : 0) +
              (entry.status === '搁置' ? 3 : 0) +
              (supersededCount > 0 ? 2 : 0) +
              (isRisk ? 1 : 0) +
              (freshState === 'gone' || freshState === 'renamed' ? 2 : 0),
          })
        }
      }
    } catch {
      // ignore unreadable context root
    }
  }

  matchedEntries.sort((a, b) => b.riskScore - a.riskScore || a.id.localeCompare(b.id))
  return { hasLedger, entries: matchedEntries, byPath }
}

function lookupLedgerForFile(byPath, filePath) {
  let entries = 0
  let repairs = 0
  let rollbacks = 0
  let shelved = 0
  const ids = new Set()
  for (const [anchorPath, info] of byPath.entries()) {
    if (samePath(anchorPath, filePath)) {
      entries += info.entries
      repairs += info.repairs
      rollbacks += info.rollbacks
      shelved += info.shelved
      for (const id of info.ids) ids.add(id)
    }
  }
  return { entries, repairs, rollbacks, shelved, ids: [...ids].slice(0, 5) }
}

function safeAutopsy(root, options = {}) {
  if (options.autopsyReport) return options.autopsyReport
  try {
    return runGitAutopsy(root, {
      days: options.days ?? 90,
      maxCommits: options.maxCommits ?? 200,
      topN: 40,
    })
  } catch {
    return { ok: false, isGitRepo: false, hotspots: [], reverts: [], untestedHotspots: [] }
  }
}

function safeCasesCovering(root, paths) {
  if (!paths || paths.length === 0) return []
  const out = []
  const seen = new Set()
  for (const { contextRoot, prefix } of resolveContextRoots(root, 'suite')) {
    try {
      const query = prefix
        ? [...new Set(paths.map((p) => `${prefix}/${p}`))]
        : paths
      const hits = casesCovering(contextRoot, query)
      for (const h of hits) {
        if (prefix) {
          // Only keep ancestor hits whose program or covers actually reference this sub-package
          const covers = Array.isArray(h.case?.covers) ? h.case.covers : []
          const matchPrefix = h.program === prefix ||
            covers.some((c) => {
              const cp = normalizePath(String(c).split('::')[0])
              return cp.startsWith(prefix + '/') || query.some((q) => samePath(cp, q))
            })
          if (!matchPrefix) continue
        }
        const k = `${contextRoot}:${h.program}:${h.case?.id}`
        if (seen.has(k)) continue
        seen.add(k)
        out.push(h)
      }
    } catch {
      // ignore unreadable suite dir
    }
  }
  return out
}

/**
 * Build a compact Focus Pack for repairing/understanding one module or file.
 */
export function buildFocusPack(root, scope, options = {}) {
  const graph = options.graph || buildModuleGraph(root, options)
  const normScope = normalizePath(scope)
  const targetPaths = matchScopeFiles(graph, normScope)
  const targetSet = new Set(targetPaths)

  const targetFiles = targetPaths.map((p) => graph.fileMap.get(p)).filter(Boolean)

  // 1-hop upstream (imports outside scope) & downstream (importedBy outside scope)
  const upstreamSet = new Set()
  const downstreamSet = new Set()
  for (const f of targetFiles) {
    for (const dep of f.imports) {
      if (!targetSet.has(dep)) upstreamSet.add(dep)
    }
    for (const caller of f.importedBy) {
      if (!targetSet.has(caller)) downstreamSet.add(caller)
    }
  }

  const upstream = [...upstreamSet]
    .sort()
    .map((p) => {
      const f = graph.fileMap.get(p)
      return {
        path: p,
        moduleId: f?.moduleId || '',
        lineCount: f?.lineCount || 0,
        symbols: (f?.symbols || []).slice(0, 8),
      }
    })

  const downstream = [...downstreamSet]
    .sort()
    .map((p) => {
      const f = graph.fileMap.get(p)
      return {
        path: p,
        moduleId: f?.moduleId || '',
        isTest: Boolean(f?.isTest),
        fanIn: f?.fanIn || 0,
      }
    })

  // Cycles touching this scope
  const fileCycles = graph.fileCycles.filter((cyc) => cyc.some((p) => targetSet.has(p)))
  const touchedModules = new Set(targetFiles.map((f) => f.moduleId))
  const moduleCycles = graph.moduleCycles.filter((cyc) => cyc.some((m) => touchedModules.has(m)))

  // Ledger history signals
  const ledger = collectLedgerSignals(root, targetPaths)

  // Contract coverage (direct vs 1-hop downstream production callers)
  const directHits = safeCasesCovering(root, targetPaths)
  const directKeys = new Set(directHits.map((h) => `${h.program}:${h.case.id}`))
  const downstreamProd = downstream.filter((d) => !d.isTest).map((d) => d.path)
  const downstreamHits = safeCasesCovering(root, downstreamProd)
    .filter((h) => !directKeys.has(`${h.program}:${h.case.id}`))

  const contracts = {
    direct: directHits.map((h) => ({ program: h.program, id: h.case.id, title: h.case.title || '' })),
    downstream: downstreamHits.map((h) => ({ program: h.program, id: h.case.id, title: h.case.title || '' })),
  }

  // Git hotspots inside scope
  const autopsy = safeAutopsy(root, options)
  const hotspots = autopsy.isGitRepo
    ? (autopsy.hotspots || []).filter((h) => targetSet.has(normalizePath(h.file)))
    : []

  return {
    scope: normScope,
    matchedCount: targetFiles.length,
    targetFiles,
    touchedModules: [...touchedModules].sort(),
    upstream,
    downstream,
    fileCycles,
    moduleCycles,
    ledger,
    contracts,
    git: { isGitRepo: Boolean(autopsy.isGitRepo), hotspots },
    graphMeta: {
      fileCount: graph.fileCount,
      symbolCount: graph.symbolCount,
      moduleCount: graph.moduleCount,
      edgeCount: graph.edgeCount,
      cycleCount: graph.fileCycles.length,
      truncated: graph.truncated,
      truncatedReason: graph.truncatedReason,
    },
    limitations: STATIC_LIMITATIONS,
  }
}

/**
 * Render a Focus Pack into compact, high-signal Markdown within `maxChars`.
 */
export function renderFocusPackMarkdown(pack, maxChars = 4800) {
  const lines = []
  lines.push(`🎯 **[模块修复卡]** scope=\`${pack.scope}\` | 命中 ${pack.matchedCount} 文件 | 上游 ${pack.upstream.length} | 下游 ${pack.downstream.length}`)
  if (pack.graphMeta.truncated) {
    lines.push(`> ⚠️ 扫描已截断（${pack.graphMeta.truncatedReason}，仅覆盖 ${pack.graphMeta.fileCount} 文件），依赖与扇入可能不完整。`)
  }
  if (pack.matchedCount === 0) {
    lines.push(``, `（未匹配到 \`${pack.scope}\` 对应的代码文件，可先用 \`ledger_map\` 查看目录清单。）`)
    if (pack.graphMeta.truncated) {
      lines.push(`提示：若目标位于多子项目大仓的子目录中，请将该子目录作为 \`root\` 重新调用以获取完整依赖与契约。`)
    }
    return lines.join('\n')
  }

  if (pack.fileCycles.length > 0 || pack.moduleCycles.length > 0) {
    lines.push(``, `### 🔄 循环依赖告警`)
    for (const cyc of pack.fileCycles.slice(0, 3)) {
      lines.push(`- 文件环: ${cyc.map((p) => `\`${p}\``).join(' ↔ ')}`)
    }
    for (const cyc of pack.moduleCycles.slice(0, 3)) {
      lines.push(`- 模块环: ${cyc.map((m) => `\`${m}\``).join(' ↔ ')}`)
    }
  }

  lines.push(``, `### 📦 目标边界（${pack.targetFiles.length} 文件）`)
  const maxSymPerFile = pack.targetFiles.length === 1 ? 20 : 6
  for (const f of pack.targetFiles.slice(0, 12)) {
    const tag = f.isTest ? ' [test]' : (f.fanIn >= 3 ? ` [底座 fanIn=${f.fanIn}]` : '')
    lines.push(`- \`${f.path}\` (${f.lineCount} 行, fanIn=${f.fanIn}, fanOut=${f.fanOut})${tag}`)
    for (const s of f.symbols.slice(0, maxSymPerFile)) {
      const scopePrefix = s.scope ? `[${s.scope}] ` : ''
      lines.push(`  - ${scopePrefix}\`${s.sig}\``)
    }
    if (f.symbols.length > maxSymPerFile) {
      lines.push(`  - *...还有 ${f.symbols.length - maxSymPerFile} 个符号*`)
    }
  }
  if (pack.targetFiles.length > 12) {
    lines.push(`- *...还有 ${pack.targetFiles.length - 12} 个文件*`)
  }

  if (pack.upstream.length > 0) {
    lines.push(``, `### ⬆️ 1-hop 上游依赖（仅接口签名）`)
    for (const u of pack.upstream.slice(0, 8)) {
      const sigs = u.symbols.slice(0, 3).map((s) => s.name).join(', ')
      lines.push(`- \`${u.path}\`${sigs ? ` — 导出: ${sigs}` : ''}`)
    }
    if (pack.upstream.length > 8) {
      lines.push(`- *...还有 ${pack.upstream.length - 8} 个上游文件*`)
    }
  }

  if (pack.downstream.length > 0) {
    const prodDown = pack.downstream.filter((d) => !d.isTest)
    const testDown = pack.downstream.filter((d) => d.isTest)
    lines.push(``, `### ⬇️ 1-hop 下游影响面（生产 ${prodDown.length} / 测试 ${testDown.length}）`)
    for (const d of prodDown.slice(0, 10)) {
      lines.push(`- \`${d.path}\` (fanIn=${d.fanIn})`)
    }
    if (prodDown.length > 10) {
      lines.push(`- *...还有 ${prodDown.length - 10} 个生产调用方*`)
    }
    if (testDown.length > 0) {
      lines.push(`- 关联测试: ${testDown.slice(0, 6).map((d) => `\`${d.path}\``).join('、')}${testDown.length > 6 ? ` 等 ${testDown.length} 个` : ''}`)
    }
  }

  if (pack.ledger.entries.length > 0) {
    lines.push(``, `### 🛡️ 历史避坑（台账命中 ${pack.ledger.entries.length} 条）`)
    for (const e of pack.ledger.entries.slice(0, 6)) {
      const flags = []
      if (e.supersededCount > 0) flags.push(`重复${e.supersededCount + 1}轮`)
      if (e.freshState === 'gone' || e.freshState === 'renamed') flags.push(`锚点${e.freshState}`)
      const suffix = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
      lines.push(`- \`${e.id}\` [${e.status}] ${cutHead(e.title, 70, '…', 71)}${suffix}`)
    }
  }

  if (pack.contracts.direct.length > 0 || pack.contracts.downstream.length > 0) {
    lines.push(``, `### 🧪 关联契约用例`)
    if (pack.contracts.direct.length > 0) {
      const list = pack.contracts.direct.slice(0, 6).map((c) => `${c.program}:${c.id}`).join('、')
      lines.push(`- 本模块直接覆盖: ${list}${pack.contracts.direct.length > 6 ? ` 等 ${pack.contracts.direct.length} 例` : ''}`)
    }
    if (pack.contracts.downstream.length > 0) {
      const list = pack.contracts.downstream.slice(0, 6).map((c) => `${c.program}:${c.id}`).join('、')
      lines.push(`- 1-hop 下游影响: ${list}${pack.contracts.downstream.length > 6 ? ` 等 ${pack.contracts.downstream.length} 例` : ''}`)
    }
  } else {
    lines.push(``, `### 🧪 关联契约用例`, `- ⚠️ 当前范围暂无 \`ledger_suite\` 契约覆盖`)
  }

  if (pack.git.hotspots.length > 0) {
    lines.push(``, `### 🔥 Git 变更热点（近 90 天）`)
    for (const h of pack.git.hotspots.slice(0, 5)) {
      lines.push(`- \`${h.file}\`（改动 ${h.touches} 次，修复 ${h.fixes} 次${h.hasNearbyTest ? '' : '，无附近测试'}）`)
    }
  }

  lines.push(``, `> 注：${pack.limitations}`)
  const text = lines.join('\n')
  return text.length > maxChars ? `${cutHead(text, maxChars - 30, '…', maxChars - 29)}\n\n>（已按预算截断）` : text
}

/**
 * Build a zero-token module health report combining dependency graph,
 * ledger history, contract coverage, and git hotspots.
 */
export function buildHealthReport(root, options = {}) {
  const graph = options.graph || buildModuleGraph(root, options)
  const ledger = collectLedgerSignals(root, null)
  const autopsy = safeAutopsy(root, options)
  const autopsyByFile = new Map()
  if (autopsy.isGitRepo) {
    for (const h of autopsy.hotspots || []) {
      autopsyByFile.set(normalizePath(h.file), h)
    }
  }

  const topN = Number.isFinite(options.topN) && options.topN > 0 ? Math.floor(options.topN) : 8
  const prodFiles = graph.files.filter((f) => !f.isTest && f.isCode)

  const highFanIn = [...prodFiles]
    .filter((f) => f.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn || a.path.localeCompare(b.path))
    .slice(0, topN)
    .map((f) => ({ path: f.path, moduleId: f.moduleId, fanIn: f.fanIn, fanOut: f.fanOut, lineCount: f.lineCount }))

  const largeFiles = [...prodFiles]
    .filter((f) => f.lineCount >= 400 || f.symbols.length >= 20)
    .sort((a, b) => b.lineCount - a.lineCount || b.symbols.length - a.symbols.length)
    .slice(0, topN)
    .map((f) => ({ path: f.path, moduleId: f.moduleId, lineCount: f.lineCount, symbolCount: f.symbols.length, fanIn: f.fanIn }))

  // Bare bases: high fan-in + (git churn/fixes OR repeated ledger repairs) + zero contract coverage
  const bareBases = []
  const repeatedHotspots = []
  for (const f of prodFiles) {
    const lInfo = lookupLedgerForFile(ledger.byPath, f.path)
    const gInfo = autopsyByFile.get(f.path)
    const touches = gInfo?.touches || 0
    const fixes = gInfo?.fixes || 0

    if (lInfo.repairs >= 2 || lInfo.rollbacks >= 1 || (lInfo.repairs >= 1 && fixes >= 2)) {
      repeatedHotspots.push({
        path: f.path,
        moduleId: f.moduleId,
        ledgerRepairs: lInfo.repairs,
        rollbacks: lInfo.rollbacks,
        gitFixes: fixes,
        gitTouches: touches,
        fanIn: f.fanIn,
        ids: lInfo.ids,
      })
    }

    const risky = fixes >= 1 || touches >= 2 || lInfo.repairs >= 2 || lInfo.rollbacks >= 1
    if (f.fanIn >= 2 && risky) {
      const hits = safeCasesCovering(root, [f.path])
      if (hits.length === 0) {
        bareBases.push({
          path: f.path,
          moduleId: f.moduleId,
          fanIn: f.fanIn,
          gitTouches: touches,
          gitFixes: fixes,
          ledgerRepairs: lInfo.repairs,
          rollbacks: lInfo.rollbacks,
          score: f.fanIn * 2 + fixes * 3 + lInfo.rollbacks * 4 + lInfo.repairs * 2 + touches,
        })
      }
    }
  }

  bareBases.sort((a, b) => b.score - a.score || b.fanIn - a.fanIn || a.path.localeCompare(b.path))
  repeatedHotspots.sort((a, b) =>
    (b.rollbacks * 4 + b.ledgerRepairs * 2 + b.gitFixes) - (a.rollbacks * 4 + a.ledgerRepairs * 2 + a.gitFixes) ||
    a.path.localeCompare(b.path)
  )

  return {
    root,
    summary: {
      fileCount: graph.fileCount,
      codeFileCount: prodFiles.length,
      moduleCount: graph.moduleCount,
      edgeCount: graph.edgeCount,
      symbolCount: graph.symbolCount,
      fileCycleCount: graph.fileCycles.length,
      moduleCycleCount: graph.moduleCycles.length,
      bareBaseCount: bareBases.length,
      truncated: graph.truncated,
      truncatedReason: graph.truncatedReason,
      hasLedger: ledger.hasLedger,
      isGitRepo: Boolean(autopsy.isGitRepo),
    },
    fileCycles: graph.fileCycles,
    moduleCycles: graph.moduleCycles,
    bareBases: bareBases.slice(0, topN),
    repeatedHotspots: repeatedHotspots.slice(0, topN),
    highFanIn,
    largeFiles,
    modules: graph.modules.slice(0, 12),
    limitations: STATIC_LIMITATIONS,
  }
}

/**
 * Render a Module Health Report into compact Markdown within `maxChars`.
 */
export function renderHealthReportMarkdown(report, maxChars = 4800) {
  const s = report.summary
  const lines = []
  lines.push(`🩺 **[模块健康体检]** ${s.moduleCount} 模块 / ${s.codeFileCount} 源码文件 / ${s.edgeCount} 条依赖边 | 环 ${s.fileCycleCount}(文件)/${s.moduleCycleCount}(模块) | 裸奔底座 ${s.bareBaseCount}`)
  if (s.truncated) {
    lines.push(`> ⚠️ 扫描已截断（${s.truncatedReason}，仅覆盖 ${s.fileCount} 文件），结果仅供局部参考。`)
  }

  lines.push(``, `### 🔄 循环依赖`)
  if (report.fileCycles.length === 0 && report.moduleCycles.length === 0) {
    lines.push(`- ✅ 未发现静态循环依赖（文件级与模块级均无环）`)
  } else {
    for (const cyc of report.fileCycles.slice(0, 6)) {
      lines.push(`- 文件环 (${cyc.length}): ${cyc.map((p) => `\`${p}\``).join(' ↔ ')}`)
    }
    for (const cyc of report.moduleCycles.slice(0, 6)) {
      lines.push(`- 模块环 (${cyc.length}): ${cyc.map((m) => `\`${m}\``).join(' ↔ ')}`)
    }
  }

  lines.push(``, `### 🚨 裸奔底座（高扇入 + 高风险改动 + 0 契约覆盖）`)
  if (report.bareBases.length === 0) {
    lines.push(`- ✅ 暂无高风险无契约底座`)
  } else {
    for (const b of report.bareBases) {
      const reasons = []
      if (b.gitFixes > 0) reasons.push(`git修复${b.gitFixes}`)
      if (b.gitTouches > 0) reasons.push(`改动${b.gitTouches}`)
      if (b.ledgerRepairs > 0) reasons.push(`台账修复${b.ledgerRepairs}`)
      if (b.rollbacks > 0) reasons.push(`回退${b.rollbacks}`)
      lines.push(`- \`${b.path}\` (fanIn=${b.fanIn}${reasons.length ? `, ${reasons.join('/')}` : ''})`)
    }
  }

  if (report.repeatedHotspots.length > 0) {
    lines.push(``, `### 🔁 反复修复热点（台账 × Git）`)
    for (const h of report.repeatedHotspots.slice(0, 6)) {
      lines.push(`- \`${h.path}\`（台账修复 ${h.ledgerRepairs} / 回退 ${h.rollbacks} / git修复 ${h.gitFixes} / fanIn=${h.fanIn}）`)
    }
  }

  if (report.highFanIn.length > 0) {
    lines.push(``, `### 🏗️ 高扇入公共底座（改前重点评估影响面）`)
    for (const f of report.highFanIn.slice(0, 6)) {
      lines.push(`- \`${f.path}\` (fanIn=${f.fanIn}, fanOut=${f.fanOut}, ${f.lineCount} 行)`)
    }
  }

  if (report.largeFiles.length > 0) {
    lines.push(``, `### 📏 超大 / 符号过密文件`)
    for (const f of report.largeFiles.slice(0, 6)) {
      lines.push(`- \`${f.path}\` (${f.lineCount} 行, ${f.symbolCount} 符号, fanIn=${f.fanIn})`)
    }
  }

  if (report.modules.length > 0) {
    const activeMods = report.modules.filter((m) => m.codeFiles > 0 || m.testFiles > 0)
    const shown = activeMods.length > 0 ? activeMods : report.modules
    lines.push(``, `### 🧩 模块拓扑摘要（Top ${shown.length}）`)
    for (const m of shown.slice(0, 8)) {
      lines.push(`- \`${m.id}\` — ${m.codeFiles} 源码/${m.testFiles} 测试, ${m.lineCount} 行, fanIn=${m.fanIn}, fanOut=${m.fanOut}`)
    }
  }

  lines.push(``, `> 注：${report.limitations}`)
  const text = lines.join('\n')
  return text.length > maxChars ? `${cutHead(text, maxChars - 30, '…', maxChars - 29)}\n\n>（已按预算截断）` : text
}

/* ------------------------------------------------------ focus scope fence -- */

export const FOCUS_SCOPE_RELATIVE = join('docs', '.memledger', 'focus-scope.json')
export const DEFAULT_FOCUS_TTL_HOURS = 4

export function focusScopePathOf(root) {
  return join(resolveStorageRoot(root), FOCUS_SCOPE_RELATIVE)
}

/**
 * Persist the active focus scope after a successful `view="focus"` lookup.
 * Uses atomic write so concurrent reads never see a truncated JSON file.
 */
export function writeFocusScope(root, pack, options = {}) {
  const ttlHours = Number.isFinite(options.ttlHours) && options.ttlHours > 0
    ? options.ttlHours
    : DEFAULT_FOCUS_TTL_HOURS
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const data = {
    version: 1,
    scope: normalizePath(pack.scope),
    targetPaths: (pack.targetFiles || []).map((f) => normalizePath(f.path)).filter(Boolean),
    upstream: (pack.upstream || []).map((u) => normalizePath(u.path)).filter(Boolean),
    downstream: (pack.downstream || []).map((d) => normalizePath(d.path)).filter(Boolean),
    prodDownstream: (pack.downstream || []).filter((d) => !d.isTest).map((d) => normalizePath(d.path)).filter(Boolean),
    setAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlHours * 3600_000).toISOString(),
    ttlHours,
  }
  const dest = focusScopePathOf(root)
  const parent = dirname(dest)
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
  writeFileAtomic(dest, JSON.stringify(data, null, 2))
  return data
}

/**
 * Read the active focus scope if present and not expired.
 * Returns `null` when unset, corrupted, or past `expiresAt`.
 */
export function readFocusScope(root, options = {}) {
  const dest = focusScopePathOf(root)
  if (!existsSync(dest)) return null
  try {
    const raw = JSON.parse(readFileSync(dest, 'utf-8'))
    if (!raw || typeof raw !== 'object' || typeof raw.scope !== 'string' || !raw.scope) return null
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
    if (typeof raw.expiresAt === 'string') {
      const exp = Date.parse(raw.expiresAt)
      if (Number.isFinite(exp) && nowMs > exp) return null
    }
    return {
      scope: normalizePath(raw.scope),
      targetPaths: Array.isArray(raw.targetPaths) ? raw.targetPaths.map(normalizePath) : [],
      upstream: Array.isArray(raw.upstream) ? raw.upstream.map(normalizePath) : [],
      downstream: Array.isArray(raw.downstream) ? raw.downstream.map(normalizePath) : [],
      prodDownstream: Array.isArray(raw.prodDownstream) ? raw.prodDownstream.map(normalizePath) : [],
      setAt: typeof raw.setAt === 'string' ? raw.setAt : '',
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
      ttlHours: Number.isFinite(raw.ttlHours) ? raw.ttlHours : DEFAULT_FOCUS_TTL_HOURS,
    }
  } catch {
    return null
  }
}

/**
 * Clear any active focus scope for `root`.
 */
export function clearFocusScope(root) {
  const dest = focusScopePathOf(root)
  const existed = existsSync(dest)
  if (existed) {
    rmSync(dest, { force: true })
  }
  return { cleared: existed, path: dest }
}

function toRepoRelative(root, filePath) {
  const raw = String(filePath ?? '').trim()
  if (!raw) return ''
  if (!isAbsolute(raw)) return normalizePath(raw)
  const rel = relative(root, raw).replace(/\\/g, '/')
  if (!rel || rel === '..' || rel.startsWith('../')) return ''
  return normalizePath(rel)
}

/**
 * Evaluate whether editing `writtenPath` stays within the active focus scope.
 * Soft boundary only: never blocks edits, only produces contextual guidance.
 */
export function checkFocusBoundary(root, writtenPath, options = {}) {
  const focus = options.focus !== undefined ? options.focus : readFocusScope(root, options)
  if (!focus) return { active: false, inScope: true }

  const rel = toRepoRelative(root, writtenPath)
  if (!rel) return { active: true, inScope: true, reason: 'outside-repo', scope: focus.scope }

  // Editing internal docs/.memledger metadata or tests is never treated as boundary drift
  if (rel.startsWith('docs/') || isTestPath(rel)) {
    return { active: true, inScope: true, reason: isTestPath(rel) ? 'test-file' : 'docs-file', scope: focus.scope, file: rel }
  }

  const inTarget = focus.targetPaths.some((p) => samePath(p, rel)) ||
    samePath(rel, focus.scope) ||
    pathInScope(rel, focus.scope)
  if (inTarget) {
    return { active: true, inScope: true, reason: 'target', scope: focus.scope, file: rel }
  }

  const isUpstream = focus.upstream.some((p) => samePath(p, rel))
  const isDownstream = focus.downstream.some((p) => samePath(p, rel))
  const relation = isUpstream ? 'upstream' : isDownstream ? 'downstream' : 'outside'
  const hits = safeCasesCovering(root, [rel])
  const contractNote = hits.length > 0
    ? `；关联契约 [${hits.slice(0, 3).map((h) => `${h.program}:${h.case.id}`).join('、')}${hits.length > 3 ? ` 等 ${hits.length} 例` : ''}]`
    : ''

  let note
  if (relation === 'upstream') {
    note = `🎯 焦点提醒：\`${rel}\` 属于当前焦点 \`${focus.scope}\` 的 **1-hop 上游依赖**${contractNote}。请确认是否需要改接口契约，并评估其它下游调用方（扩圈用 \`memledger map --focus --scope ${rel}\`，关闭提醒用 \`--unfocus\`）。`
  } else if (relation === 'downstream') {
    note = `🎯 焦点提醒：\`${rel}\` 属于当前焦点 \`${focus.scope}\` 的 **1-hop 下游调用方**${contractNote}。建议同步复验下游行为（扩圈或 \`--unfocus\` 关闭提醒）。`
  } else {
    note = `🎯 焦点提醒：\`${rel}\` 超出当前焦点 \`${focus.scope}\`${contractNote}。请确认是必要扩圈还是误改（\`memledger map --unfocus\` 或 \`scope="clear"\` 可关闭提醒）。`
  }

  return {
    active: true,
    inScope: false,
    relation,
    scope: focus.scope,
    file: rel,
    contracts: hits.map((h) => ({ program: h.program, id: h.case.id })),
    note,
  }
}
