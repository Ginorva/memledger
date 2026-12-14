# MemLedger (`dsh-memledger`)

![Repo map on the left, change ledger cards on the right, connected by a decision graph](preview.svg)

**Spatial Repo Map + Temporal Change Ledger** for AI coding across **DSH, Claude Code, Codex, Cursor, Windsurf, Cline, OpenCode, and Gemini CLI**.

- **AST Skeleton Repo Map (`ledger_map`)**: Locate module boundaries and export signatures without scanning entire repositories.
- **Symbol-Anchored Change Ledger (`ledger_check` / `ledger_add` / `ledger_search`)**: Index rationale by `file::symbol`, surface shelved decisions, detect duplicate repairs, and catch rollback or symbol-drift risks before editing.
- **Failure-to-Recall & Executable Contract Suites (`ledger_verify` / `ledger_suite`)**: Automatically recall historical fixes when tool commands fail and guard landed behavior with hash-frozen assertions.
- **DSH Read-Only Cockpit (`台账与地图`)**: Inspect effectiveness metrics, codebase skeleton & decision history, and contract score trends directly inside DSH.
- **v0.4.0 Hardening**: Supports DSH `0.3.0-rc.1`, MCP `2026-07-28`, write receipts (`pending.jsonl`), write-side & retrospective secret redaction, scope confinement, sidecar hash-chain replay, citation-backed adoption (`ledger_cite`), TIMR mismatch diagnostics, and a Freehand-style `descriptive` zero-workflow rule variant.
