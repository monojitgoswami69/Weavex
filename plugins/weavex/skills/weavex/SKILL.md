---
name: weavex
description: Use Weavex's local code-graph MCP tools whenever changing, refactoring, or reviewing code in a Weavex-initialized repository — always pull blast radius before a refactor, plan risky edits, trace requests for onboarding, and run verify_change before claiming a task done or committing.
---

# Weavex Architecture & Change-Safety Workflow

Weavex is a deterministic local code graph plus a Git Guard safety gate. Its MCP server (`weavex mcp serve`, bundled by this plugin) exposes graph queries and verification tools; it never writes source code. Make edits with your normal coding tools, then use Weavex to prove the change is safe.

Tool names: with this plugin the tools are `mcp__plugin_weavex_weavex__<tool>`; with a standalone Weavex MCP config they are `mcp__weavex__<tool>`. Below, tools are referred to by their base names.

## 1. Check & bootstrap repository state

1. Call `get_weavex_status` first to confirm `.weavex/project.weavex` is initialized and a graph snapshot exists.
2. If uninitialized: `initialize_weavex`, then `analyze_repository` (or ask the user to run `weavex init`).
3. Never trust stale data: after a pull, branch switch, or edits outside a watcher, call `analyze_repository` before relying on query results.

## 2. Before ANY refactor or shared-symbol edit — blast radius first

- Before modifying an exported function, route, response field, shared schema, or table, call `get_blast_radius` (`{ "symbol": ..., "depth": 4 }`, `scope: "production"` to exclude tests, `tests: true` to include them). Result paths are indices into the shared `pathRefs` table — resolve them before citing.
- Call `assess_change` for the quantified view: 0-100 `riskScore`, `verdict` (low/moderate/high/critical), and explainable `proofPaths` with per-hop provenance, confidence, and `file:line`.
- **Risky edit (verdict high/critical, hub symbol, cross-service spread)?** Call `plan_change` (`{ "symbol": ..., "intent": "<what you plan to change>" }`) and follow its ordered steps: blast radius, test gaps, compatibility shim for hubs, cross-service coordination, final verify.
- Inspect neighborhood detail with `get_node`, `get_dependencies`, `get_dependents`; find things with `search_symbols`; see the whole system with `get_service_map`.

## 3. Onboarding & debugging — trace requests

- Call `trace_request` (`{ "routeOrSymbol": "<route or handler>" }`) to follow frontend callers -> endpoint -> handlers -> downstream services/tables. Use it to understand an unfamiliar flow before touching it.
- `get_owners` (`{ "symbol": ... }` or `{ "file": ... }`) answers "who owns this and how hot is it?" — git authors, commit counts, churn level. Coordinate with owners on high-churn symbols.

## 4. After editing — verify before claiming done

1. Call `verify_change` on the current diff. Defaults: HEAD -> WORKTREE, `runTests: false` (fast gate + affected-test identification). Use `{ "staged": true }` for staged changes.
2. Read the verdict: `pass` (safeToCommit), `warn` (affected tests identified but not run — NOT verified), `fail` (breaking changes or failed tests).
3. On `warn`, re-run with `{ "runTests": true }` to execute the exact affected test commands before claiming success. On `fail`, fix or version the broken contract (`get_breaking_changes` has the findings with file:line), then re-verify.
4. `get_affected_tests` lists the statically linked tests and suggested commands for the diff; `get_worktree_changes` gives the full Change Intelligence report; `compare_revisions` / `get_worktree_changes({ "incoming": true })` cover historical and incoming comparisons.
5. **Before any commit**: delegate to the `weavex-verifier` subagent (this plugin) or run `verify_change` yourself, and require `pass`. The plugin's PreToolUse hook also runs `weavex check --strict` on `git commit` and blocks breaking changes — treat a blocked commit as a real finding, not an obstacle to bypass.

## 5. Evidence honesty

- `RESOLVED`/`EXTRACTED` edges with file:line citations are verified static evidence.
- `INFERRED`/`UNRESOLVED` links, dynamic dispatch, and untyped payloads are uncertain — state what static analysis could not verify instead of guessing runtime behavior.
- Risk scores and verdicts are grounded guidance, not formal proofs.

## 6. Optional engineering memory (Geniffy)

When memory is enabled (`GENIFFY_API_KEY` configured), `get_session_briefing` / `get_task_context` surface prior decisions and failed attempts; `match_skills` retrieves proven fixes when a command fails; `record_engineering_memory` / `record_session_handover` persist what you learned. These are opt-in — every local graph and verification tool works without them. Never put secrets in memory text.

## Plugin shortcuts

- `/weavex:weavex-risk <symbol>` — assess_change score/verdict/proof.
- `/weavex:weavex-review [--staged]` — verify_change on the diff.
- `/weavex:weavex-tests [--staged]` — affected tests + commands.
- `/weavex:weavex-trace <route>` — end-to-end request trace.
- `/weavex:weavex-why <symbol>` — full dossier (identity, callers, callees, owners, risk).
