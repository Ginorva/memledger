// Smoke test for distribution readiness: probe metadata.category fix, Claude bundle
// without bin/, README 200-verified badges, keywords, and engines.dsh (12-06 #2).

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeAwesomeIndex } from '../scripts/probe-distribution.mjs'
import { buildClaudeBundle, validateClaudeBundleDir } from '../scripts/build-claude-bundle.mjs'
import {
  buildWorkBuddyConnector,
  buildWorkBuddySkill,
  validateWorkBuddyConnectorDir,
  validateWorkBuddySkillDir,
} from '../scripts/build-workbuddy-connector.mjs'

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)))
const LAB = join(ROOT, '.tmp-dist-bundle')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log('  PASS  ' + label)
  } else {
    failures += 1
    console.log('  FAIL  ' + label + (detail === undefined ? '' : ' -> ' + detail))
  }
}

async function main() {
  rmSync(LAB, { recursive: true, force: true })
  try {
    // 1. analyzeAwesomeIndex reads nested metadata.category (not just top-level category)
    const sampleAwesome = [
      { name: 'dsh-memledger', version: '0.3.2', metadata: { category: 'memory', keywords: [] } },
      { name: 'dsh-auto-memory', version: '1.13.0', metadata: { category: 'memory', keywords: [] } },
      { name: 'dsh-other', version: '1.0.0', metadata: { category: 'tool', keywords: [] } },
    ]
    const parsedAwesome = analyzeAwesomeIndex(sampleAwesome, 'dsh-memledger')
    check(
      '1. probe-distribution reads metadata.category accurately (memoryCategoryCount=2)',
      parsedAwesome.listed === true &&
        parsedAwesome.memoryCategoryCount === 2 &&
        parsedAwesome.entryCategory === 'memory' &&
        parsedAwesome.entryKeywordsEmpty === true,
      JSON.stringify(parsedAwesome),
    )

    // 2. Claude Code distribution bundle contains NO bin/ directory or package.json.bin
    const built = buildClaudeBundle(LAB, { srcRoot: ROOT })
    const validated = validateClaudeBundleDir(LAB)
    check(
      '2. Claude plugin bundle builds without bin/ and passes strict validation',
      built.ok === true &&
        validated.ok === true &&
        !existsSync(join(LAB, 'bin')) &&
        existsSync(join(LAB, 'runners', 'memledger-mcp.js')) &&
        existsSync(join(LAB, 'runners', 'memledger-hook.js')),
      JSON.stringify({ built, validated }),
    )

    // 3. Rewritten .claude-plugin/plugin.json and hooks/hooks.json point to runners/
    const claudePlugin = JSON.parse(readFileSync(join(LAB, '.claude-plugin', 'plugin.json'), 'utf-8'))
    const hooksRaw = readFileSync(join(LAB, 'hooks', 'hooks.json'), 'utf-8')
    check(
      '3. bundled plugin.json and hooks.json reference runners/ instead of bin/',
      claudePlugin.mcpServers.memledger.args[0] === '${CLAUDE_PLUGIN_ROOT}/runners/memledger-mcp.js' &&
        hooksRaw.includes('${CLAUDE_PLUGIN_ROOT}/runners/memledger-hook.js') &&
        !hooksRaw.includes('/bin/'),
    )

    // 4. package.json.keywords keeps required discovery tags
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
    const kws = new Set(pkg.keywords || [])
    check(
      '4. package.json.keywords includes mcp, symbol-anchor, evidence-gate',
      kws.has('mcp') && kws.has('symbol-anchor') && kws.has('evidence-gate'),
    )

    // 5. engines.dsh supports 0.2.x and 0.3.0-rc.1 while bounding <0.4.0-0
    check(
      '5. engines.dsh includes 0.3.0 preview branch and excludes >=0.4.0',
      typeof pkg.engines?.dsh === 'string' &&
        pkg.engines.dsh.includes('0.3.0-alpha.1') &&
        pkg.engines.dsh.includes('<0.4.0-0'),
    )

    // 6. README badges only link verified 200 surfaces (no 404 dsh.so badge)
    const readmeZh = readFileSync(join(ROOT, 'README.md'), 'utf-8')
    const readmeEn = readFileSync(join(ROOT, 'README.en.md'), 'utf-8')
    check(
      '6. README badges include awesome-dsh-plugin & dshfind (Ginorva/memledger) without 404 dsh.so/broken awesome badge',
      readmeZh.includes('awesome-dsh-plugin.com/p/Ginorva/memledger/') &&
        readmeZh.includes('dshfind.com/api/badge/Ginorva/memledger') &&
        readmeZh.includes('img.shields.io/badge/Awesome%20DSH%20Plugin-listed-6d8cff') &&
        readmeEn.includes('img.shields.io/badge/Awesome%20DSH%20Plugin-listed-6d8cff') &&
        !readmeZh.includes('awesome-dsh-plugin.com/api/badge/') &&
        !readmeEn.includes('awesome-dsh-plugin.com/api/badge/') &&
        !readmeZh.includes('dsh.so/artifact/') &&
        readmeEn.includes('Ginorva/memledger'),
    )

    // 7. dsh-recall-rebuild integration adapter doc exists
    check(
      '7. dsh-recall-rebuild source adapter spec documented',
      existsSync(join(ROOT, 'docs', 'dsh-recall-rebuild-source.md')),
    )

    // 8. WorkBuddy Connector bundle builds and passes connector validation
    const wbOutDir = join(LAB, 'wb-connector')
    const wbBuilt = buildWorkBuddyConnector(wbOutDir, { srcRoot: ROOT })
    const wbVal = validateWorkBuddyConnectorDir(wbOutDir)
    check(
      '8. WorkBuddy connector package builds cleanly with connector-meta.json, mcp.json, icon.svg, and SKILL.md',
      wbBuilt.ok === true && wbVal.ok === true,
      JSON.stringify({ wbBuilt, wbVal }),
    )

    // 9. WorkBuddy personal-developer Skill package passes open-platform frontmatter parser rules
    const wbSkillOutDir = join(LAB, 'wb-skill')
    const wbSkillBuilt = buildWorkBuddySkill(wbSkillOutDir, { srcRoot: ROOT })
    const wbSkillVal = validateWorkBuddySkillDir(wbSkillOutDir)
    check(
      '9. WorkBuddy Skill package passes open.workbuddy.cn frontmatter & examples cap validation',
      wbSkillBuilt.ok === true && wbSkillVal.ok === true,
      JSON.stringify({ wbSkillBuilt, wbSkillVal }),
    )

    console.log(failures === 0 ? '\nALL DISTRIBUTION CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  } finally {
    rmSync(LAB, { recursive: true, force: true })
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
