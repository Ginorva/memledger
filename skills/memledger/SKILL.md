---
name: memledger
display_name: "MemLedger 记忆台账"
display_name_en: "MemLedger"
description: "Spatial repo map + temporal change ledger workflow for verifying prior decisions, avoiding regressions/reverts, and recording rationale with symbol-level anchors (`file::symbol`). Use before modifying unfamiliar or previously touched files and after landing significant fixes/decisions."
description_zh: "空间代码骨架地图与符号级变更台账：改前查重防倒车、失败自动召回、独立对抗复核与可执行契约验证。"
description_en: "Spatial repo map and symbol-level change ledger for pre-edit checks, failure recall, adversarial review, and contract verification."
version: "0.5.1"
author: "Ginorva"
examples_zh:
  - "修改 src/auth.js 前，先用 MemLedger 检查历史决策和防倒车记录"
  - "生成当前仓库的代码骨架地图，定位核心模块和导出符号"
  - "把这次缓存并发修复及报错信号记入 MemLedger 台账"
examples_en:
  - "Check MemLedger history and rollback risks before editing src/auth.js"
  - "Generate a compact AST skeleton map of this repository"
  - "Record this bug fix and its error signals into the MemLedger change ledger"
---

# MemLedger — Spatial Repo Map & Temporal Change Ledger

Follow the dual-loop workflow (**Repo Map for space, Change Ledger for time**). Call MemLedger tools **serially** (wait for one ledger tool call to finish before issuing the next).

## Workflow

1. **Locate (`ledger_map`)**: On first contact with a repo or after structural changes, read `docs/项目结构.md` or call `ledger_map` (use `scope` for a subdirectory/file) instead of scanning the entire repository blindly.
2. **Pre-check (`ledger_check`)**: Before modifying files that may carry prior decisions or fixes, call `ledger_check` with concrete `paths`.
   - Respect `evidenceGate.binding` and `authority: "operator"` boundaries — never silently override human vetoes (`搁置` / `已回退`).
   - Always check restart conditions on `shelved` entries and nearest symbol hints on `anchor-rotated` entries.
3. **Record (`ledger_add`)**: After landing a non-trivial fix, architectural decision, or shelving an unworkable approach, call `ledger_add`:
   - Always use symbol-level anchors (`path/to/file.js::symbolName`) — **never line numbers** (`file.js:42` is rejected).
   - Provide `signals` (error codes / signature phrases) on bug fixes so Failure-to-Recall surfaces them automatically on future failures.
   - Note: MCP agent channels cannot write `authority: "operator"`; human-level vetoes are recorded locally via `npx dsh-memledger add --operator`.
4. **Search (`ledger_search`)**: Query past rationale, errors (`signals`), or superseded history (`all: true`).
5. **Verify & Contracts (`ledger_verify` / `ledger_suite`)** *(available in `--mode=full`; `ledger_verify` also via `npx dsh-memledger verify`)*: Validate anchor survival (`anchors`), retrospective secrets (`secrets`), adversarial review (`review`), auto-eval (`eval`), and declarative contract suites before final delivery.

## CLI Fallback (Skill-only / WorkBuddy / Headless)

When MCP tools are not yet connected in the current session, execute the equivalent MemLedger CLI commands via Bash (`Node.js >= 20`):

- One-click local MCP + Hook setup for WorkBuddy: `npx dsh-memledger init --target workbuddy --scope project`
- Map / Pre-check / Search / Verify: `npx dsh-memledger map`, `npx dsh-memledger check --paths <file1,file2>`, `npx dsh-memledger search --query <text>`, `npx dsh-memledger verify`
