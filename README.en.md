# MemLedger (`dsh-memledger`)

[![npm version](https://img.shields.io/npm/v/dsh-memledger)](https://www.npmjs.com/package/dsh-memledger)
[![Awesome DSH Plugin listed](https://img.shields.io/badge/Awesome%20DSH%20Plugin-listed-6d8cff)](https://awesome-dsh-plugin.com/p/Ginorva/memledger/)
[![dshfind](https://dshfind.com/api/badge/Ginorva/memledger)](https://dshfind.com/api/card/Ginorva/memledger?lang=en)

**[中文](README.md)** | **[English](README.en.md)** | **[GitHub](https://github.com/Ginorva/memledger)** | **[Gitee Mirror](https://gitee.com/ginorva/mem-ledger)** | **[npm](https://www.npmjs.com/package/dsh-memledger)**

> **Get faster, more accurate answers on every coding prompt — without reverting past fixes.**  
> A spatial map for code, a temporal ledger for decisions. Zero-dependency engineering memory & **regression safety belt** for AI coding (Node.js `>= 20`). Designed to **complement** general-purpose memory plugins (like Mnemon, Auto-Memory, or Prime Memory) rather than replace them — all state stays as plain Markdown / JSON inside your repository's `docs/` folder (or an isolated external vault) and shares seamlessly across **Claude Code, Codex, DSH, WorkBuddy, Cursor, Windsurf, Cline, OpenCode, and Gemini CLI**.

| Your Existing Memory Plugin | **What MemLedger Adds** |
|---|---|
| Remembers user preferences & past conversations | Remembers **why a `file::symbol` changed & which ideas were rejected** |
| Semantic note recall across sessions | Pre-edit regression checks + post-edit executable contract suites |
| Relies on LLM summaries that drift from code | Symbol-anchor freshness, failure-to-recall & auditable incident receipts |

---

## Tired of your AI reverting last week's fix?

Don't take "Recall 100%" or estimated token savings on faith. Run one read-only command in any Git repo (30 seconds, zero writes, zero dependencies):

```bash
npx dsh-memledger autopsy
```

It reads **your own git history** and surfaces the 3 places most likely to break again: repeatedly patched hotspot files, past `revert` / `hotfix` regressions, and high-churn files missing nearby tests.

Once enabled, MemLedger proves its value with **auditable incident receipts** (`npx dsh-memledger receipts`) instead of vanity scores:

```text
🧾 Last 7 days incident receipt: 4 real interceptions (rollback-guard 2 / failure-recall 1 / contract-catch 1 / duplicate-block 0)
  - [rollback-guard] CL-20261214-155 · lib/ledger-manager.js — matched repeated-repair
  - [failure-recall] CL-20261222-173 · lib/atomic-write.js — surfaced EPERM stale-lock fix
  - [contract-catch] C-057 · mem-ledger — exit code 1 (expected 0)
```

<details>
<summary>Full capabilities & architecture (v0.6.x)</summary>

- **Spatial Repo Map**: Compact AST export signatures so fresh sessions stop blind full-repo scans.
- **Symbol-Level Change Ledger**: `file::symbol` decision index checking duplicate fixes, anchor drift, and rollback risks before edits.
- **Failure-to-Recall & Contract Suites**: Surfaces historical fixes on tool failures; reports `routing / adherence / scope` sub-scores and effective constraint count.
- **v0.6.0 Hardening**: Atomic writes + Windows `EPERM` lock hardening, win32 path-case identity, local calendar day & code-point truncation, read-side encoding normalization, true `asOf` temporal filtering, bidirectional supersession, real `git commit`/branch capture, kernel `scope-fence`, loopback route guards, unified managed-block boundary, two-phase idempotency, 14-day reversible retirement, append-only approval log, post-compaction re-anchoring & live-lock guard.
- **v0.5.0 / v0.4.0 Foundation**: Machine-verified sidecars, `patrol`, `review --subagent`, online ML + shadow arm `eval`, external Vaults, secret redaction/rescan, AES-256-GCM export, MCP `2026-07-28`, DSH `0.3.x`, and **WorkBuddy** bundles.

</details>

---

## 👀 Screenshots & CLI Preview

> Rendered directly from the plugin's real DSH client view (`lib/client.js`) and CLI output format using sanitized sample data. The DSH Web UI is currently in Chinese.

![MemLedger DSH view: Spatial Repo Map & Temporal Change Ledger](docs/assets/skeleton-and-ledger.png)

| Effectiveness Overview (Score Ring · SNR · Ranking Model) | Contract Suites (Weight-5 Regression Guards · Drift & Debt) |
| :---: | :---: |
| ![MemLedger Effectiveness Overview](docs/assets/dashboard.png) | ![MemLedger Contract Suites](docs/assets/contract-suites.png) |

![MemLedger CLI autopsy and incident receipts](docs/assets/cli-autopsy-receipts-en.png)

---

## 🚀 Install by Platform

> Requirement: **Node.js >= 20**. Pick the setup matching your tool — all platforms read and write the same repository-local ledger.

### 1. Claude Code

**Option A: Plugin Marketplace (Recommended — installs MCP + Failure-to-Recall Hook + Skill)**
```bash
# GitHub
claude plugin marketplace add Ginorva/memledger
claude plugin install memledger@memledger-marketplace

# Gitee mirror
claude plugin marketplace add https://gitee.com/ginorva/mem-ledger.git
claude plugin install memledger@memledger-marketplace
```

**Option B: CLI Setup**
```bash
# Project scope (.mcp.json, .claude/settings.json, CLAUDE.md)
npx dsh-memledger init --target claude --scope project

# Or user scope (resolves active repo automatically)
npx dsh-memledger init --target claude --scope user
```

---

### 2. OpenAI Codex

**Option A: Plugin Marketplace**
```bash
# GitHub
codex plugin marketplace add https://github.com/Ginorva/memledger.git

# Gitee mirror
codex plugin marketplace add https://gitee.com/ginorva/mem-ledger.git
```

**Option B: CLI Setup (`.codex/config.toml` + `AGENTS.md`)**
```bash
# Project scope
npx dsh-memledger init --target codex --scope project

# Or user scope (~/.codex/config.toml + ~/.codex/AGENTS.md)
npx dsh-memledger init --target codex --scope user
```

---

### 3. DeepSeek Harness (DSH)

Search `dsh-memledger` in DSH's **Plugin Manager** and install in one click.

In addition to registering agent tools, failure-to-recall hooks, and conditional workspace rules, the DSH plugin provides a read-only visual view (labeled **台账与地图** / Ledger & Map, automatically mounted via DSH's client extension slot):
- **📊 Effectiveness**: Tool calls, decision capture, and risk interception metrics;
- **🗺 Skeleton & Ledger**: Repo map symbols and searchable decision history;
- **🧪 Contract Scores**: Declarative contract suites, score trends, and coverage status (read-only by design).

---

### 4. Cursor

Writes `.cursor/mcp.json` and `.cursor/rules/memledger.mdc`:
```bash
npx dsh-memledger init --target cursor --scope project
```
Or configure `.cursor/mcp.json` manually:
```json
{
  "mcpServers": {
    "memledger": {
      "command": "npx",
      "args": ["-y", "--package=dsh-memledger", "memledger-mcp", "--platform=cursor", "--mode=core"]
    }
  }
}
```

---

### 5. Windsurf

Configures Windsurf MCP (`~/.codeium/windsurf/mcp_config.json`) and `.windsurf/rules/memledger.md`:
```bash
npx dsh-memledger init --target windsurf --scope user
```

---

### 6. Cline

Configures `.cline/mcp_settings.json` and `.clinerules/memledger.md`:
```bash
npx dsh-memledger init --target cline --scope project
```

---

### 7. OpenCode

Registers a local MCP entry in `opencode.json` and updates `AGENTS.md`:
```bash
npx dsh-memledger init --target opencode --scope project
```

---

### 8. Gemini CLI

Configures `.gemini/settings.json` and `GEMINI.md`:
```bash
npx dsh-memledger init --target gemini --scope project
```

---

### 9. WorkBuddy

Configures `.workbuddy/mcp.json`, `PostToolUse` / `PostToolUseFailure` hooks (`.workbuddy/settings.json`), `.workbuddy/skills/memledger/SKILL.md`, and rules (`AGENTS.md` / `CODEBUDDY.md` for project scope, `~/.workbuddy/rules/memledger.md` for user scope):
```bash
# Project scope
npx dsh-memledger init --target workbuddy --scope project

# Or user scope (~/.workbuddy/)
npx dsh-memledger init --target workbuddy --scope user
```
> On WorkBuddy Desktop, click **Trust** once on the `memledger` connector in Plugins / MCP Servers after initial setup. You can also run `npm run build:workbuddy-connector` to generate a WorkBuddy Connector Marketplace package (`dist/workbuddy-connector/`).

<details>
<summary>💡 Tip: Multi-platform setup & status check</summary>

- Combine multiple targets or configure all 8 external platforms at once:
  ```bash
  npx dsh-memledger init --target cursor,opencode,gemini,workbuddy --scope project
  npx dsh-memledger init --target all --scope project
  ```
- When `init` runs from an ephemeral `npx` cache, it automatically writes a durable `npx -y --package=dsh-memledger` command (or pass `--npx` explicitly) so MCP configs never break on cache cleanup.
- Inspect workspace and platform readiness:
  ```bash
  npx dsh-memledger doctor
  ```
- Installing globally (`npm i -g dsh-memledger`) exposes `memledger`, `memledger-mcp`, and `memledger-hook` directly.

</details>

---

## 🤖 Tools, Modes & Verdicts

### Core & Extended Tools

| Tool | Modes | When | Purpose |
|---|---|---|---|
| `ledger_map` | `core` / `readonly` / `full` | Exploring / after structural edits | Generate or query (`scope`) the AST skeleton map |
| `ledger_check` | `core` / `readonly` / `full` | Before editing files | Detect duplicate fixes, shelved approaches, symbol drift, and rollback risk |
| `ledger_search` | `core` / `readonly` / `full` | Investigating history or errors | Search rationale by keyword, error `signals`, or anchor |
| `ledger_add` | `core` / `full` | After landing, shelving, or reverting | Append a decision record (`file::symbol` anchors only; no line numbers) |
| `ledger_verify` | `readonly` / `full` | Before delivery | Check anchor survival, requirement links, and contract integrity (also via `npx dsh-memledger verify`) |
| `ledger_requirement` | `full` (DSH default) | Multi-change or cross-repo requests | Track structured requirements |
| `ledger_suite` | `full` (DSH default) | After edits / before delivery | Manage and run declarative contract assertions |
| `ledger_bootstrap` | `full` (DSH default) | Onboarding existing repos | Generate an initial ledger from Git history or Markdown docs |

### MCP Mode Pruning

Keep initial prompt overhead small by choosing what `memledger-mcp` exposes via `--mode`:

| Mode | Tools Exposed | Best For |
|---|---|---|
| `--mode=core` *(default)* | `ledger_map`, `ledger_check`, `ledger_search`, `ledger_add` | Daily coding & decision capture |
| `--mode=readonly` | `ledger_map`, `ledger_check`, `ledger_search`, `ledger_verify` | Read-only code reviews & audits |
| `--mode=full` | All 8 tools | Full requirement & contract lifecycle |

### `ledger_check` Verdicts

| Verdict | Meaning | Recommended Action |
|---|---|---|
| `rollback-risk` | 🔴 File from a landed fix is missing | Stop and inspect to avoid reintroducing a regression |
| `anchor-rotated` | 🟠 File exists, but target symbol was renamed or removed | Check nearest symbol hint before assuming `already-done` |
| `repeated-repair` | 🟡 Symbol has been repaired multiple times | Read prior rationale before patching again |
| `shelved` | ⚠️ Approach was previously shelved or rejected | Check restart conditions before proceeding |
| `already-done` | 🟢 Landed logic and symbol anchor are intact | Reuse existing implementation |
| `unrecorded` | ⚪ No prior records | Safe to proceed; record afterward if significant |
| `foreign-anchor` | ⚪ Points to a linked external repo in `.memledger.json` | Inspect the linked repository |

---

## 🛡️ Authority Boundaries & Multi-Repo Config

- **Operator Protection**: Records distinguish `operator`, `agent`, and `tool` authority. MCP agent channels cannot write or supersede `operator` vetoes; record human-level constraints via local CLI (at least 2 `--keywords` required):
  ```bash
  npx dsh-memledger add --operator --title "Avoid approach X" --type 决策 --status 搁置 --anchor "src/auth.js::verifyToken" --why "Introduces race condition under load" --keywords "concurrency,race-condition"
  ```
- **Multi-Repo Search**: Add `.memledger.json` (also backward-compatible with `.dsh/memledger.json`) at the workspace root to search across sibling repositories:
  ```json
  {
    "ledgers": [
      { "path": "../core/docs/变更台账.md", "label": "core" }
    ]
  }
  ```

<details>
<summary>📐 Expand: Ledger Entry Fields & CLI Reference</summary>

### Ledger Entry Fields (`docs/变更台账.md`, append-only)
- **Date / Type / Status**: Timestamp, category, and lifecycle state
- **Repo / Requirement**: Repository label and optional `RQ-YYYYMMDD-NN` ID
- **Background / Change / Why / Tradeoff**: Context, actual change, rationale, or restart condition
- **Anchor**: `file::symbol` (line numbers disallowed)
- **Signals / Keywords**: Error signatures for Failure-to-Recall and search tags

### CLI Commands
```bash
npx dsh-memledger init      --target <platform|all> [--scope project|user] [--mode core|readonly|full] [--npx] [--gitignore|--git-exclude]
npx dsh-memledger doctor    [--root <dir>]
npx dsh-memledger check     --paths <file1,file2> [--query <text>]
npx dsh-memledger map       [--scope <dir>]
npx dsh-memledger search    [--query <text>] [--detail] [--all]
npx dsh-memledger add       --title <t> --type <tp> --status <st> --anchor <a> --why <w> --keywords <k1,k2> [--operator]
npx dsh-memledger verify    [--secrets|--patrol|--probe|--review|--eval] [--apply] [--root <dir>]
npx dsh-memledger patrol    [--apply] [--probes] [--root <dir>]
npx dsh-memledger review    [<CL-id>|--pending] [--packet] [--subagent] [--runner auto|claude|codex|command|none] [--high-risk] [--uncovered-only] [--all]
npx dsh-memledger eval      [--root <dir>] [--json]
npx dsh-memledger security  [--external|--local] [--storage-root <dir>] [--migrate] [--gitignore|--git-exclude] [--ignore-ledger] [--template] [--private-net] [--strict-secret]
npx dsh-memledger export    [--out <file.enc>] [--passphrase <p>]
npx dsh-memledger import    --in <file.enc> [--passphrase <p>] [--force] [--dry-run]
```

</details>

---

## 🛠️ Local Development

```bash
git clone https://github.com/Ginorva/memledger.git && cd memledger
# Or Gitee mirror: git clone https://gitee.com/ginorva/mem-ledger.git && cd mem-ledger
npm test
```

---

## 🏛️ Acknowledgments

- **[Aider](https://github.com/paul-gauthier/aider)**: Compact AST Repo Map concept
- **[Mem0](https://github.com/mem0ai/mem0) & ADR**: Negative Memory & Architecture Decision Records
- **[DeepSeek Harness](https://github.com/deepseek-ai)**: Plugin ecosystem & tool contracts

---

## 📄 License

MIT License © 2026 Ginorva / MemLedger Contributors
