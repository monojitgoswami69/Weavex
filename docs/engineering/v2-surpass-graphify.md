# Weavex v2 — Surpassing graphify on engineering depth

**Goal (user, turn 24):** make Weavex a clear winner versus graphify by (1) adding
fundamental language engines built thoroughly, (2) making the TS/Python engines
richer and faster, (3) attaching more provenance/metrics/data to every node,
(4) upgrading impact lists, and (5) shipping a groundbreaking differentiator.

This document records what was built, the real-world evidence, and an honest
comparison. All work is deterministic and local (SQLite + Git); no embeddings,
vector DB, chat UI, or AI enrichment.

## 1. What changed

### Fundamental language engines (new)
A pluggable multi-language framework (`src/multilang.mjs`) plus five thorough
engines, each extracting definitions, imports, calls, and inheritance with
language-aware import resolution:

| Language | Engine | Import resolution | Heritage |
| --- | --- | --- | --- |
| Go | `src/lang/go.mjs` | nearest `go.mod` module path → dir | struct/interface |
| Java | `src/lang/java.mjs` | fully-qualified name → package-verified `.java` | extends / implements |
| C | `src/lang/c.mjs` | `#include "local.h"` relative + root; system → external | — |
| C++ | `src/lang/cpp.mjs` | quoted include relative + root; namespaces/classes | base classes |
| Rust | `src/lang/rust.mjs` | `Cargo.toml` crate root; `crate::`/`self::`/`super::` | `impl Trait for Type` |

Each engine emits provenance-tagged edges: same-file calls `EXTRACTED`,
cross-file unique-name calls `INFERRED`, ambiguous names left honestly
unresolved. The intake eligibility gate (`src/intake.mjs`), app discovery,
contexts, and workspace detectors were extended so these files actually flow
through the pipeline on real repos (this gate was the missing link — without it
the engines parsed nothing outside `main.go`).

### Richer TS/Python
- **Dynamic `import()` member resolution:** `const m = await import('./auth'); m.getAuthUser()`
  now resolves to a `calls` edge on the exported symbol (previously a blind spot).
  `await_expression` is unwrapped and dynamic-import namespace bindings are tracked
  (`src/structural-js.mjs`). Re-export chains were already followed transitively.

### More data on every node and edge
- **Per-node metrics** (`src/metrics.mjs`): `fanIn`, `fanOut`, `degree`,
  `weightedFanIn`, `testCount`, `tested`, `provenance` profile, `confidence`,
  `complexity` (cyclomatic estimate), and normalized `centrality`.
- **Per-edge confidence** derived from provenance (OBSERVED 1.0 → UNRESOLVED 0.2)
  plus an evidence bump; graph-level `avgConfidence`, `testedRatio`, `topCentral`.
- **Correct ecosystem labels:** external imports are labelled `go` / `cargo` /
  `maven` / `system` by source language instead of always `npm`
  (`src/detectors/workspace.mjs`). Go stdlib is `extpkg:go:fmt`, not `extpkg:npm:fmt`.

### Upgraded impact lists
`src/impact.mjs` results now carry per-hop numeric `confidence` and a
`pathConfidence` (min along the path), alongside the existing per-hop
`relations` (provenance + evidence), `crossService`, `isTest`, and `applications`.

### The differentiator: quantified change-risk (graphify disclaims this)
`src/risk.mjs` + MCP tool `assess_change` + CLI `weavex risk <symbol>` compute a
**0–100 risk score and verdict** (`low`/`moderate`/`high`/`critical`) from six
graph-derived factors — blast size, hub centrality, cross-service spread,
test-coverage gap, uncertainty (share of inferred paths), and complexity — and
return **explainable proof paths** (per-hop provenance + confidence + file:line)
plus concrete recommendations. graphify explicitly states its impact map is "not
a proof that a change is safe"; Weavex provides quantified, explainable guidance
*and* a blocking Git Guard gate.

## 2. Real-world evidence

Cloned into temp only; originals untouched; no pushes to real origins.

| Repo | Lang | Files | Nodes | Edges | Time | Services | Top symbol risk |
| --- | --- | --- | --- | --- | --- | --- | --- |
| curio | TS | 278 | 2,432 | 6,331 | 2.35s | 4 | `query` fanIn 94 → **71 critical** (blast 181) |
| AttndX | Python | 56 | 504 | 1,411 | 1.02s | 1 | `get` fanIn 35 → **67 high** (blast 63) |
| yoink | Go | 144 | 1,210 | 3,357 | ~0.4s | 1 | `Infer` fanIn 19 → **53 high** (blast 21, complexity 14) |

curio avgConfidence 0.88 / testedRatio 0.06; AttndX 0.86 / 0.14.

### Go head-to-head (yoink, 110 Go files)
- **Weavex:** 1,210 nodes / 3,357 edges — 832 functions, 107 structs, 12 interfaces,
  57 correctly-labelled Go external packages, architecture-typed, ~0.4s.
- **graphify 0.9.130 (`--code-only`):** 1,288 nodes / 4,507 edges / 63 communities.
  Comparable coverage; graphify adds community/concept nodes, Weavex adds typed
  architecture + metrics + risk + a blocking gate.

### Polyglot pipeline
A single `analyze()` over a Go+Java+C+C+++Rust repo extracts every language's
functions/classes/interfaces with provenance + confidence + metrics
(`test/multilang-integration.test.mjs`).

## 3. Test evidence
Full suite: **1,050 tests, 1,048 pass, 0 fail, 2 skipped** (`node --test test/`).
New suites: `metrics`, `multilang-go`, `multilang-java` (8), `multilang-c` (13),
`multilang-cpp` (10), `multilang-rust` (13), `multilang-integration` (4),
`dynamic-import` (2), `risk` (3). MCP surface is now **24 tools** (added
`assess_change`); the tool-count test is dynamic.

## 4. Honest limitations
- Name-based (not type-bound) call resolution for the new languages: ambiguous
  names stay unresolved; macros (C/C++), `macro_invocation!` (Rust), and method
  references (Java `Svc::helper`) are not captured as calls.
- The risk score is **guidance grounded in the graph, not a formal proof of
  safety**; semantic changes that preserve a signature (e.g. `return null`) remain
  an inherent static-analysis limit.
- graphify still leads on breadth (~40 languages), docs/PDF/media ingestion,
  cross-repo merge, and Leiden communities / graph.html visualization. Weavex
  leads on the buildathon job: blocking gate, breaking-change detection, Change
  Intelligence, revision store, `trace_request`, Geniffy memory/skills, and now
  quantified change-risk with proof paths.

## 5. Commits (signed, pushed to `origin/main`)
- `da7021e` feat(metrics): per-node metrics + per-edge confidence
- `784467c` feat(lang): multi-language framework + Go engine
- `cd2a312` feat(risk): change-risk score + verdict + proof paths (MCP + CLI)
- `0ba884a` feat(js): dynamic import() namespace member resolution
- `e51d166` feat(lang): Java/C/C++/Rust engines registered + polyglot test
- `a9f94ef` fix(intake): admit new-language files + manifests through the gate
- `2ea40cd` fix(workspace): ecosystem-aware external-package labels; pipeline v14

## Sources (graphify)
- https://docs.graphify.com/open-source/overview
- https://graphify.com/blog/best-code-graph-tools-2027
- https://github.com/graphify-Labs/graphify