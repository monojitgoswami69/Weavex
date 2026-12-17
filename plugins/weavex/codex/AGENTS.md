# Weavex workflow (Codex)

> Copy or append this snippet into your repository's `AGENTS.md`. It assumes the Weavex
> MCP server is configured (see `codex/config.toml` in the plugin) and the repo is
> initialized (`weavex init`). Tool names below are the Weavex MCP server's own names.

## Weavex: local code graph + change-safety gate

This repository uses Weavex (`weavex mcp serve`) for deterministic architecture
intelligence. Follow this workflow for every non-trivial change:

1. **Bootstrap**: call `get_weavex_status` first. If uninitialized, call
   `initialize_weavex` then `analyze_repository` (or run `weavex init`). After pulls,
   branch switches, or external edits, re-run `analyze_repository` before trusting results.
2. **Before refactoring or editing any shared symbol** (exported function, route, response
   field, schema, table): call `get_blast_radius` (`symbol`, optional `depth` 1-10,
   `scope: "production"`, `tests: true/false`) and `assess_change` (`symbol`) for the
   0-100 risk score, verdict (low/moderate/high/critical), and proof paths with file:line.
3. **Risky edits** (verdict high/critical, hub symbols, cross-service impact): call
   `plan_change` (`symbol`, `intent`) and follow its ordered steps — test gaps,
   compatibility shims, cross-service coordination, final verify.
4. **Onboarding / unfamiliar flows**: call `trace_request` (`routeOrSymbol`) for the
   frontend -> endpoint -> handler -> service/table chain; `get_owners` (`symbol` or
   `file`) for git ownership and churn. Explore with `search_symbols`, `get_node`,
   `get_dependencies`, `get_dependents`, `get_service_map`.
5. **After editing, before claiming done**: call `verify_change` (defaults HEAD ->
   WORKTREE; `staged: true` for staged changes). Verdicts: `pass` (safeToCommit), `warn`
   (affected tests identified but not run — re-call with `runTests: true`), `fail`
   (breaking changes or failed tests — fix, then re-verify). `get_affected_tests` lists
   the exact affected tests and commands; `get_breaking_changes` / `get_worktree_changes`
   give finding detail with citations.
6. **Before committing**: require a `pass` verdict from `verify_change` on the current
   diff. The CLI gate is `weavex check --strict` (non-zero exit = breaking changes).
   For a hard git-level gate run `weavex guard install --strict`.

Rules: Weavex MCP tools never write source code — edit with your normal tools, then verify.
Treat `RESOLVED`/`EXTRACTED` edges as static evidence and `INFERRED`/`possible` paths as
uncertain; state what static analysis could not verify. Risk verdicts are grounded
guidance, not formal proofs. Optional Geniffy memory tools (`get_task_context`,
`match_skills`, `record_engineering_memory`, ...) work only when memory is configured;
never store secrets in them.
