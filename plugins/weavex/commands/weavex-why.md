---
description: Build a Weavex dossier for a symbol — identity, callers, callees, ownership/churn, and risk-to-change.
argument-hint: <symbol>
allowed-tools: mcp__plugin_weavex_weavex__get_node, mcp__plugin_weavex_weavex__get_dependencies, mcp__plugin_weavex_weavex__get_dependents, mcp__plugin_weavex_weavex__get_owners, mcp__plugin_weavex_weavex__assess_change, mcp__plugin_weavex_weavex__search_symbols, mcp__plugin_weavex_weavex__get_weavex_status, mcp__plugin_weavex_weavex__analyze_repository, mcp__weavex__get_node, mcp__weavex__get_dependencies, mcp__weavex__get_dependents, mcp__weavex__get_owners, mcp__weavex__assess_change, mcp__weavex__search_symbols, mcp__weavex__get_weavex_status, mcp__weavex__analyze_repository, Bash(weavex why:*), Bash(weavex owners:*), Read, Grep, Glob
---

# Weavex symbol dossier ("why does this exist / who touches it?")

Target symbol: `$ARGUMENTS`

## Instructions

1. If `$ARGUMENTS` is empty, ask which symbol to profile.
2. Resolve the symbol: call **`get_node`** with `{ "id": "<symbol>" }` (accepts exact node ID, unique name, route path, or repo-relative file path). If not found or ambiguous, use **`search_symbols`** `{ "query": "<symbol>" }` and retry with the exact ID.
3. Assemble the dossier from these Weavex MCP tools (plugin-scoped names are `mcp__plugin_weavex_weavex__<tool>`; standalone server names are `mcp__weavex__<tool>`):
   - **`get_dependencies`** `{ "id": "<node-id>", "limit": 25 }` — outgoing edges (what it calls/uses).
   - **`get_dependents`** `{ "id": "<node-id>", "limit": 25 }` — incoming edges (who calls/consumes it). Page with `offset` when `truncated`.
   - **`get_owners`** `{ "symbol": "<node-id>" }` (or `{ "file": "<repo-relative-path>" }` for files) — git authors by commit count, total commits, last-modified, churn level (none/low/medium/high).
   - **`assess_change`** `{ "symbol": "<node-id>" }` — risk score, verdict, and proof paths for changing it.
4. If Weavex reports no graph or stale data, call **`get_weavex_status`** and, when needed, **`analyze_repository`**, then retry. If uninitialized, tell the user to run `weavex init`.
5. CLI fallback only when no Weavex MCP server is connected: `weavex why <symbol> --json` (single-command dossier) and `weavex owners <symbol> --json`.

## Present the dossier

- **Identity**: name, type, `file:line`, signature/params/return type when present, direct neighborhood counts.
- **Callers** (dependents) and **callees** (dependencies): top entries with `file:line`; note totals when truncated.
- **Ownership & churn**: top authors, commit count, last-modified, churn level — flag `high` churn as a coordination hotspot.
- **Risk-to-change**: `riskScore` + `verdict` (low/moderate/high/critical) and the top proof paths from `assess_change`.
- **Bottom line**: 2-3 sentences — what this symbol does, who relies on it, and how careful a change must be. Recommend `plan_change` before risky edits and `/weavex:weavex-review` after editing.
