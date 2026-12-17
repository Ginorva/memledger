# MemLedger (`dsh-memledger`)

![Repo map on the left, change ledger cards on the right, connected by a decision graph](preview.svg)

**Spatial Repo Map + Temporal Change Ledger** for AI coding across **DSH, Claude Code, Codex, WorkBuddy, Cursor, Windsurf, Cline, OpenCode, and Gemini CLI**.

- **AST Skeleton Repo Map (`ledger_map`)**: Locate module boundaries and export signatures without scanning entire repositories.
- **Symbol-Anchored Change Ledger (`ledger_check` / `ledger_add` / `ledger_search`)**: Index rationale by `file::symbol`, surface shelved decisions, detect duplicate repairs, and catch rollback or symbol-drift risks before editing.
- **Failure-to-Recall & Executable Contract Suites (`ledger_verify` / `ledger_suite`)**: Automatically recall historical fixes when tool commands fail and guard landed behavior with hash-frozen assertions.
- **DSH Read-Only Cockpit (`台账与地图`)**: Inspect effectiveness metrics, codebase skeleton & decision history, and contract score trends directly inside DSH.
- **v0.5.0 Zero-Human Automation & Security Hardening**: Supports DSH `0.3.0-rc.1`, MCP `2026-07-28`, machine-verified sidecars, deterministic patrol, configurable uncovered high-risk adversarial subagent review, outcome-driven online ML + shadow eval, external Vault storage, `.gitignore`/`.git/info/exclude` hygiene templates, private-network/cloud secret redaction & scanning, AES-256-GCM encrypted backup/restore, and the Freehand-style `descriptive` rule variant.
