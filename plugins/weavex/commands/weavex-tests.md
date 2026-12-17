---
description: List the exact tests affected by the current diff (Weavex static test linkage) and the commands to run them.
argument-hint: [--staged]
allowed-tools: mcp__plugin_weavex_weavex__get_affected_tests, mcp__plugin_weavex_weavex__verify_change, mcp__plugin_weavex_weavex__get_weavex_status, mcp__plugin_weavex_weavex__analyze_repository, mcp__weavex__get_affected_tests, mcp__weavex__verify_change, mcp__weavex__get_weavex_status, mcp__weavex__analyze_repository, Bash(weavex tests:*), Read, Grep, Glob
---

# Weavex affected tests

Arguments: `$ARGUMENTS` (optional `--staged`)

## Instructions

1. Call the Weavex MCP tool **`get_affected_tests`** with:
   - `{}` for the working tree (HEAD -> WORKTREE), or `{ "staged": true }` if the user passed `--staged` (HEAD -> INDEX).
   - Optional: `limit` (1-100, default 25) and `offset` for pagination — page through when `truncated` is true.
   - Tool name with this plugin: `mcp__plugin_weavex_weavex__get_affected_tests`; standalone server: `mcp__weavex__get_affected_tests`.
2. If Weavex reports no graph or stale data, call **`get_weavex_status`** and, when needed, **`analyze_repository`**, then retry. If uninitialized, tell the user to run `weavex init`.
3. CLI fallback only when no Weavex MCP server is connected: `weavex tests --json` (add `--staged` as appropriate).

## Present the results

- The affected test files (with paths) and the suggested test **commands**, grouped so the user can copy-run them.
- Note that linkage is static graph evidence: tests reached through dynamic dispatch or untyped payloads may be missing — this is not a coverage guarantee.
- Offer execution: either run the listed commands with the normal Bash permission flow, or call **`verify_change`** with `{ "runTests": true }` (plus `"staged": true` when reviewing staged changes) for the full gate + test verdict. Do not auto-run tests without the user's go-ahead.
- If nothing is affected, say so plainly and note that the breaking-change gate (`/weavex:weavex-review`) is still worth running before committing.
