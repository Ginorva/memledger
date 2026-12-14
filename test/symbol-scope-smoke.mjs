// Smoke test for scope-aware symbol anchoring & commit-time symbol extraction (12-07 #2, Loom #2364/#2362/#2387).

import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  anchorFreshness,
  anchorPathsOf,
  extractSymbolsInFile,
  parseAnchorSpec,
  samePath,
  scopeOfSymbolAt,
  symbolStatusWithScope,
  symbolsAtCommit,
  symbolsWithScope,
} from '../lib/anchors.js'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-symbol-scope')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

function runGit(args) {
  return execFileSync('git', args, { cwd: LAB, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  mkdirSync(join(LAB, 'src'), { recursive: true })

  const jsTwoClasses = `export class AlphaHandler {
  handle(req) {
    return req + 1
  }
}

export class BetaHandler {
  handle(req) {
    return req + 2
  }
}
`
  const jsAlphaDeleted = `export class AlphaHandler {
  process(req) {
    return req + 1
  }
}

export class BetaHandler {
  handle(req) {
    return req + 2
  }
}
`
  const cppFile = `class Engine {
public:
  void tick(int ms);
};

void Engine::tick(int ms) {
  return;
}
`

  writeFileSync(join(LAB, 'src', 'handlers.js'), jsTwoClasses, 'utf-8')
  writeFileSync(join(LAB, 'src', 'engine.cpp'), cppFile, 'utf-8')

  runGit(['init'])
  runGit(['config', 'user.email', 'test@example.com'])
  runGit(['config', 'user.name', 'Test'])
  runGit(['add', '.'])
  runGit(['commit', '-m', 'v1 two handlers'])
  const c1 = runGit(['rev-parse', 'HEAD'])

  try {
    // 3. scopeOfSymbolAt resolves path:line inside method body to enclosing class+method scope
    const lineScope = scopeOfSymbolAt(LAB, 'src/handlers.js', 3)
    check(
      '3. scopeOfSymbolAt resolves line inside AlphaHandler.handle',
      lineScope.length === 2 && lineScope[0] === 'AlphaHandler' && lineScope[1] === 'handle',
      JSON.stringify(lineScope),
    )

    // 2. C++ prototype and out-of-line definition attach to class + method scope
    const cppSyms = symbolsWithScope(LAB, 'src/engine.cpp')
    const hasCppScopedTick = cppSyms.some((s) => s.name === 'tick' && s.scope.includes('Engine'))
    check('2. C++ prototype/definition binds to Engine + tick scope', hasCppScopedTick, JSON.stringify(cppSyms))

    // Now remove AlphaHandler.handle while keeping BetaHandler.handle!
    writeFileSync(join(LAB, 'src', 'handlers.js'), jsAlphaDeleted, 'utf-8')
    runGit(['add', '.'])
    runGit(['commit', '-m', 'v2 remove AlphaHandler.handle'])

    // 1. Two classes with handle(): deleting AlphaHandler.handle makes Beta live & Alpha same-name-other-scope
    const betaStat = symbolStatusWithScope(LAB, 'src/handlers.js', 'BetaHandler.handle')
    const alphaStat = symbolStatusWithScope(LAB, 'src/handlers.js', 'AlphaHandler.handle')
    check(
      '1. BetaHandler.handle stays found while AlphaHandler.handle reports same-name-other-scope',
      betaStat.status === 'found' &&
        betaStat.scopeMatch === 'exact' &&
        alphaStat.status === 'missing' &&
        alphaStat.scopeMatch === 'same-name-other-scope',
      JSON.stringify({ betaStat, alphaStat }),
    )

    // 4. symbolsAtCommit retrieves historical symbols at c1 (different from HEAD)
    const histSyms = symbolsAtCommit(LAB, 'src/handlers.js', c1)
    const headSyms = symbolsWithScope(LAB, 'src/handlers.js')
    check(
      '4. symbolsAtCommit retrieves v1 symbols before AlphaHandler.handle deletion',
      histSyms.some((s) => s.scope.join('.') === 'AlphaHandler.handle') &&
        !headSyms.some((s) => s.scope.join('.') === 'AlphaHandler.handle'),
      JSON.stringify({ hist: histSyms.map((s) => s.scope), head: headSyms.map((s) => s.scope) }),
    )

    // 5. anchorFreshness reports renamed + scopeMatch=same-name-other-scope + symbolsAtRecord
    const freshAlpha = anchorFreshness(LAB, 'src/handlers.js::AlphaHandler.handle', { commit: c1 })
    check(
      '5. anchorFreshness classifies moved/same-name-other-scope as renamed with symbolsAtRecord',
      freshAlpha.state === 'renamed' &&
        freshAlpha.scopeMatch === 'same-name-other-scope' &&
        freshAlpha.nearestSymbol === 'BetaHandler.handle' &&
        Array.isArray(freshAlpha.symbolsAtRecord) &&
        freshAlpha.symbolsAtRecord.includes('AlphaHandler.handle'),
      JSON.stringify(freshAlpha),
    )

    // 6. Legacy ::symbol syntax and path:line::symbol parsing do not regress
    const legacyFresh = anchorFreshness(LAB, 'src/handlers.js::BetaHandler')
    const parsedLineSym = parseAnchorSpec('src/handlers.js:8::BetaHandler.handle')
    check(
      '6. legacy ::symbol and path:line::Class.method parse cleanly',
      legacyFresh.state === 'alive' &&
        parsedLineSym.path === 'src/handlers.js' &&
        parsedLineSym.line === 8 &&
        parsedLineSym.symbol === 'handle' &&
        parsedLineSym.expectScope[0] === 'BetaHandler',
      JSON.stringify({ legacyFresh, parsedLineSym }),
    )

    // 7. extractSymbolsInFile behavior remains intact
    const flatSyms = extractSymbolsInFile(LAB, 'src/handlers.js')
    check('7. extractSymbolsInFile still extracts top-level names', flatSyms.includes('AlphaHandler') && flatSyms.includes('BetaHandler'))

    // 8. anchorPathsOf / samePath unchanged
    check(
      '8. anchorPathsOf and samePath unchanged for path:line::symbol and normal anchors',
      anchorPathsOf('src/handlers.js:8::BetaHandler.handle')[0] === 'src/handlers.js' &&
        samePath('src/handlers.js', 'handlers.js') === true,
    )

    // 9. Python indentation scope check
    writeFileSync(join(LAB, 'src', 'worker.py'), 'class Worker:\n    def run(self):\n        return 1\n\ndef standalone():\n    return 2\n', 'utf-8')
    const pyLineScope = scopeOfSymbolAt(LAB, 'src/worker.py', 3)
    check(
      '9. Python indentation scope resolves Worker.run',
      pyLineScope.length === 2 && pyLineScope[0] === 'Worker' && pyLineScope[1] === 'run',
      JSON.stringify(pyLineScope),
    )

    console.log(failures === 0 ? '\nALL SYMBOL SCOPE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
