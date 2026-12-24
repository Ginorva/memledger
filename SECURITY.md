# Security Model & Static-Scanner Notes

MemLedger is a **local-only** DSH / MCP plugin. It does not ship a backend, does not
upload telemetry, and only talks to the local filesystem (plus loopback HTTP routes
for its DSH read-only view).

## Subprocess use (`node:child_process`)

MemLedger exposes a few deliberate local capabilities:

1. **Read-only git history inspection** (`lib/scanner-git.js`, `lib/autopsy.js`,
   `lib/anchors.js`, `lib/review.js`)
   - The binary is always the literal string `git`.
   - Arguments are always passed as an **argv array** via `execFileSync` — never
     through `exec` / `execSync` and never through a shell (`shell: true` is not used).
   - `repoDir` is passed as the operand of `git -C` and is therefore a literal path,
     even when it contains quotes or shell metacharacters.
   - Revision strings read from ledger entries (`commit`) are validated by
     `isSafeGitRevision` before use: they must not start with `-`, must not contain
     whitespace or `:`, and are limited to `A-Za-z0-9._/@^~-` (≤128 chars).
   - Timeouts and output buffers are bounded; failures degrade to empty results rather
     than throwing into the host.
2. **Declarative contract test runner** (`lib/suite.js`)
   - Only runs the command a user or agent explicitly added to a workspace contract
     suite (`docs/验收/<program>.json`) via `ledger_suite action=run` / CLI.
   - Commands pass a shell-metacharacter denylist before spawning a fixed platform
     shell; stdout/stderr go to bounded temp files, with a timeout and process-tree kill.
   - The GUI route is read-only and cannot trigger test execution.

## Network use

- No outbound network calls exist in plugin runtime code.
- DSH Web routes bind to loopback only and reject non-loopback Host/Origin,
  cross-site requests and non-GET methods (`checkLoopbackRequest` in
  `lib/scope-fence.js`). `new URL(path, 'http://localhost')` is used only as a URL
  parser base, never to make a request.

## Filesystem & write boundaries

- Ledger state is plain Markdown/JSON in the workspace `docs/` folder or an explicitly
  configured external vault.
- Writes use atomic write + retry helpers; optional scope fences confine roots when
  configured via `MEMLEDGER_ALLOWED_ROOTS` / `.memledger.json`.

## Static scan warnings (dsh.so)

The heuristic scanner reports `execFileSync` / `spawn` warnings because git and the
contract test runner are legitimate capabilities of this tool. The Critical issue in
v0.6.3 (`execSync` with an interpolated repo path in `lib/scanner-git.js`) has been
removed in **v0.6.4**; that function now uses `execFileSync('git', [/* argv */])`.
Remaining warnings are reviewed under the controls above.
