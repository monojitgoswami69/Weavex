---
description: Verify the current diff with Weavex — breaking-change gate plus affected tests, returning pass/warn/fail and safeToCommit.
argument-hint: [--staged]
allowed-tools: mcp__plugin_weavex_weavex__verify_change, mcp__plugin_weavex_weavex__get_worktree_changes, mcp__plugin_weavex_weavex__get_breaking_changes, mcp__plugin_weavex_weavex__get_affected_tests, mcp__plugin_weavex_weavex__get_weavex_status, mcp__plugin_weavex_weavex__analyze_repository, mcp__weavex__verify_change, mcp__weavex__get_worktree_changes, mcp__weavex__get_breaking_changes, mcp__weavex__get_affected_tests, mcp__weavex__get_weavex_status, mcp__weavex__analyze_repository, Bash(weavex review:*), Bash(weavex check:*), Bash(git status:*), Bash(git diff:*), Read, Grep, Glob
---

# Weavex diff review (closed verify loop)

Arguments: `$ARGUMENTS` (optional `--staged`)

## Instructions

1. Call the Weavex MCP tool **`verify_change`**:
   - Default (review everything on disk vs HEAD): `{}` — defaults are `base: "HEAD"`, `target: "WORKTREE"`, `runTests: false`.
   - If the user passed `--staged`: `{ "staged": true }` (HEAD -> INDEX).
   - Other options: `base`/`target` (Git revisions), `testTimeoutMs` (1000-600000, default 120000), `budget_chars` (500-40000).
   - Tool name with this plugin: `mcp__plugin_weavex_weavex__verify_change`; standalone server: `mcp__weavex__verify_change`.
2. `runTests: false` is the fast, non-destructive default: it runs the deterministic breaking-change gate and *identifies* affected tests without executing them. If the verdict is `warn` because tests were identified but not run, offer to re-call `verify_change` with `{ "runTests": true }` (add `"staged": true` if reviewing staged changes) — this executes the affected test commands and can take minutes.
3. If Weavex reports no graph or stale data, call **`get_weavex_status`** and, when needed, **`analyze_repository`**, then retry. If uninitialized, tell the user to run `weavex init`.
4. For more detail on findings, call **`get_breaking_changes`** and **`get_worktree_changes`** (same `staged` flag).
5. CLI fallback only when no Weavex MCP server is connected: `weavex review --json` (add `--staged` / `--run` as appropriate).

## Present the results

- **Verdict**: `pass` / `warn` / `fail`, with `safeToCommit` (true only on `pass`) and `breakingCount`.
  - `fail` = breaking changes detected (CRITICAL/HIGH/MEDIUM) or executed tests failed.
  - `warn` = gate clean, but affected tests were identified and not executed.
  - `pass` = gate clean and either no statically linked tests are affected or the executed tests passed.
- **Findings**: each breaking finding with severity, contract detail, and `file:line` citations.
- **Affected tests**: `affectedTests.count`, the test files, and the suggested `commands`; whether they were `executed` and their `testResults` exit codes.
- **Recommendations**: relay the `recommendations` list.

## Rules

- Do **not** commit, push, or edit files from this command — it reports and recommends only.
- On `fail`: list what must change (fix the contract break or version it), suggest `plan_change` for risky fixes, and re-run `verify_change` after fixes until the verdict is `pass`.
- On `warn`: do not claim the change is verified; state plainly that affected tests were not run.
