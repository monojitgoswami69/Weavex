---
description: Quantify the risk of changing a symbol with Weavex — 0-100 score, verdict, and explainable proof paths.
argument-hint: <symbol>
allowed-tools: mcp__plugin_weavex_weavex__assess_change, mcp__plugin_weavex_weavex__search_symbols, mcp__plugin_weavex_weavex__get_weavex_status, mcp__plugin_weavex_weavex__analyze_repository, mcp__weavex__assess_change, mcp__weavex__search_symbols, mcp__weavex__get_weavex_status, mcp__weavex__analyze_repository, Bash(weavex risk:*), Bash(weavex status:*), Read, Grep, Glob
---

# Weavex change-risk assessment

Target symbol: `$ARGUMENTS`

## Instructions

1. If `$ARGUMENTS` is empty, ask the user which symbol (function, class, route, table, or file) to assess. Do not guess.
2. Call the Weavex MCP tool **`assess_change`** with:
   ```json
   { "symbol": "<symbol>" }
   ```
   Optional arguments: `depth` (1-10, default 4), `scope` (`"all"` or `"production"`), `proofLimit` (1-25, default 8), `revision` (defaults to WORKTREE).
   - With this plugin the tool is named `mcp__plugin_weavex_weavex__assess_change`; if Weavex was configured standalone (e.g. `weavex mcp install`), it is `mcp__weavex__assess_change`. Use whichever is available.
3. If the symbol is not found or is ambiguous, call **`search_symbols`** with `{ "query": "<symbol>" }`, pick the exact node ID from the results (or show the candidates to the user), and retry `assess_change` with that ID.
4. If Weavex reports no graph or a stale snapshot, call **`get_weavex_status`**; when a re-analysis is needed call **`analyze_repository`** (no arguments, or `{ "mode": "auto" }`), then retry. If Weavex is not initialized, tell the user to run `weavex init` in the repository.
5. CLI fallback only when no Weavex MCP server is connected: `weavex risk <symbol> --json`.

## Present the results

- **Score and verdict**: `riskScore` (0-100) and `verdict` — `low` (<20), `moderate` (20-44), `high` (45-69), `critical` (>=70). State `reviewRequired` (true when score >= 45).
- **Why**: the main drivers from `factors`/counts — `blastTotal` (impacted symbols), `crossService` (paths crossing service boundaries), `untestedAffected` (impacted production symbols without linked tests), `possiblePaths` (inferred-only edges).
- **Proof**: up to 5 entries from `proofPaths`, each as `consumer` at `file:line`, hop count, and `confidence`. Cite the per-hop evidence (`path[].file:line`) where it matters.
- **Recommendations**: relay the `recommendations` list.
- **Next step**: for `high`/`critical`, recommend calling `plan_change` (`{ "symbol": ..., "intent": ... }`) before editing, and `/weavex:weavex-review` after editing.

Be honest about limits: this is guidance grounded in the deterministic graph, not a formal proof. Edges marked `possible`/`INFERRED` are uncertain; say what static analysis could not verify instead of guessing runtime behavior.
