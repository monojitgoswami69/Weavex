# Weavex MCP — Live Effectiveness Evaluation

**Date:** 2026-12-16 · **Evaluator:** lead agent (DeepSeek Harness) · **Subject:** Weavex code-graph MCP server + Git Guard + Geniffy engineering memory (Buildathon PS-05, Path 2).

This report records a hands-on evaluation in which the agent **integrated the Weavex MCP server into the DeepSeek Harness and drove its tools directly**, then measured effectiveness across **10 purpose-built fixture repositories** with planted bugs, benign changes, planted context, and machine-checked ground truth. All numbers below are observed results, not estimates.

---

## 1. Headline scorecard

| Capability | Metric | Result |
|---|---|---|
| Symbol recall (graph generation) | planted symbols found | **33 / 33 (100%)** |
| Dependency / consumer recall | planted edges found | **18 / 18 (100%)** |
| Breaking-change detection | true positives | **9 / 9** |
| Breaking-change detection | false negatives | **0** |
| Breaking-change detection | false positives | **0** |
| Breaking-change precision / recall | — | **100% / 100%** |
| Affected-test identification | expected test files surfaced | **1 / 1** |
| Git Guard — block breaking commit | strict pre-commit blocks | **9 / 9** |
| Git Guard — allow benign commit | benign commits pass | **10 / 10** |
| Git Guard — clean control | control commit allowed | **1 / 1** |
| Memory tools offline | graceful degradation (no crash, graph intact) | **10 / 10** |
| Live memory recall (keyed) | guard-block → briefing/search with why/instead | **verified** |

**Verdict:** on the planted-bug benchmark, Weavex's deterministic graph, dependency resolution, breaking-change detector, affected-test selection, and Git Guard hook all performed at 100% with zero false positives or false negatives. The opt-in memory layer degrades safely offline and, when keyed, closes the loop from a blocked commit to recalled guidance.

---

## 2. Methodology

- **Fixtures:** 10 independent Git repos (`f01`–`f10`), each with a baseline commit, a planted **breaking** change, a planted **benign** change, planted **context** (`DECISIONS.md`), and a `ground-truth.json` listing expected symbols, edges, breaks (symbol/file/categories), and affected tests. Languages: JavaScript/ESM, TypeScript, JSX/React, Python, and a JS+Py polyglot; `f10` is a benign-only clean control.
- **Driver:** a persistent MCP stdio client (newline-delimited JSON-RPC 2.0, protocol `2024-11-05`) calling the real `weavex mcp` server per fixture — `initialize_weavex` → `analyze_repository` → graph/dependency queries → apply+stage breaking & benign overlays → `get_breaking_changes` / `get_affected_tests` → Git Guard install + real `git commit`.
- **Scoring:** symbol/edge recall against ground truth; breakage TP/FN/FP by matching planted break symbols/categories against returned findings (benign overlay must produce **no** finding); hooks scored by real commit exit codes (breaking → exit 1 & HEAD unchanged; benign → exit 0 & new commit).
- **Agent-driven confirmation:** the agent additionally drove the **harness-registered** `mcp__weavex__*` tools itself on a demo repo (section 4) and ran a **live keyed memory** recall test (section 5).

### Per-fixture results

| Fixture | Lang | Nodes/Edges | Symbols | Deps | Break TP/FN/FP | Detected category (sev) | Guard block | Guard allow | Tests |
|---|---|---|---|---|---|---|---|---|---|
| f01-node-rest-api | js | 11 / 28 | 5/5 | 3/3 | 1/0/0 | removed-export (HIGH) | ✓ | ✓ | — |
| f02-python-flask | py | 16 / 27 | 4/4 | 2/2 | 1/0/0 | signature-breaking (HIGH) | ✓ | ✓ | — |
| f03-ts-service-layer | ts | 10 / 23 | 4/4 | 2/2 | 1/0/0 | removed-export (HIGH) | ✓ | ✓ | — |
| f04-react-components | jsx | 8 / 19 | 3/3 | 2/2 | 1/0/0 | removed-export (HIGH) | ✓ | ✓ | — |
| f05-cli-utils | js | 9 / 18 | 3/3 | 2/2 | 1/0/0 | signature-breaking (HIGH) | ✓ | ✓ | — |
| f06-lib-with-tests | js | 12 / 26 | 3/3 | 2/2 | 1/0/0 | removed-export (HIGH) | ✓ | ✓ | 1/1 |
| f07-microservices-http | js | 15 / 23 | 1/1 | 0/0 | 1/0/0 | removed-used-symbol (HIGH) | ✓ | ✓ | — |
| f08-python-data-pipeline | py | 9 / 17 | 4/4 | 2/2 | 1/0/0 | removed-used-symbol (HIGH) | ✓ | ✓ | — |
| f09-polyglot-js-py | mixed | 12 / 21 | 4/4 | 2/2 | 1/0/0 | removed-export (HIGH) | ✓ | ✓ | — |
| f10-clean-control | js | 6 / 11 | 2/2 | 1/1 | 0/0/0 | none (correct) | n/a | ✓ (control) | — |

Notes:
- **f06** is the affected-test case: removing `multiply` (used by `calc.mjs` *and* `test/math.test.mjs`) surfaced `test/math.test.mjs` with a runnable command. Edges resolved correctly even inside a `reduce` callback.
- **f07** cross-service HTTP: removing the `GET /users` route in `serviceA` while `serviceB`'s client still calls it was detected as a HIGH `removed-used-symbol` finding (the route node removed with a surviving consumer). The break was caught; the category reflects the graph's consumer-based classification rather than a dedicated API-contract label.
- **f10** clean control produced zero findings and its commit was allowed — confirming the detector does not fire on benign change.

---

## 3. What was exercised

- **Graph generation:** `analyze_repository` (full mode) on every fixture; node/edge/file counts recorded; all completed.
- **Symbol & dependency queries:** `search_symbols`, `get_node`, `get_dependencies`, `get_dependents`, `get_blast_radius`, `get_service_map`.
- **Breakage detector:** `get_breaking_changes` (staged), `get_worktree_changes` (graphDiff, paths, affectedNodes), `get_affected_tests`.
- **Hooks:** `weavex guard install --strict` + real `git commit` (pre-commit), block and allow paths, plus clean control.
- **Memory:** offline graceful degradation on all 10 fixtures; live keyed recall on the demo repo.

---

## 4. Agent-driven walkthrough (harness MCP, demo repo)

The agent integrated Weavex into the Harness as a config-only stdio bundle (`@local/weavex-mcp`, row `weavex-mcp`, module `@deepseek-ai/dsh-mcp-client`) and drove `mcp__weavex__*` directly:

1. `get_weavex_status` → uninitialized; `initialize_weavex` → ok; `analyze_repository` (full) → **15 nodes / 37 edges / 5 files**.
2. `search_symbols("getUser")` → `function:src/users.mjs:getUser`. `get_blast_radius(getUser, depth 4)` → **1 downstream consumer** (`registerRoutes`, hops 1, definite). `get_dependencies` → calls `query` (RESOLVED) + reads `users` table (INFERRED). `get_dependents` → exported by `users.mjs` + called by `registerRoutes` (RESOLVED).
3. **Planted break:** removed `getUser` from `src/users.mjs` while `routes.mjs` still imports/calls it; staged.
   - `get_breaking_changes(staged)` → **breakingCount 2**, both HIGH & confirmed: `removed-export` (surviving importer `routes.mjs`) and `removed-used-symbol` (surviving caller `registerRoutes`), each with consumers + remediation.
   - `get_affected_tests(staged)` → `test/users.test.mjs`, command `node --test test/users.test.mjs`.
   - `get_worktree_changes(staged)` → graphDiff removed `getUser`, affectedNodes `registerRoutes`, full path.
4. **Git Guard:** `guard install --strict` + `git commit` → **BLOCKED, exit 1**, HEAD unchanged (`baseline`), change still staged. Restored `getUser` from HEAD + added an unused helper → benign commit **ALLOWED, exit 0** (new commit created).
5. **Memory offline (key-free harness):** `get_session_briefing` → `available:false`; `get_task_context` → `semantic.available:false` but still returned rich local-graph evidence (currency `current`, verified); `record_engineering_memory` → `ok:false` "Local graph unaffected"; `match_skills` → empty, graceful. No crashes.

The integration was then re-pointed at the **real Weavex repository** and re-verified: `analyze_repository` → **3389 nodes / 9090 edges / 220 files**; `search_symbols("recordGuardBlock")` → `src/memory.mjs:519` plus its 4 test cases.

---

## 5. Live memory recall (keyed, via CLI)

On the demo repo with memory enabled (opt-in) and a temporary key in the environment:

1. Recorded a **decision**, a **failed_approach** (with `--why`/`--instead`), and a **verified fix**.
2. Re-planted the `getUser` break and committed → Git Guard **blocked (exit 1)** and **auto-recorded** the block as a `failed_approach`.
3. `memory sync --wait 50` → **learned 8 / 8**, pending 0, failed [].
4. `memory briefing` surfaced the decision and the guard-block attempts **with why/instead**, e.g. *"Re-export `getUser` from `src/users.mjs` or update its importers."*
5. `memory search` → `semantic.available:true`, **8 memories** recalled (e.g. "getUser is consumed by registerRoutes for GET /users/:id").
6. `memory blocks` → 1 local pre-commit block manifest entry with graph refs.
7. **Cleanup:** space erased (`erased:true, deleted:12`); `GET /v1/spaces` → `[]` (no leftover eval spaces); key file deleted; key never written to repo/logs/history.

This confirms the full CP8 loop: **blocked commit → shared memory → recalled guidance for the next agent.**

---

## 6. Honest limitations & nuances

- **Language scope:** structural parsers cover JS/TS (`.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`) and Python (`.py`). No Go/Rust/Java. The benchmark reflects this scope.
- **Name ambiguity:** a bare-name query can match multiple node kinds (e.g. a function and a same-named test case). Weavex correctly returns candidates; the harness resolves the function node id first. This is good UX, not a defect, but callers should disambiguate.
- **`get_blast_radius` vs `get_dependents`:** for direct consumers, `get_dependents` is the reliable query. In one early debug `get_blast_radius` returned 0 for a symbol with direct callers; in the controlled demo it returned the correct downstream path. Use `get_dependents` for consumer lists.
- **Cross-service classification:** f07's route removal was caught (HIGH) but classified as `removed-used-symbol` rather than a dedicated API-contract category. The break is detected; the label is consumer-based.
- **Query caps:** `search_symbols`/`get_dependents`/`get_dependencies` cap at 25 items; breaking/test reports allow ≥100. Page with `offset` for large graphs.
- **Memory is opt-in and keyed:** the harness connection is intentionally key-free (DSH scrubs `*KEY*` env), so live memory was verified via the CLI. Offline, memory tools degrade gracefully and never alter the local graph.
- **Benchmark size:** 10 small fixtures with single planted breaks. This validates correctness on controlled cases, not recall on large noisy real-world diffs.

### Measurement-harness bugs found & fixed (transparency)

These were defects in the **evaluation harness**, not in Weavex; all were corrected before final scoring:
1. `get_dependents` called with `limit:50` (max 25) → rejected; fixed to 25.
2. CLI helper lacked `cwd`, so `guard install` once targeted the wrong repo; fixed (cwd + explicit dir) and the stray hook removed.
3. f06 benign overlay accidentally restored the removed symbol → false negative; fixed to a separate unused file.
4. f06 bare-name `multiply` ambiguous (function + same-named test case); fixed by resolving the function node id first.

---

## 7. Harness integration (deliverable)

A durable, version-controlled integration artifact lives at `integrations/dsh-weavex-mcp/` (config-only DSH bundle). It is installed in the `desktop` profile as a **link** to that directory and currently points at the Weavex repository.

- **Install:** `plugin_manager install_bundle target=<repo>/integrations/dsh-weavex-mcp`
- **Re-point:** edit `cordis.patch.yml` (`args` last entry + `cwd`), then `plugin_manager set_plugin target=include:weavex-mcp enabled=true`
- **Remove:** `plugin_manager remove_bundle target=@local/weavex-mcp`

The connection is key-free; graph tools work offline and memory tools degrade gracefully. See `integrations/dsh-weavex-mcp/README.md`.

---

## 8. Reproducibility & hygiene

- Fixtures, generator, measurement harness, and demo repo were created under the system temp dir and removed after the evaluation.
- The live test space was erased; no eval spaces remain; the API key was used only via environment and deleted afterward.
- The Weavex working tree was verified clean (no active Git hooks, `HEAD == origin/main`), and the key was confirmed absent from all Git history.
- The published npm package is unaffected (the integration example is outside the package `files` allowlist).