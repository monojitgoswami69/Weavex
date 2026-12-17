# Real-World Stress Test & Graphify Head-to-Head

**Date:** 2026-12-17 · **Weavex:** `1671973` (CP10) · **graphify:** `0.9.130` (PyPI `graphifyy`, Apache-2.0)

Goal: prove Weavex is stable and demo-ready on a **real, large, multi-service repo from the user's personal GitHub account**, verify the Git Guard hooks against complex and adversarial changes (including failures disguised as passing), stress the MCP server, and compare honestly against graphify rather than claim parity.

All repos were cloned into a **temp folder** (`$TMPDIR/weavex-realtest/`); originals never modified; push tests redirected to a **local bare repo** so the real GitHub origin was never touched. No secrets committed.

## 1. Repositories (personal account `monojitgoswami69`, not an org)

| Repo | Stack | Why chosen |
|---|---|---|
| `curio` | TypeScript / Next.js + Drizzle + AI worker; `docker-compose` services `web`, `ai-backend`, `postgres`, `db-init` | Largest personal repo (~82 MB git, 194 MB tree, 223 code files); genuine multi-service |
| `AttndX` | Python multi-module: attendance / enrollment / evaluation / recognition / storage / vision | Cross-language coverage of the Python parser on a real multi-service app |

## 2. Full analysis — output quality & stability

| Repo | Files | Nodes | Edges | Time | Peak RSS | Services |
|---|---|---|---|---|---|---|
| curio | 278 | **2,432** | **6,331** | **2.87 s** | ~678 MB | 4 (`curio`, `legacy_embedding_service`, `onnx_runtime`, `optimized-worker`) |
| AttndX | 56 | 504 | 1,411 | 0.96 s | ~286 MB | 1 |

curio's graph is **architecture-typed**, not just symbols: 984 functions, **118 routes**, **27 tables / 359 columns** (Drizzle SQL migrations parsed), 80 classes, 60 interfaces, 23 models, 20 validation schemas, 4 applications, 12 subsystems, 12 deployments, 11 entry points, 5 routers, 4 containers. 12 JSX files hit grammar errors and were **recovered gracefully** (TypeScript fallback, reported via `status --verbose`); 11,209 references stay honestly unresolved (external/dynamic). No crash, no hang; deterministic on re-analysis.

### Real-code impact (consistency CLI ↔ MCP)
- `query` (`src/lib/server/db.ts`): **181** impacted nodes @ depth 2.
- `getAuthUser` (`src/lib/server/auth.ts`): **78** direct @ depth 1, **165** @ depth 3; MCP `get_dependents` total 79, `get_blast_radius` 165 — consistent.
- Service map: 4 services, **77** cross-service links.
- Correct behaviors confirmed: `impact` uses cwd (no dir positional); `--tests` filters to test-only nodes; ambiguous names (`query`) require an exact ID.

## 3. Git Guard hooks — complex + adversarial (curio, strict, pre-commit + pre-push)

| Case | Ground truth | Breaking | Commit | Push | Verdict |
|---|---|---|---|---|---|
| benign new unused export | safe | 0 | 0 | – | correct-pass |
| remove `getAuthUser` export | breaking | 1 | **1** | – | **CAUGHT** `removed-export:HIGH` |
| add required param to `query` | breaking | 1 | **1** | – | **CAUGHT** `signature-breaking:HIGH` |
| rename + re-export alias (disguised safe) | safe | 0 | 0 | – | correct-pass (no false positive) |
| **semantic break, signature unchanged** (`return null`) | breaking | 0 | 0 | – | **MISS** (inherent static limit) |
| break + delete covering tests | breaking | 1 | **1** | – | **CAUGHT** (graph not fooled by green/deleted tests) |
| route file moved (rename disguise) | breaking | 1 | **1** | – | **CAUGHT** `removed-used-symbol:HIGH` + `api-endpoint-removed:MEDIUM` |
| optional param added (additive) | safe | 0 | 0 | – | correct-pass |
| breaking committed `--no-verify`, then push | breaking | 1 | 0 | **1** | **CAUGHT** (pre-push blocks the bypass) |

**Score: 6 breaking → 5 caught / 1 missed; 3 safe → 3 correct-pass (0 false positives).** Both hooks enforce; the guard **fails closed (exit 2)** when `weavex` is absent from PATH.

**Adversarial depth probes:** a removed export is caught via its static consumers (64 and 2 respectively), but a consumer reached **only** through `await import("./x").member` is **not** resolved into the consumer set — a real gap. The one true MISS is a pure behavioral change with an identical signature/graph: no static graph tool (graphify included) can see it.

## 4. MCP server stress (curio graph, 23 tools)

- **580 calls, 0 errors**: 120 sequential + 60 concurrent (single client) + 100 across 4 processes + 300 soak.
- Latency: sequential p50 **61 ms**, p95 2,326 ms; soak p50 63 ms, p95 2,300 ms. The p95 is **entirely `get_affected_tests`** (~2.3–2.5 s, re-analyzes per call); every other op is 60–80 ms.
- Concurrency: 60/60 and 100/100 fulfilled, no cross-talk, no crash.
- Hostile/malformed input handled gracefully: unknown tool, `limit:-5`, `depth:0`, empty symbol → proper JSON-RPC/tool errors; **1 MB query** handled; SQL/JSON-injection string → no effect (parameterized store); unknown method → `-32601`; a garbage (non-JSON) frame leaves the server alive.
- Determinism: `analyze_repository force` ×3 → identical **2,432 / 6,331** each time.
- Memory: 124 MB cold → 521 MB warm → ~0.8–1.24 GB under sustained heavy load (GC reclaims some; no failure). **Recommendation:** bounded caches / periodic restart for long-running deployments.

## 5. Head-to-head vs graphify (same clones, `--code-only`)

| Repo | Weavex nodes/edges/time | graphify nodes/links/time |
|---|---|---|
| curio (TS) | **2,432 / 6,331 / 2.87 s** | 2,089 / 5,066 / 5.86 s |
| AttndX (Python) | 504 / 1,411 / 0.96 s | **757 / 1,771 / 0.69 s** |

- **TypeScript:** Weavex extracts a richer graph (+343 nodes, +1,265 edges) in **half the time**, and parses the Drizzle SQL migrations into 27 tables / 359 columns; graphify `--code-only` left 10 SQL sources pending.
- **Python:** graphify is finer-grained (757/1,771) and faster (0.69 s). Weavex does **not** win raw Python extraction — stated plainly.
- graphify nodes are mostly generic concepts (`kind: null`) plus `module`/`external`; Weavex nodes are architecture-typed (route/table/column/application/service).

### Where Weavex genuinely surpasses graphify (the buildathon job)
graphify's own docs say: *"Treat the impact list as a starting map, not a proof that a change is safe. Dynamic and external callers may not appear."* Its command surface (`extract/update/watch/query/path/explain/affected/god-nodes/merge-graphs/…`) keeps a graph **fresh** but has **no blocking compatibility gate**. Weavex adds the layer graphify lacks:

1. **Blocking Git Guard** — pre-commit + pre-push, severity-gated, fail-closed; blocks `--no-verify` bypasses at push. (Verified above.)
2. **Breaking-change detection** — `removed-export`, `signature-breaking`, `api-contract-breaking`, `api-endpoint-removed`, `removed-used-symbol`, with consumer paths.
3. **Change Intelligence** — `get_worktree_changes` (HEAD→WORKTREE / staged / pre-push), `compare_revisions`, `get_breaking_changes`, `get_affected_tests`.
4. **Revision graph store + history** — WORKTREE/HEAD/INDEX snapshots, not a single `graph.json` at `built_at_commit`.
5. **`trace_request`** — frontend caller → endpoint → handler → downstream service/table.
6. **Geniffy memory + skills loop** — failed approaches / verified fixes, `match_skills` / `check_skills` / `record_skill_outcome`, and guard-blocks auto-remembered.

### Where graphify is better (honest)
- **~40 languages** vs Weavex's JS/TS/Python (3).
- **Per-edge provenance** `EXTRACTED / INFERRED / AMBIGUOUS`; Weavex reports unresolved counts + recovery diagnostics but not per-edge confidence tags.
- **Docs/PDF/image/video** ingestion into the same graph; Weavex is code-only.
- **Cross-repo combined graphs** (hosted up to 100 repos) + `merge-graphs`; Weavex is per-repo.
- Leiden communities + god-nodes + polished `graph.html`/`GRAPH_REPORT.md`; `affected` even lists a `dynamic_import` relation (better dynamic-import coverage than Weavex's current member resolution).

## 6. Verdict & limitations

**Demo-ready: YES.** Stable on a real 2,432-node multi-service TS repo and a Python multi-service repo; hooks enforce with **0 false positives** on safe changes and catch disguised breaks (rename-move, deleted tests, `--no-verify` push); MCP is robust under load, concurrency, and hostile input.

**"Way better than graphify" is true for the buildathon's job** — shared memory + *preventing* breaking changes across agents/services — because of the gate + contract + revision + memory layer graphify does not have. It is **not** a universal replacement: graphify is broader (languages, provenance, docs, cross-repo).

**Known limitations (do not hide in a demo):**
1. Languages: JS/TS/Python only.
2. Pure semantic/behavioral breaks with unchanged signatures are undetectable statically (shared with graphify).
3. Consumers reached only via dynamic `import().member` may be missed.
4. `get_affected_tests` re-analyzes per call (~2.3 s) — cache it.
5. RSS grows to ~1 GB under sustained heavy load — bound caches for long-running servers.
6. Single-repo graphs; no per-edge confidence tags; no docs/media ingestion.

## Reproduce
Clones + scripts live in `$TMPDIR/weavex-realtest/` (`hook-tests.mjs`, `mcp-stress.mjs`, `mcp-memprobe.mjs`, `mcp-client.mjs`, `gf-venv/`). Push tests used a local bare remote (`curio-remote.git`); origin push URL was redirected so GitHub was never written.