# Weavex × Geniffy — Buildathon Implementation Plan (PS-05, Path 2)

**Target:** Studio1 Buildathon 2026, PS-05 Shared Memory for Coding Agents, Path 2 (Geniffy across coding agents).
**Baseline:** verified stabilization HEAD `8a58de8` (152 audit fixes, 878 tests). This plan is NEW Buildathon work.
**Golden rule:** built ON Geniffy (product memory layer) + built WITH Geniffy (agent connected over MCP); demo shows save → return → retrieve → continue across sessions/agents; one measured savings number vs memory-off.

## Verified Geniffy API (REST v1, docs last updated 2026-12-13; base https://api.geniffy.com/v1)

- Auth `Authorization: Bearer $GENIFFY_API_KEY` (env only, never persisted/logged). Space via `X-Geniffy-Space` header (≤128 chars `[A-Za-z0-9._@+-]`, starts alnum/`+`; created on first write; blank refused `bad_space`).
- `POST /memories` `{text,title,external_id,labels,said_at,session}` → 201 `{source}`. **external_id** (≤300, no newline, not `file:`-prefixed): same id → source UPDATED (only changed learned, removed taken back); labels ≤20 name/value.
- `POST /memories/batch` `{items:[≤100]}` → 202 `{results,added,failed}` (per-item).
- `GET /sources?external_id=` / `GET /sources/{id}?wait=N` (≤50s, holds open; status reading→learned/failed, facts, error). `DELETE /sources?external_id=` (source + memories only it taught). `DELETE /sources?label=k:v` (≤100, `more`).
- Recall: `POST /search` `{q,limit≤50,labels}` → `{memories,saved,lessons,episodes,intentions}` (fast, meaning+words, saved immediate). `POST /briefing` `{project,cue,budget_chars 500–40000,tool,session}` → `{briefing,now,due,lessons,episodes,last,memories,attempts,cursor}` (fast, no model; **attempts** = failed approaches + what worked). `POST /context` `{question,limit,with_sources}` (model picks, seconds). `POST /ask` `{question}` → `{answer,why,memories,clash}`.
- Correct/forget: `PATCH /memories/{id}` `{text}`; `DELETE /memories/{id}`; `DELETE /spaces/{space}` (whole project). Scoped teammate key: `POST /keys` `{space,name,expires_at,rpm}` (shown once).
- Errors: JSON `{error:{code,param,message,request_id}}`, `X-Request-ID` always; 429 `busy`+`Retry-After`; 409 `busy` concurrent same external_id (idempotent retry); 401 bad_key, 402 allowance_used, 403 wrong_key/out_of_scope, 404 not_found, 422 invalid_request/bad_space/bad_external_id/bad_labels, 502 memory_unavailable, 503 not_ready. Reads retry on network/408/429/5xx; adds retry only on never-reached/429 (external_id idempotent).
- Decision: use **REST via Node global fetch** (dependency-free, server-side, injectable fetch for mocks). SDK equivalent: npm `geniffy` (`new Geniffy()`, `client.space()`, `mem.memories.add`, `mem.sources.wait`, `mem.search`, `mem.briefing`). No custom embeddings/vector DB.

## Architecture (local graph = structural truth; Geniffy = semantic + memory)

New modules (disjoint scopes):
- `src/geniffy.mjs` — REST client: `createGeniffyClient({apiKey,space,baseUrl,fetchImpl,timeoutMs})`, `GeniffyError`, `isValidSpaceName`, `deriveSpaceName`. Retry/timeout/error-envelope; never logs key.
- `src/memory-representations.mjs` — `buildRepresentations(graph,{repoId,project})` → evidence-based records (repo overview, services, routes, important functions/classes, resources, tests). Grounded in signature/docstring/route metadata/edges; verified vs inferred; no full source; stable `external_id` + content hash + labels.
- `src/memory.mjs` — config/manifest via `store.getMeta/setMeta` (`memory_config`, `memory_manifest`; NO secrets); `setupMemory`, `memoryStatus`, `syncMemory` (incremental: new/changed/removed, batch, bounded wait, resume), `taskContext` (briefing+search → resolve external_ids vs graph → validate → expand → rank/dedup/bound), `recordMemory`/`recordHandover`, `checkFreshness`.
- `src/memory-cli.mjs` — `weavex memory <setup|status|sync|search|record|handover|briefing|forget>`; wired into `cli.mjs` (dispatch + KNOWN_FLAGS + usage).
- MCP tools (in `mcp.mjs`): `get_task_context`, `get_session_briefing`, `record_engineering_memory` (kind: decision|failed_approach|fix|risk|handover). Preserve all 14 existing tools.

Config/manifest live in `.weavex/` (gitignored). Key only in env `GENIFFY_API_KEY`. `.env.example` added; `.env` gitignored.

## Acceptance checklist (MVP stopping rule)

- [ ] Existing core (analyze/Explorer/Git Guard/history/MCP) works WITHOUT Geniffy (offline, unconfigured).
- [ ] Opt-in `memory setup` (explains egress, requires --yes, env key, space isolation, dry-run preview).
- [ ] `memory status` shows configured/enabled/space/key-present/record-count/last-sync/connectivity; never prints key.
- [ ] Evidence-based graph representations sync incrementally (external_id update, no duplicates on re-sync; removed entities deleted; manifest hashes; resume; bounded readiness wait, no hang).
- [ ] Natural-language task retrieves relevant records (search/briefing); paraphrase recall.
- [ ] Retrieved entities validated against current local graph (exists/currency; stale/needs-review).
- [ ] Record failed approach (with reason), verified fix (evidence), decision, handover (done/next/blocked).
- [ ] Fresh session/agent retrieves handover + briefing (attempts) and continues, avoiding recorded failed approach.
- [ ] MCP exposes workflow; protocol discovery + invocation verified (not just unit imports).
- [ ] Compact bounded responses; explicit truncation; no fabricated semantic-vector claim.
- [ ] Correct/forget supported (PATCH/DELETE memory; DELETE space; delete source by external_id).
- [ ] Tests: disabled/unconfigured/configured/unavailable; invalid/expired/revoked creds (no values printed); space isolation; representation generation; incremental+repeat sync; update/rename/remove; paraphrase recall; exact symbol lookup; deleted/changed ref resolution; truncation; MCP init/discovery/calls; no-graph/no-connection errors; offline compat; tarball install; clean repo without creds.
- [ ] Measured benchmark (baseline vs graph vs Geniffy vs combined): tool calls, files, response size, latency, recall relevance; tokens measured if model available else labeled estimate; honest limitations.
- [ ] Live cross-agent demo (save→return→retrieve→continue) if creds; else mocked + report live blocked.
- [ ] README/docs: inherited Relio vs new Buildathon; Geniffy data/privacy; setup/test/demo reproduction; CLI help.
- [ ] Builds, package verification, full suite pass; coherent signed commits pushed; no secrets staged.

## Checkpoints

1. feat(memory): Geniffy REST client + opt-in config/status (+ .env.example, .gitignore) + client/config tests.
2. feat(index): evidence-based representations + incremental sync + manifest + tests.
3. feat(memory): task-context recall/resolve/validate + record/handover + freshness + CLI memory subcommands + tests.
4. feat(mcp): task-context/briefing/record tools + protocol verification + tests.
5. test(memory): cross-session workflow + measured benchmark harness.
6. docs: README inherited-vs-new + Geniffy privacy + demo reproduction + handover update.
7. Final verification (suite/builds/package/flagship) + report.

Live verification depends on `GENIFFY_API_KEY` (not present in env at start → mocked/offline first; report live status honestly). Never message organizers without authorization. Never touch Relio/HackOdisha6.