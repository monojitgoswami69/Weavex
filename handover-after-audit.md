# Weavex Buildathon Handover

**Prepared:** 15 December 2026  
**Purpose:** Transfer all project context, decisions, constraints, research and next-step requirements from the Relio/Weavex planning conversation to the agent continuing work in the Weavex repository.

> This is a working handover compiled from the conversation. Treat reported repository hashes, test totals and audit-cycle details as historical status reported in that conversation, not as a fresh inspection of the checkout. Verify the current Git state, audit ledger and code before acting. No credentials or API keys belong in this document.

---

## Implementation report (verified · 15 December 2026)

> This section records what was **actually built, tested, committed and pushed**, verified against the checkout. The planning/history sections below (1–16) are preserved unchanged. Status labels: **[V]** implemented and verified (offline/mocked **and live** against the real Geniffy API on 15 Dec 2026) · **[D]** deferred · **[B]** blocked. Live verification used a real `pro`-trial key read only from `GENIFFY_API_KEY` (env), throwaway spaces with synthetic data, all erased afterwards; the key was never written to the repo or printed.

### A. Repository state and commits

- Checkout: `/Users/monojitgoswami/projects/Weavex` (capital W). Branch `main`. Remote `origin` = `git@github.com:monojitgoswami69/Weavex.git`.
- Base commit (start of this work): **`8a58de8`** (local == remote at start; working tree clean except the untracked planning handover).
- Implementation checkpoint **CP1**: **`e95e2ac`** — `feat(memory): opt-in Geniffy engineering-memory integration (Buildathon PS-05)`. GPG-signed (`%G?` = `G`, key `D023D725C2957D50`). 21 files, +3006/−10.
- Documentation checkpoint **CP2**: **`fa8a5a7`** — `docs: verified Buildathon implementation report`. GPG-signed (`G`).
- Live-fix checkpoint **CP3**: **`27f6d70`** — `fix(memory): live Geniffy API compatibility + live smoke test`. GPG-signed (`G`). Live-verified against the real API; 7 files.
- Documentation checkpoint **CP4**: **`9501453`** — `docs: record CP2/CP3 hashes and live-verification push status`. GPG-signed (`G`).
- Re-audit checkpoint **CP5**: **`cf1d3c0`** — `fix(memory): from-scratch re-audit — 9 defects fixed + 12 regression tests`. GPG-signed (`G`). 7 files.
- Deeper-integration checkpoint **CP6**: **`a21590a`** — `feat(memory): Geniffy skills/sessions/correct loop — proven fixes return on the same error (PS-05 depth)`. 8 files, 22 tests. GPG-signed (`G`).
- Documentation checkpoint **CP7**: records the CP6 hash + push status. GPG-signed (`G`).
- Guard-block-memory checkpoint **CP8**: Git Guard block reasons auto-recorded to shared memory + surfaced in agent briefings (see J4) — `recordGuardBlock`/`listGuardBlocks`, `check` auto-record trigger, `weavex memory blocks`, `record` why/instead + 10 tests (hash in `git log` / final response). GPG-signed (`G`).
- Documentation checkpoint **CP9**: records the CP8 hash + push status. GPG-signed (`G`).
- Push status: CP1–CP9 pushed and verified (`origin/main` == `cf1d3c0` at CP5, `a21590a` at CP6). Relio (`HackOdisha6`) was **never touched**; no npm publish, no deploy, no force-push. The live key was read only from env (a `600` file outside the repo, deleted after testing) and never committed; all throwaway live spaces were erased.

### B. What was built (file map) [V]

| Concern | File | Status |
|---|---|---|
| Geniffy REST client (dependency-free `fetch`) | `src/geniffy.mjs` | [V] mocked · [L] live |
| Graph → evidence-based memory representations | `src/memory-representations.mjs` | [V] |
| Opt-in config, incremental sync, recall+validation, record/handover/forget | `src/memory.mjs` | [V] mocked · [L] live |
| `weavex memory` CLI | `src/memory-cli.mjs`, wired in `src/cli.mjs` | [V] |
| 4 MCP workflow tools (18 tools total) | `src/mcp.mjs` | [V] |
| Measured 4-arm benchmark | `benchmarks/scripts/benchmark-memory.mjs` (`npm run benchmark:memory`) | [V] mock · [L] live recall |
| Cross-session demo | `scripts/demo-memory.mjs` (`npm run demo:memory`) | [V] mock · [L] live |
| Env template / ignore | `.env.example` (tracked), `.gitignore` (+`.env`, `.env.local`) | [V] |
| Tests (8 new files, 69 tests) | `test/memory-{geniffy,representations,sync,recall,cli,mcp,workflow,benchmark}.test.mjs` | [V] |
| Plan + acceptance checklist | `docs/engineering/buildathon-plan.md` | [V] |
| README Geniffy section + disclosure | `README.md` | [V] |

### C. Architecture and data flow (local graph vs Geniffy)

Weavex remains the **deterministic source of truth**: local `.weavex/project.weavex` SQLite graph + Git history. Geniffy manages **semantic indexing/recall** — Weavex builds **no custom embeddings or vector store** (rejected: duplicate effort, Geniffy already provides meaning+word recall, saved memories, lessons, attempts). Chat UI / AI enrichment stay **removed** (external agents do the reasoning; Weavex supplies grounded structure + memory). The feature is **opt-in** because it egresses data to a hosted service and requires a key.

```
weavex sync ──► local SQLite graph (WORKTREE)            [deterministic, offline]
                     │
        buildRepresentations (grounded, hashed)
                     ▼
   weavex memory sync ──► Geniffy POST /memories/batch   [opt-in, key from env]
        (incremental: external_id + content hash; batch ≤100; delete removed; resume)
                     │
   agent task ──► get_task_context / weavex memory search
                     │   Geniffy POST /briefing + /search (semantic recall)
                     ▼
        resolve recall ──► current graph nodes (currency: current/stale/missing)
                     + 1-hop relationships + recorded failed approaches
                     ▼
        compact bounded context ──► coding agent continues
   record_engineering_memory / record_session_handover ──► Geniffy (save for next session)
```

### D. Geniffy API actually implemented

REST base `https://api.geniffy.com/v1`; auth `Authorization: Bearer $GENIFFY_API_KEY`; space via `X-Geniffy-Space`. Docs consulted: official Geniffy docs (updated 13 Dec 2026) — <https://geniffy.com> (keys: <https://geniffy.com/app/keys>). **Dependency-free REST via Node global `fetch`** was chosen over the `geniffy` npm/PyPI SDKs to keep Weavex dependency-free (documented decision).

- **Used in the core workflow** [V] mocked · [L] live: `POST /memories/batch` (≤100 items), `POST /memories` (single record/handover, and whole sessions with `messages`+`session`+`session_meta`), `GET /sources/{id}?wait=N` (≤50s, learning status), `DELETE /sources?external_id=` (removed entities), `DELETE /sources?label=k:v` (forget project), `DELETE /spaces/{space}` (forget whole space), `POST /search`, `POST /briefing`, `GET /usage` (status probe). **Skills loop (J3)**: `POST /skills/match`, `GET /skills`, `GET /attempts`, `POST /skills/{id}/check`, `POST /skills/{id}/outcome`, `GET /sessions`, `GET /sessions/{id}`, `PATCH /memories/{id}` (correct). **Git Guard blocks (J4)** reuse `POST /memories` (verified `failed_approach` with why/instead/guard labels) + `POST /briefing` (surfaced as prior attempts) — no new endpoints.
- **Available in the client, not yet surfaced in CLI/MCP core flow** [D]: `POST /context`, `POST /ask` (model-call "written answers"; external agents reason instead), `DELETE /memories/{id}`, `POST /keys` (scoped teammate key), `GET /sources?external_id=`.
- Error handling [V]: JSON `{error:{code,param,message,request_id}}`, `X-Request-ID`; reads retry on network/408/429/5xx; idempotent adds retry on 429/409/5xx (same `external_id` updates); non-idempotent adds do not retry 5xx; `AbortController` timeout; **key never carried in errors/logs**.
- **Live-verified [V]** (15 Dec 2026, real `pro` trial key via env; throwaway spaces erased after): learning ~5 s/source; `POST /memories`→201 `{source:{id,status:'reading'}}`; `GET /sources/{id}?wait`→`learned`; `POST /memories/batch`→202 `{results:[{index,source}],added,failed}`; `POST /search`→`{memories,counts,total,next,saved,lessons,episodes,intentions}`; `POST /briefing`→`{project,briefing,now,due,lessons,episodes,last,unread,memories,attempts,cursor}`; `DELETE /spaces/{space}`→`{erased:true,sources_removed:N}`; invalid key→401 `bad_key` with **no key leak**.
- **Live-vs-mock differences found and fixed** (commit CP3): (1) recalled memories nest the uploaded labels under `memory.source.labels` — learned facts have **no** top-level `labels`/`external_id`; entity resolution now uses `source.labels.entity` and `source.id`→manifest `sourceId`. (2) A standalone `session` string **without** `messages` is rejected **422** (`session goes with messages`); single-note records keep the session id in `labels.session`. Whole-session save (J3) uses `session` as the string id **with** `messages` + `session_meta`, and omits `external_id`/`said_at` (both incompatible with sessions). (3) `briefing.attempts` is **empty** for recorded failed approaches (Geniffy learns them as facts); attempts are now derived from memories labelled `category=failed_approach` in both `get_task_context` and `get_session_briefing` (and from learned session attempts via `match_skills`). (4) recalled memory `id` is numeric and facts are **rephrased**; demo/assertions use category+meaning, not verbatim strings.

### E. Stable identity, incremental sync, freshness [V]

- `external_id` = `weavex:<repoId>:<kind>:<nodeId>` (≤300, hashed if long, never `file:`-prefixed, no newline). `repoId` = `sha256(git remote origin URL || abs root).slice(16)`.
- Content `hash` = `sha256(text + '|' + symbolHash)`; an entity content change triggers an update (same `external_id` → Geniffy updates the source).
- Sync manifest stored in `weavex_meta` (`memory_manifest`): `{hash, sourceId, kind, file, title, nodeId, nodeHash, refs, updatedAt}`. **No secrets** in config/manifest.
- Incremental diff by `external_id`+`hash`: added/updated/unchanged/deleted; batch ≤100; removed entities deleted via `deleteSource`; partial failures reported per item; resume from persisted manifest; bounded `--wait` deadline.
- Recall currency: resolved node's current `symbolHash` vs the structural manifest record's `nodeHash` → `current`/`stale`; referenced-but-absent → `missing`. Currency is computed from the **resolved node** (entity-id match or text fallback), and engineering memories are kept distinct from structural records (deduped by content).

### F. Privacy and key handling [V]

- **Opt-in**: nothing egresses until `weavex memory setup --yes` with a key present; `--dry-run` previews without sending.
- **Sent**: concise grounded representations (names, signatures/docstrings, route method/path, relationships, file paths) + explicitly recorded engineering memories. **Not** full source. Inferred edges labelled "(inferred)".
- **Key**: read from `GENIFFY_API_KEY` (env or git-ignored `.env`, existing env wins) only; **never** written to repo, `.weavex` DB, logs, or tool results. Tests assert no key leaks into the store or results.
- **Isolation/deletion**: one space per project (Path 2); `weavex memory forget` deletes project sources by label; `--space` deletes the whole space. Synthetic/consented data only.

### G. MCP tools and CLI [V]

- MCP server: 23 tools (14 inherited + 9 new). Recall/record: `get_task_context` (task required; limit 1–25; budget_chars 500–40000), `get_session_briefing` (cue; budget_chars), `record_engineering_memory` (kind enum decision/failed_approach/fix/risk; text required; refs; verified; session; **why/instead**), `record_session_handover` (done/next/blocked/session/note). Skills loop (J3): `match_skills` (error required; command; project), `record_session` (messages array required; session metadata object; title; project), `check_skills` (project), `record_skill_outcome` (id + helped boolean required), `correct_memory` (id + text required). **Git Guard blocks (J4)** are auto-recorded as `failed_approach` (no new tool) and surfaced via `get_session_briefing`/`get_task_context`. Closed schemas (`additionalProperties:false`), validation verified. Protocol `2024-11-05` (also accepts `2025-03-26`, `2025-06-18`). Verified via real stdio JSON-RPC spawn (`initialize` → `tools/list` → `tools/call`). Offline degradation verified (no key → `available:false`, local tools unaffected).
- CLI: `weavex memory setup|status|sync|search|briefing|record|handover|forget|match|session|skills|outcome|correct|help` with `--dir/--space/--project/--wait/--limit/--budget/--query/--kind/--text/--refs/--session/--done/--next/--blocked/--note/--cue/--probe/--verified/--yes/--dry-run/--json/--error/--command/--transcript/--messages/--session-id/--tool/--branch/--commits/--title/--id/--state/--check/--helped/--failed`. Verified offline (help/status/setup-refusal/dry-run/search-fallback/unknown-flag rejection/requires-init) and online against a local mock Geniffy (setup→sync→search→record→handover; space/auth headers; stable external_ids; **no duplicate re-upload**; no key persisted).

### H. Tests, builds, packaging (commands + results) [V]

Environment: Node v26.13.1 (CI matrix 22/24/26; only 26 local), macOS, `python3` present. Run tests with `env -u NO_COLOR TERM=xterm-256color node --test …`.

- **Full CI replication** (authoritative pre-push): `npm ci` (root) + `npm --prefix explorer ci` + `npm --prefix landing-page ci` + `npm run build:explorer` + explorer `tsc --noEmit` + landing `typecheck` + landing `build` + `npm test` → **ALL_CI_STEPS_PASS**, exit 0, ~54s.
- **Test suite**: **993 tests / 106 files** (878 inherited baseline + **115 new** memory tests, incl. 12 re-audit regressions + 22 skills/sessions + 10 Git-Guard-block tests). Offline (no key): **991 pass, 0 fail, 2 live skipped**. With `GENIFFY_API_KEY`: the 2 live smoke tests pass (**993 pass**). No regressions.
- **`npm run verify:package`**: `ok:true`, 66 files, ~2.4 MB unpacked; clean tarball install + `serve` + `impact` (impactResults 2). All 4 memory `src/*.mjs` included; no `.env` packaged.
- **`npm run demo:memory`** (mock **and live**): full save→return→retrieve→continue; Agent B surfaces the failed approach, retrieves the verified fix + handover next step, validates `listUsers` as `current`; **"MEMORY MOMENT ✓"** in both modes (live payload ~4.4k chars).
- **Live cross-session integration** (real CLI + MCP, throwaway space, synthetic repo): **all checks PASS, 0 failures** — opt-in setup (no key persisted), incremental sync (4 representations learned, **re-sync 0 duplicates**), `status --probe` (`plan:pro`), record failed_approach/verified-fix/handover, learning waits, fresh Agent B `get_task_context` (semantic available, **warned off failed approach**, retrieves fix + handover next, entity `current`, no key leak), `get_session_briefing`, CLI search/briefing, **space isolation** (other space sees 0), `forget --space` (`erased:true`).
- **Live smoke test** `test/memory-live.test.mjs` (skips without key): add→wait(learn)→search/briefing recall→forget; invalid-key rejection without leak. **2/2 pass** live.
- **Live Git Guard block → memory → briefing** (J4, real `pro` key, throwaway space erased): a staged breaking change (removed the used `listUsers` export) was **blocked by `check --staged --strict` (exit 1, breaking=2)** and auto-recorded; Geniffy learned it; **MCP `get_session_briefing` + CLI `memory briefing` surfaced it as a prior failed attempt** (why/instead); `memory blocks` listed it; non-JSON hook mode printed the saved-to-memory note; **0 failures**; no key leak; space erased (`sources_removed:7`).
- **`npm run benchmark:memory`** (mock **and live**): see §I.
- **`npm run verify:flagship`**: `ok:true` — full Playwright + CLI flagship demo (baseline → breaking change → Live Change Radar → rejected breaking commit → staged consumer/test repair → clean commit → Time Machine), 0 browser errors.
- **Live Geniffy smoke**: **done [V]** (see above). All throwaway live spaces erased (`sources_removed` confirmed); no real/user data stored.

### I. Benchmark methodology and measurements [V] mock + live

Fixed realistic fixture (20 files, 94 nodes, 312 edges), 5 tasks with known target entities. Four arms: **baseline** (ingest whole files), **graph** (Weavex `search_symbols`), **geniffy** (recall only), **combined** (`get_task_context`).

| arm | avg resp chars | avg est tokens | tool calls | correctness | validates currency |
|---|---|---|---|---|---|
| baseline | 7537 | ~1885 | 100 | n/a (model-dependent) | no |
| graph | 776 | ~194 | 5 | 3/5 | no |
| geniffy | 937 | ~235 | 5 | 3/5 | no |
| combined | 2261 | ~566 | 5 | **4/5** | **yes** |

Estimated retrieval-payload reduction vs baseline (mock): graph ~90%, geniffy ~88%, combined ~70%. **Combined has the best correctness + currency validation.**

**Live Geniffy recall** (`--live`, real semantic search, same fixture/tasks):

| arm | avg resp chars | avg est tokens | avg latency | correctness | validates currency |
|---|---|---|---|---|---|
| baseline | 7537 | ~1885 | 0 | n/a | no |
| graph | 776 | ~194 | 9 ms | 3/5 | no |
| geniffy (live) | 3174 | ~794 | 517 ms | 3/5 | no |
| combined (live) | 3634 | ~909 | 203 ms | 3/5 | **yes** |

Live reduction vs baseline: graph ~90%, geniffy ~58%, combined ~52%. Live recall returns rephrased facts + verbatim `saved` text (larger payloads than the mock) and includes real network latency. Correctness is reported honestly (3/5 live on this small fixture); only **combined** validates currency against the current graph.

- **Measured**: response payload chars, tool calls, files inspected, latency, target-entity correctness, currency validation.
- **Estimated (labelled)**: `estTokens = ceil(chars/4)` — **not** a real tokenizer count.
- **Limitations**: offline recall is a deterministic token-overlap **mock**; live recall quality is measured separately (above). Baseline correctness is model-dependent; mock latency excludes network; small fixed fixture (20 files, 5 tasks). **Real agent steps/minutes/tokens saved vs memory-off requires a live model run** — not measured here. On a trivial 5-file repo the overhead can exceed savings (reported honestly; the value appears at realistic scale).

### J. Status summary and remaining actions (ordered by value)

- **[V]** Complete opt-in memory workflow: client, representations, incremental sync, recall+validation, record/handover/forget, the skills loop (session save → match → graph-validated check → outcome → correct, see J3), Git Guard block reasons auto-recorded to shared memory and surfaced in agent briefings (J4), CLI, 9 MCP tools, 115 tests, benchmark, demo, README, packaging. Local graph/Explorer/Git Guard fully offline. Re-audited from scratch (J2, 9 defects fixed) and deepened (J3, J4).
- **[V] Live Geniffy verification — DONE** (15 Dec 2026): full cross-session integration, live demo "MEMORY MOMENT ✓", live benchmark, live smoke test all pass against the real API; live-vs-mock differences fixed (CP3). Key handled via env only; throwaway spaces erased. **Security note:** the key was shared in chat — per the rulebook ("rotate a leaked key immediately"), rotate it at <https://geniffy.com/app/keys> after the buildathon.
- **[D] "Built WITH Geniffy" golden-rule evidence** — connect the team's coding agent to Geniffy over MCP while building and capture a screenshot/clip + README note (submission requirement; needs the user's Geniffy account/agent).
- **[D] Live agent token-savings measurement** — run a fixed model with a real tokenizer, memory-off vs memory-on, to replace the chars/4 estimate.
- **[V] `correct()` (PATCH) surfaced** in CLI/MCP (`weavex memory correct` / `correct_memory`, J3). **[D] Geniffy Review** (approve/reject learned rules) remains a bonus; `forget` is already CLI-surfaced.
- **[D] 3-minute demo video + feedback form + submission** (repo, README with Geniffy file links). Build window 12–19 Dec 2026; submissions till 19 Dec; live final 26 Dec 2026 RERF Barrackpore Kolkata (provisional — recheck organizer links before claiming).
- **Do not repeat**: the audit loop (complete); re-adding chat/enrichment; custom embeddings/vector DB; touching Relio/HackOdisha6; committing keys/DBs/local memory.

### J2. From-scratch architecture re-audit (15 Dec 2026, second pass) [V]

A full line-by-line re-audit of every new module (`geniffy.mjs`, `memory.mjs`, `memory-representations.mjs`, `memory-cli.mjs`, the `mcp.mjs` memory tools, `cli.mjs` wiring) found and fixed **9 real defects**. Each was reproduced by a failing regression test first (`test/memory-audit.test.mjs`, 12 tests) then verified green:

1. **CRITICAL data loss — re-sync deleted recorded memories.** `syncMemory` diffed the manifest against graph representations only, so every recorded decision/fix/failed_approach/risk/handover (`memory:true`) was treated as "removed" and deleted from Geniffy on the next sync. Fixed: the removed-set excludes `memory:true` entries. **Verified live**: record 3 memories → re-sync → all 3 survive, `deleted=0`, no duplicate representations.
2. **Batch result mis-mapping.** Results were zipped by array position; the live API returns a per-item `index`. Fixed to map by `index` (position fallback for mocks) so source ids never misalign on reordered/partial results.
3. **Project-label inconsistency.** Representations sanitize the project label via `labelName` (≤60 chars, `unknown` fallback) but search/record/forget used a raw regex replace — mismatch for long/special project names (recall would find nothing). Fixed: one shared `labelName` used everywhere.
4. **Grounding gap — guards/writers missing.** `REL_LABELS` omitted `protects`/`intercepts`/`routes`/`deletes_from`, so route guards and delete-writers were never represented. Added them.
5. **CLI bounds missing.** `--limit`/`--budget` were `Number()`-parsed without validation (NaN/negative/zero accepted). Now validated to the MCP schema bounds (1–25 / 500–40000).
6. **Undefined-communityId association.** Routes/symbols with no `communityId` matched every service (`undefined===undefined`). Guarded to require a non-null communityId.
7. **Uploaded-count reporting.** Subtracted learn-failures as well as upload-failures. Now subtracts only upload failures.
8. **Failed-approach detection fragility + dead manifest fallback.** Attempts relied solely on `source.labels.category`; a saved-only recall (empty labels) or indexing lag could hide a recorded failed approach. Added `isFailedApproachMemory` (category label OR `failed_approach:` title prefix OR manifest kind by external_id/source.id), used by both `get_task_context` and `get_session_briefing`; manifest entries now store `external_id` so the fallback resolves. **Verified live**: attempts surfaced reliably after re-sync.
9. **`.env` `export` prefix ignored.** `loadMemoryEnv` only matched `GENIFFY_API_KEY=…`, so the common `export GENIFFY_API_KEY=…` form silently failed to load the key. Now parses an optional `export ` prefix (existing env still wins; values never logged).

Reviewed and confirmed correct (no change needed): `waitSource` extends the per-request timeout to wait+5s; the key travels only in the Authorization header (never URLs/errors/logs); AbortController timers are cleaned up; the retry policy matches the docs; MCP `validateToolArgs` enforces required/type/enum/range/closed-object before dispatch; CLI positional indexing is correct (`command` is argv[2], so `positional[1]` is the query); record/briefing work without a graph while `get_task_context` requires it for validation.

**Re-audit verification**: 81 offline memory tests + 2 live smoke = 83 new (961 total; offline 959 pass + 2 live skipped); full CI replication green; live cross-session integration **0 failures** (including the re-sync preservation check); live demo "MEMORY MOMENT ✓"; live benchmark green; `verify:package` ok (66 files, serve + impact); `verify:flagship` ok (0 browser errors); all throwaway spaces erased; the key was never committed.

### J3. Deeper Geniffy integration — skills, sessions, correct (15 Dec 2026, third pass) [V]

The rulebook's Path-2 core ("a proven fix comes back as a **skill** when the same error appears"; "tool call memories"; "past associations") needs more than single-note recall. Geniffy learns **skills** (proven fixes) and **attempts** (failed fixes) from WHOLE sessions saved WITH their tool calls. Implemented the full loop:

- **Client** (`geniffy.mjs`): `saveSession` (POST /memories with `messages` + `session` string id + `session_meta`), `matchSkills` (POST /skills/match), `listSkills` (GET /skills), `listAttempts` (GET /attempts), `checkSkill` (POST /skills/{id}/check), `skillOutcome` (POST /skills/{id}/outcome), `listSessions`/`getSession` (GET /sessions[/{id}]); `correctMemory` (PATCH /memories/{id}) now surfaced.
- **Orchestration** (`memory.mjs`): `recordSession`, `matchSkills` (graph-validated), `checkSkills`, `skillOutcome`, `correctMemory`, and `validateMentions` (classify a skill's mentions against the CURRENT local graph → found/missing). Geniffy `mentions` is an **object** `{files, symbols, commands, errors}`: files and top-level symbols are graph-checked; commands, error text, and method-call expressions (e.g. `cache.delete`) are not graph-checkable and count as found. Skill currency: `current` (all checkable mentions present) / `partial` / `stale`.
- **MCP** (5 new tools, 23 total): `match_skills`, `record_session`, `check_skills`, `record_skill_outcome`, `correct_memory`. **CLI**: `weavex memory match|session|skills|outcome|correct`.
- **Weavex value-add — deterministic grounding**: Geniffy recalls the proven fix semantically; Weavex validates the skill's mentions against the current graph so a stale fix (files/symbols gone) is flagged `partial`/`stale`, and `check_skills` reports which mentions are missing so Geniffy can set aside/retire the skill. `record_skill_outcome` closes the loop (3 fails without a success retire it); `correct_memory` marks a mistaken recall wrong and saves the fix.

**Live API constraints discovered and fixed** (real `pro` key, throwaway spaces erased):
1. Session save uses `session` as a STRING id + a separate `session_meta` object (`{tool, model, branch, commits, finished}`); `tool` may be a custom name. (First cut wrongly passed `session` as an object.)
2. `session` and `external_id` are mutually exclusive — *"the session is the source's id"* (422). Sessions omit `external_id`; the session id is the idempotency key.
3. `said_at` is incompatible with sessions — *"each turn is dated as it arrives"* (422). Sessions omit `said_at`.
4. The MCP sanitizer (`sanitize.mjs`) redacts keys matching secret patterns (`session_id`, `state`, `code`); output fields renamed `sessionRef`/`skillState` so legitimate results are not stripped.
5. `mentions` is an **object** `{errors, files, commands, symbols}`, not an array (an `Array.isArray` guard silently yielded `[]`). `validateMentions` normalizes the object.
6. `POST /skills/{id}/check` takes `{ok: boolean, missing: string[]≤12}` (NOT found/missing; 422 *"ok: Field required"* otherwise) and returns `{id, status: current|ended, review: live|parked, missing, checked_at}` — the lifecycle field is **`review`**, not `state`.
7. `POST /skills/match` takes `{text≤4000, project, k≤10, tool, session}` — the failed command is folded into `text` on its own `"$ "` line, not a separate field. `GET /skills` filters by `{project, limit, tool}` only (no `state`/`q`/`cursor`); retired skills live at `GET /skills/retired`. `outcome` returns `helped`/`failed` as integer **counts**.

**Live verification [V]** (15 Dec 2026, real `pro` key): saved a whole session whose tool calls show a test FAIL → fix `api.mjs` → test PASS; Geniffy learned the skill *"After a user write, clear the users cache so listUsers returns fresh data"* with mentions `{files:[api.mjs, users.test.mjs], symbols:[writeUser, listUsers, cache.delete], commands:[npm test …]}`. `match_skills` returned it on the same error with currency **`current`** (missing=[]); `check_skills` verified all six mentions against the current graph → **`review: live`, `status: current`** (`ok=true`); `record_skill_outcome` (helped, failed=0), `correct_memory` (numeric id 15224), and `/sessions` read-back (`learned=yes`) all succeeded; **0 failures**; no key leak; space erased (`sources_removed:2`). Skill extraction is heuristic/content-dependent (a shorter transcript learned no skill); the graph-validation path is unit-tested with populated object mentions and confirmed live.

**Tests**: 22 new (`test/memory-skills.test.mjs`) — client request shapes (session string id + session_meta, no external_id/said_at; match text with `$ ` command; check ok/missing), `validateMentions` (array + object forms, method-call handling), orchestration (currency current/partial/stale, safe degradation), MCP schema validation + mocked dispatch + offline degradation.

### J4. Git Guard blocks → shared memory (16 Dec 2026, fourth pass) [V]

PS-05 Path-2 "tool call memories / past associations": Weavex's **Git Guard** already blocks bad commits/pushes deterministically (`weavex check --staged|--pre-push --strict`, exit 1 on CRITICAL/HIGH breaking changes). The block **reason** is now remembered in Geniffy so any agent connecting via MCP instantly knows what kind of change gets blocked and why — *before* trying it. (The blocking is Weavex's local Git Guard; Geniffy is the memory layer, not the gate.)

- **Orchestration** (`memory.mjs`): `recordGuardBlock` formats the blocking findings (CRITICAL/HIGH only) into a verified `failed_approach` with `why`/`instead`/`guard`/`blocked` labels + graph refs (nodeIds/files); deterministic text (no timestamp) → dedup by content hash. `listGuardBlocks` reads remembered blocks offline from the manifest. `recordMemory` gained a `meta` param (extra labels) and stores `guard`/`summary` in the manifest.
- **Trigger** (`cli.mjs` `check`): on a strict-mode block (staged/incoming/pre-push), a best-effort `rememberBlock` records the reason. Opt-in (memory enabled + key; `recordGuardBlocks:false` disables), bounded (`clientFromEnv(config,{timeoutMs:4000,maxRetries:0})`), wrapped in try/catch — it **never** changes the block exit code or hangs the hook, and degrades silently when Geniffy is down. The human note prints to stderr (suppressed in `--json`).
- **Surfacing**: no new MCP tool needed — `get_session_briefing`/`get_task_context` already surface `failed_approach` memories as prior attempts (text + why + instead). `record_engineering_memory` gained optional `why`/`instead`. CLI: `weavex memory blocks` (offline listing) + `record --why/--instead`.
- **Division of responsibility unchanged**: the Git Guard block is deterministic/local (works offline); Geniffy only enriches memory with the reason. `clientFromEnv` now passes `maxRetries` through.

**Live verification [V]** (16 Dec 2026, real `pro` key, throwaway space erased): in a temp repo (`api.mjs` listUsers/writeUser + `consumer.mjs` importing listUsers), removed the used `listUsers` export and staged it; `weavex check --staged --strict` (exactly what the pre-commit hook runs) **blocked (exit 1, breaking=2)** and auto-recorded the reason; `memory blocks` showed 1 remembered pre-commit block; Geniffy learned it; **`get_session_briefing` (MCP) and `memory briefing` (CLI) both surfaced it as a prior failed attempt** — *"The export listUsers was removed from api.mjs while 1 file still imports it"*, why="Export `listUsers` was removed … while 1 file(s) still import it", instead="Re-export `listUsers` … or update its importers"; non-JSON hook mode printed the "block reason saved to memory" note; **0 failures**; no key leak; space erased (`sources_removed:7`). Offline degradation unit-tested (no key → block stands, nothing recorded).

**Tests**: 10 new (`test/memory-guard-blocks.test.mjs`) — recordGuardBlock formatting/labels/refs, idempotent dedup, MEDIUM-only skip + incomplete-pre-push record, no-client/API-error degradation, recordMemory meta labels, listGuardBlocks offline, MCP briefing surfacing + record_engineering_memory why/instead (mocked), and a real CLI breaking-change block offline with graceful auto-record degradation.

### K. Reproduce (next agent)

```sh
cd /Users/monojitgoswami/projects/Weavex
npm ci && npm --prefix explorer ci && npm run build:explorer
env -u NO_COLOR TERM=xterm-256color npm test          # 947 pass
npm run verify:package
npm run demo:memory                                   # offline mock memory moment
npm run benchmark:memory                              # 4-arm report (--json for raw)
# live (needs key):
export GENIFFY_API_KEY=gnf_live_…                     # never commit
npm run demo:memory
```

Read first: this report, then `docs/engineering/buildathon-plan.md`, `README.md` (Geniffy section), `src/memory.mjs`, `src/geniffy.mjs`. The planning/history sections below are preserved as context.

---

## 1. The project and the immediate assignment

Weavex is the new product for the Studio1 Buildathon. It began as a copy of the existing Relio codebase, but Relio itself is frozen because it was submitted to the completed HackOdisha hackathon. The next agent should work only in the new Weavex repository and implement the Buildathon feature direction described below.

The user has already directed that the lengthy stabilization pass is complete and that the next work should focus on meaningful new capabilities. Treat the existing audit as finished. Do not restart the autonomous audit loop or continue polishing the inherited foundation without a concrete blocker to the new feature.

The requested deliverable is a tested implementation of the smallest complete Weavex + Geniffy workflow, suitable for the hackathon MVP, followed by a full handover report. The user previously requested that the final report be saved as `handover-after-audit.md`. This file is the planning and historical-context handover for that work. At the end of implementation, update it with what was actually built, tested, committed and pushed, preserving the history below and clearly separating plans from verified implementation facts.

## 2. Product identity and repository boundaries

- Product name: **Weavex**
- CLI command: **`weavex`**
- Target npm package name under consideration: **`weavex`**; availability was checked earlier and appeared unregistered, but do not publish it or assume npm will accept it.
- New repository: **`https://github.com/monojitgoswami69/weavex`**
- Prior product: **Relio**, repository **`https://github.com/monojitgoswami69/relio`**
- Relio was completed for HackOdisha and must remain frozen. Do not modify it, commit or push to it, publish a new package version, deploy it, or use its repository as the Weavex working tree.
- Weavex inherited its initial source from Relio. Preserve its license and required attribution. In README and submission material, distinguish the inherited baseline from features newly implemented during this Buildathon.
- The user explicitly requested checkpoint commits and pushes in the Weavex repository. Commit coherent, tested work in small meaningful checkpoints and verify each push. Never force-push or rewrite shared history.
- Do not publish Weavex to npm or deploy a website without a separate explicit request.

Before implementation, verify the checkout path, Git root, branch, remote, status and recent commit log. Historical context says the Weavex checkout is `/Users/monojitgoswami/projects/weavex`, but the new agent should verify this in its own environment.

## 3. Buildathon context and constraints

The event is **Studio1 Buildathon 2026**, a hybrid hackathon. The official website, problem statements and rulebook were reviewed during the conversation.

Official references:

- Event: https://www.buildathon.studio1hq.com/
- Problem statements: https://www.buildathon.studio1hq.com/problem-statements
- Rulebook and Geniffy hacker guide: https://www.buildathon.studio1hq.com/rulebook
- Brand kit, presentation and README templates: https://www.buildathon.studio1hq.com/brand-kit
- Geniffy docs: https://docs.geniffy.com/
- Geniffy agent connection guide: https://docs.geniffy.com/connect
- Geniffy Memories API: https://docs.geniffy.com/api/memories
- Geniffy Recall API: https://docs.geniffy.com/api/recall
- Geniffy Briefing API: https://docs.geniffy.com/api/briefing
- Geniffy pricing: https://geniffy.com/pricing
- Geniffy dashboard: https://geniffy.com/app?signup=1
- Geniffy key management: https://geniffy.com/app/keys
- Organizer Discord: https://discord.gg/cCbjnxVhzx

Historical event information shown on the official pages at research time:

- Online build period: 12–19 December 2026
- Submission deadline: 19 December 2026
- Evaluation: 20–22 December
- Shortlist announcement: 23 December
- In-person final: 26 December, venue and schedule to be announced
- Teams are specified as two people; the user may need to confirm teammate/eligibility details with organizers.
- The event is open source and the rules permit building on prior work when it is disclosed. Judges score new work done during the event.
- Dates, venue and prizes are provisional. Check the official event site for current information.

The chosen track is **PS-05, Shared Memory for Coding Agents**, using **Path 2, Geniffy across coding agents**.

PS-05 addresses coding agents forgetting project context between sessions and tools. The expected workflow has one agent record decisions, failed approaches and successful fixes; a fresh session or different agent retrieves that information and continues the work. The problem brief calls for a shared project space, project-scoped teammate keys, checking earlier failed approaches, session handovers with done/next/broken information, and one measured efficiency result such as steps, time or tokens saved.

The Buildathon rulebook states that Geniffy is mandatory and must visibly save and retrieve information in the core demonstrated workflow. A connection or one-off hello-world call is insufficient. The demonstration should show **save → return in a later session or different agent → retrieve → continue**. The user's coding agent should also be connected to Geniffy over MCP while the team builds. The official rulebook had some wording differences around whether Path 1 agent integration is optional, but this project is on Path 2, where cross-agent use is the actual product workflow. Follow the stricter golden-rule requirements.

Never use real third-party personal, medical or financial data. Use synthetic, public or consented data. Keep API keys out of Git and screenshots. Include `.env.example` without real values. Document exactly where and how Geniffy is used.

## 4. Why Weavex is the chosen product

The user rejected adding Geniffy memory to Relio itself because Relio is not a chatbot and was deliberately kept deterministic, local-first and without built-in AI chat or enrichment. The user decided to freeze Relio, create a new repo and identity, and continue the work as Weavex.

Weavex should evolve into a context engine for coding agents. It combines:

1. **Code structure** — deterministic graph of files, functions, classes, routes, services, data resources and relationships.
2. **Semantic retrieval** — finding relevant graph entities from natural-language tasks.
3. **Engineering memory** — persistent decisions, failed approaches, successful fixes, constraints and session handovers.
4. **Change safety** — impact analysis and Git checks informed by current code structure and relevant engineering history.
5. **Agent access** — concise, evidence-based MCP tools usable across coding environments.

The key product promise is to give coding agents relevant, verified project context without requiring them to rediscover the codebase at every turn.

## 5. Existing product capabilities inherited from Relio

The inherited baseline was described as including:

- CLI repository initialization and analysis
- Tree-sitter structural parsing, with optional compiler-assisted analysis for TypeScript and Python
- Functions, classes, files, packages, routes, middleware and other graph entities
- Imports, calls and other relationship types
- Service-aware discovery and cross-service relationships
- API contract analysis
- Change impact and blast-radius analysis
- Affected-test suggestions
- Local SQLite graph snapshots, Git history and revision comparison
- Workspace watching and graph synchronization
- Pre-commit and pre-push Git guards
- Browser-based graph Explorer served locally by the CLI
- MCP server and agent integration/skills management
- A static documentation/landing site
- npm package scaffolding and package verification

Do not assume every inherited behavior is flawless. The stabilization pass was reportedly completed, but re-check the live repository and test scripts when making changes. Avoid broad audits and broad cleanup. Fix inherited issues only when they block the Buildathon feature or a core demo workflow.

## 6. Historical audit and repository state

The long stabilization agent ran far too long because the original prompt required repeated fresh audit cycles with no upper bound. The user then instructed it to stop at a maximum of 20 cycles and to focus on a hackathon MVP rather than absolute polish. The user later stated the audit is complete and requested that work move on to the new feature implementation.

The final Weavex checkout and its existing engineering report were checked while creating this handover. These are the latest reported/observed baseline facts:

- Weavex repo is `/Users/monojitgoswami/projects/weavex`, branch `main`, remote `git@github.com:monojitgoswami69/Weavex.git` (capitalization as currently configured).
- At handover creation, latest `HEAD` was `8a58de8 docs: deliver morning handover report — assignment concluded at cycle O (152 fixes, 878/878 tests, MVP-ready)`, and `main` tracked `origin/main` with a clean tree before this new file was added.
- Initial inherited baseline was `5f1a8ac`, described as 43 commits plus tag `v0.1.5` before the audit work.
- The audit ledger is `docs/engineering/audit-ledger.md`. Final audit write-up is `docs/engineering/morning-report.md`.
- Audit concluded at Cycle O, 15 cycles A–O, with 152 findings fixed, 53 signed/pushed checkpoints, final code checkpoint `9afb2d0`, and ledger closure `6423ea5`.
- Final suite was reported as 878/878 passing, 0 failures and 0 skipped across 94 test files. The full CI workflow was locally replicated and passed before code pushes for cycles J–O. Local Node was 26.13.1; GitHub CLI was unauthenticated, so actual hosted Actions status was not verified by that process.
- `verify:package` passed on a 724.0 kB, 62-file package in an isolated install/serve/impact flow. Explorer build and TypeScript check, landing Next.js typecheck/build and flagship verification were reported passing. Flagship stages A–J passed; Explorer browser error count was 0; a breaking commit rejection was observed.
- Cycle N code checkpoint was `522cc0d`, followed by ledger checkpoint `c26b8f4`. Cycle O code fix was `9afb2d0`, followed by closure ledger `6423ea5`.
- The final audit summary says no confirmed critical/high-severity issue affecting core workflows remains. Accepted limitations and deferred work are documented in `docs/engineering/morning-report.md` and `docs/engineering/audit-ledger.md`. Read those files before planning new work.

The just-created `handover-after-audit.md` is currently an untracked new document and has not been committed or pushed. The user asked for the handover file; they did not explicitly request a commit. The next agent may include it in the next coherent documentation commit after reviewing it.

Do not treat the reported `829/829`, `148 findings`, or commit hashes as a fresh verification. Confirm current `HEAD`, `git status`, remote sync, test scripts and audit ledger. Keep a tight, user-directed MVP scope. No more unbounded audit loops.

## 7. Settled architecture

### Core rule

**Do not implement a custom embedding pipeline, embedding model or vector database for this MVP.** Geniffy provides managed semantic memory and retrieval. The product should create high-quality, evidence-based text representations from Weavex's graph and submit those to Geniffy using its supported API. Geniffy handles semantic indexing/retrieval according to its documented capabilities.

Do not claim Weavex itself generates embeddings or that Geniffy accepts arbitrary precomputed vectors unless current official docs explicitly confirm that behavior. Earlier investigation found no documented reason to build or upload custom vectors.

### Keep both stores because they solve different problems

Weavex currently stores its structural graph and revisions in local SQLite under a `.weavex` directory, with a project database such as `project.weavex` according to the intended naming migration. Verify the actual code naming before relying on exact filenames.

| Local Weavex graph | Geniffy |
|---|---|
| Exact files, symbols, source positions and relationships | Semantic retrieval by meaning and keyword |
| Service ownership, API routes and database resources | Persistent decisions, failures, fixes and handovers |
| Blast radius and test relationships | Cross-session and cross-agent memory |
| Git revisions and local history | Correctable/retrievable engineering memories |
| Offline deterministic operation | Optional online intelligence layer |

Do **not** replace Weavex's SQLite graph or Git history with Geniffy. Geniffy is not a substitute for exact graph traversal, offline operation, revision comparison, deterministic impact calculation or Git Guard.

### Intended hybrid query path

```text
Agent question/task
  → Geniffy search/recall for semantic code records and relevant project memories
  → resolve returned Weavex stable IDs against the current local graph
  → validate referenced entities and source revision/hash
  → expand only relevant graph relationships and source evidence
  → rank, deduplicate and fit to a bounded response budget
  → return concise, traceable context through Weavex MCP
  → external coding agent decides and acts
```

If Geniffy is disabled, not configured or unavailable, Weavex's deterministic local graph, Explorer, analysis and Git features should continue to work. Communicate that semantic memory was unavailable without pretending the answer has the same coverage.

## 8. Geniffy integration decisions and requirements

### User consent and privacy

Geniffy is hosted, so enabling it changes the privacy boundary. Memory must be opt-in. Explain before setup what derived repository information and engineering notes will be sent. Do not upload full source files by default. Do not silently start network synchronization during `weavex init` or normal local analysis.

Use supported environment variables or secure prompts for credentials. Never:

- Put real keys in code, tests, docs, commits, screenshots or the handover
- Print keys to logs or diagnostic output
- Store raw keys in the `.weavex` graph database or Git-tracked configuration
- Send a key to the browser client

Prefer a project space with suitable project-scoped keys for each teammate. Confirm exact scope and sharing behavior from current official docs. The official Geniffy quickstart reportedly offered a 14-day Pro trial with no credit card and a free tier; verify current terms and do not make pricing claims in the product unless rechecked.

### Data to represent and sync

Create concise, evidence-based textual records from graph data. Candidate records:

- Repository overview
- Service descriptions
- Important functions/classes and signatures
- API routes, request/response descriptions and consumers
- Cross-service call/request paths
- Database tables or resources and access relationships
- Relevant test associations
- Engineering decisions, constraints, failed approaches, successful fixes and handovers

Prioritize semantic value. Do not upload every import, raw edge, directory or all graph JSON. An example representation might include entity kind, name, owning service, path and lines, signature/docstring when available, verified graph relationships, related tests, source revision and a cautious description grounded in actual evidence.

Never invent business purpose from an identifier. Distinguish source-backed facts from inference. Do not label deterministic heuristics as AI semantic enrichment.

### Stable identity and incremental updates

Use a stable Weavex entity ID as Geniffy's external source identifier, plus labels for project, service, category, node type and language where supported. Include source revision or content hash in the local sync manifest. Verify official API semantics for:

- Creating/updating a source by external ID
- Removing or retracting deleted graph entities
- Labels and filter behavior
- Ingestion readiness and polling/waiting
- Search/recall result shape and source evidence
- Idempotency and duplicate prevention
- Error codes, retry behavior and rate limits

Sync only new/changed semantic records. Make retries/resume safe. Show progress and actionable failures. Do not create duplicates on repeated runs. Handle renames/deletions according to documented semantics. Keep pending/failed state locally, without secrets.

### CLI shape

Proposed examples, to adapt to existing command conventions and implement truthfully:

```bash
weavex memory setup
weavex memory status
weavex memory sync
weavex memory search "student authentication"
weavex memory forget
```

Avoid adding every proposed command if unnecessary. The MVP needs a safe opt-in setup, a visible connection/sync status, a way to sync and diagnose, and a safe way to disable/clear integration state. Document how to delete Geniffy-side project records using verified supported operations.

### MCP design

Relio/Weavex MCP historically exposed numerous lower-level graph tools. A prior OpenCode demo found literal symbol search and several manual calls inadequate for questions such as “where are embeddings generated?” Search results included `_encode` and `getQueryEmbedding`, but the run needed multiple graph operations and did not provide a smooth completed response. The transcript also found a config-format issue: the Relio installer wrote a configuration that that OpenCode version did not recognize; OpenCode's own native `opencode mcp add relio -- relio mcp .` command connected it. This is historical evidence, not a verified current Weavex state.

For Weavex:

- Inspect current tools and installed-client documentation first.
- Keep low-level deterministic graph tools available.
- Add a small number of useful, high-level workflows where they reduce agent orchestration, such as task context, recording outcomes and saving/resuming handovers.
- Make schemas and descriptions precise.
- Keep outputs concise, bounded and source-backed, with truncation and uncertainty made explicit.
- Use Geniffy semantic retrieval to locate candidate records, then validate/expand with the local graph.
- Do not return huge graph dumps or repeated metadata.
- Test actual MCP protocol initialization, discovery and tool calls, not only internal functions.
- Keep protocol stdout clean and diagnostics on stderr.
- Test client config generation using current official docs and avoid overwriting unrelated settings.
- MCP must be installable before graph initialization if existing functionality promises that. A newly connected agent should be able to inspect status and initialize/analyze when appropriate.
- Do not add built-in chat or bring back removed AI enrichment.

## 9. Cross-agent PS-05 workflow

The submitted product is the coding workflow using Weavex + Geniffy through agents, not just a new graph visualization and not merely the fact that Geniffy was used while writing code.

Implement and demonstrate this real flow:

1. A first agent gets relevant task/project context.
2. It investigates a reproducible bug or feature in a controlled repo.
3. It records a failed approach and why it failed.
4. It records the verified successful approach, affected files/entities and test evidence.
5. It saves a handover with completed work, next steps and blockers.
6. A fresh agent session or different coding agent connects to the same Geniffy project space.
7. It retrieves the relevant memory without a manually written handover prompt.
8. It uses Weavex to verify referenced entities still exist in current code.
9. It continues the work and avoids the known failed approach.
10. A benchmark compares memory-off and memory-on outcomes.

Do not fake, pre-record or hardcode the memory result. Show actual writes and retrieval across sessions. If no Geniffy credentials exist in the runtime, complete unit/mock coverage and all offline workflows, then clearly report the live integration test as blocked. Do not ask the user to send secrets in chat.

## 10. Evaluation, benchmark and claims

The judging weights reported from the official rulebook were:

- Geniffy depth: 30%
- Technical execution: 20%
- Problem and impact: 20%
- Memory moment/demo: 15%
- UX and creativity: 15%

The user's central differentiator idea is that graph intelligence can make semantic memory more accurate and useful, while Geniffy avoids Weavex building its own embedding/model/vector infrastructure. The potential win is better relevant context and fewer repeated explorations/tool calls, but this must be tested before claiming it.

Use a small fixed task set and same repo snapshot/model/settings where possible. Compare baseline agent without memory, graph tools alone, Geniffy memory alone where useful, and hybrid Weavex+Geniffy. Measure actual data where available:

- Input/output tokens
- Tool calls
- Files inspected
- Time to correct answer/task completion
- Correctness and completion rate
- Repeated failed attempts
- MCP payload size
- Sync and retrieval latency
- Indexing/learning time

Separate measured facts, estimates and unavailable metrics. A modest honest result is better than a fabricated or weakly supported savings claim. Keep the MVP benchmark reproducible and small; do not build a generalized benchmarking platform.

## 11. Build scope and stop condition

This is a **hackathon MVP**, not a startup-grade enterprise product. The inherited audit and baseline are complete. Do not launch another open-ended audit loop.

Build the minimum complete vertical slice that makes Geniffy essential to the demonstrated Path 2 workflow:

- Existing deterministic Weavex still works locally without Geniffy.
- User explicitly opts in and configures a Geniffy project space.
- Useful graph-derived representations sync incrementally.
- Natural-language recall finds relevant code/context.
- Returned entities are checked against current graph/source identity.
- Agent can record a failed attempt, successful fix and handover.
- New session/agent retrieves that memory and continues.
- MCP exposes the workflow with useful bounded evidence.
- A repeatable small benchmark demonstrates results.
- Tests, builds and package verification pass for relevant behavior.
- README explains inherited Relio baseline, newly built features, Geniffy use and privacy.
- Complete end-to-end demo is actually run where credentials/network are available.

Accept documented limitations such as occasional unresolved references, uncommon syntax misses, unsupported frameworks and modest UX imperfections if the core flow works. Fix issues only if they materially break the MVP, threaten data/privacy, make analysis misleading in common cases or block installation/integration/demo. Do not spend time on exotic syntax, speculative enterprise features, custom embeddings or exhaustive polish.

If the smallest complete cross-session workflow works and the acceptance checks pass, stop feature development and prepare the submission. Do not continue just to use all available time or create more commits.

## 12. Testing expectations

Testing is explicitly requested in the implementation assignment. Use targeted tests for each behavior, then broader checks at coherent milestones. Avoid rerunning expensive identical suites without code changes or a concrete reason.

Cover at least:

- Memory disabled and no credentials
- Configured, invalid and unavailable Geniffy states without key leakage
- Project/space scoping
- Record generation from real graph fixtures
- Incremental sync, repeated sync idempotency, updates and deletion/retraction semantics
- Search/recall with natural-language paraphrases and exact identifier queries
- Resolution of returned stable IDs against the current graph, including stale/deleted entities
- Response size limits and explicit truncation
- MCP protocol initialization, tool discovery and actual invocation
- Agent handover save/retrieve in separate sessions or an accurately isolated integration test
- Existing local analysis, graph store, Explorer, Git Guard and history remain functional
- Build, type-check, package verification and installation from a local tarball
- Complete demo using a disposable repo or safe working copy

Use mocks for deterministic tests. Use a real Geniffy smoke test only if an already-configured credential is available. Never log the credential. Never claim a live test passed if only mocks ran.

## 13. Git and checkpoint workflow

User authorized commits and pushes to Weavex. At the beginning, inspect current status and recent history. For each coherent milestone:

1. Review diff and status.
2. Run relevant tests and checks.
3. Check for keys, local databases, temp files and unrelated changes.
4. Commit with a meaningful message.
5. Push to the verified Weavex remote.
6. Verify the remote commit hash.

Examples:

```text
feat(memory): add opt-in Geniffy setup
feat(sync): index graph context incrementally
feat(mcp): retrieve task context from memory and graph
feat(memory): persist agent outcomes and handovers
test(memory): verify cross-session continuation
docs: describe Geniffy privacy and setup
```

Do not publish to npm or deploy unless separately authorized.

## 14. End-of-assignment handover file

At the end, create/update **`handover-after-audit.md` at the root of the Weavex repository**. This file must be the durable handoff to the next agent, not a short recap. Include all actionable, non-secret context from this session and the work completed.

The final file must include:

1. Product identity, repository URL and branch, verified base/final commit hashes, final working tree state and push status.
2. Brief history from Relio to Weavex, what was inherited, attribution requirements and the hard boundary that Relio remains frozen.
3. Buildathon dates/track/rules that were rechecked, source links, and any organizer/rule ambiguities that remain. Mark historical dates as verified or needing recheck.
4. Product goal and user-facing promise.
5. The agreed architecture with clear local graph versus Geniffy responsibilities and a readable data-flow diagram.
6. Exact Geniffy SDK/API/package versions and API operations actually implemented, with links to the docs consulted. Distinguish live-verified behavior from mocked behavior and assumptions.
7. Data flow and privacy: exactly what local data is sent, what remains local, opt-in UX, space/key isolation, key handling, deletion/forget behavior, and limitations.
8. Stable IDs, labels, content hashes, sync manifest, incremental update/retry behavior and stale entity handling.
9. MCP tools, schemas, expected use, verified client configurations, and any unsupported clients.
10. CLI commands and exact configuration/setup steps that were actually tested.
11. Tests/builds/packaging/end-to-end runs, commands, expected/actual results, environment, failures, skipped checks and live credential availability. Never include the key.
12. Benchmark task set, methodology, exact measurements, limitations and any unmeasured claims.
13. Commits made, hashes and push results.
14. Remaining bugs, limitations, risks, deferred features and concrete next actions, ordered by value.
15. Instructions for the next agent: what to read first, how to run the project, how to reproduce the demo, and what not to repeat.
16. A clear distinction among **implemented and verified**, **implemented but not live-verified**, **planned**, **deferred**, and **blocked**.

Record all relevant decisions and facts from this conversation, including the reasons custom embeddings/vector storage were rejected, why SQLite remains, why chat/enrichment remain removed, why the feature is opt-in, why Geniffy is required by the chosen PS-05 workflow, and why the target is a hackathon MVP rather than a polished enterprise service.

“Everything necessary” means preserve useful context and evidence. It does not mean paste private chain-of-thought, raw credentials, personal data, or an indiscriminate transcript. Do not invent missing facts. Mark unknowns as unknown and say how the next agent can verify them.

Verify the handover itself against the final implementation and Git status. Include it in a documentation commit, push it to the Weavex repository, and verify the remote hash.

## 15. Final response to the user

At completion, provide a concise status and link to `handover-after-audit.md`. State what was built, which critical workflow was verified, tests/build/package checks run, commit/push hashes, and any blocked live verification or remaining material limitation. The handover file contains the full detail.

## 16. Start instruction

Begin by verifying the Weavex checkout, Git state, completed audit ledger and Geniffy's current official docs. Then implement and test the smallest complete cross-session workflow. Continue through the full demo and final handover, committing and pushing each verified checkpoint. Stop when the hackathon MVP acceptance criteria are met.
