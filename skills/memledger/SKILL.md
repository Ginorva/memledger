---
name: memledger
description: Spatial repo map + temporal change ledger workflow for verifying prior decisions, avoiding regressions/reverts, and recording rationale with symbol-level anchors (`file::symbol`). Use before modifying unfamiliar or previously touched files and after landing significant fixes/decisions.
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
5. **Verify & Contracts (`ledger_verify` / `ledger_suite`)** *(available in `--mode=full`; `ledger_verify` also via `npx dsh-memledger verify`)*: Validate anchor survival and run declarative contract suites before final delivery.
