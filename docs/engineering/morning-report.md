# Weavex — Morning Engineering Report (Assignment Handover)

**Date:** 2026-12-14 · **Branch:** `main` · **Remote:** `git@github.com:monojitgoswami69/Weavex.git`
**Package:** `@monojitgoswami69/weavex` `1.0.0-dev.0` (unpublished dev) · **Author:** Monojit Goswami
**Baseline:** inherited Relio-derived checkout `5f1a8ac` (43 commits + tag `v0.1.5`), renamed Weavex.
**Final verified code checkpoint:** `9afb2d0` (cycle O) · **Ledger closure:** `6423ea5` · remote `main` == local HEAD.
**Status:** assignment CONCLUDED at cycle O per the owner's revised hackathon-MVP directive (2026-12-14).

---

## 1. Readiness verdict

Weavex is a **local-first code-architecture intelligence tool** (CLI + SQLite graph store + MCP
server + loopback WebGL Explorer + Next.js docs site). Across an extended autonomous
AUDIT→IDENTIFY→REPRODUCE→FIX→TEST→REVIEW→COMMIT→PUSH→RE-AUDIT effort, **152 defects** were found
and fixed across **15 audit cycles (A–O)**, each reproduced before fixing and covered by a new
regression test, in **53 signed, pushed checkpoints** (plus this handover). The full suite is
**878/878 green**; the isolated-package and flagship end-to-end verifications pass; performance was
independently re-measured on isolated real-repo clones; and the **full CI pipeline was replicated
locally under the CI environment and passes** before every code push (per the owner's directive).

**Verdict: a strong, reliable, demonstrable HACKATHON MVP baseline — ready for the next development
phase.** All of the owner's early-completion criteria are met:

- ✅ No confirmed critical defects remain.
- ✅ No confirmed high-severity defects affecting core supported workflows remain (every finding
  through cycle O is corrected and regression-tested).
- ✅ Previously implemented fixes verified (each cycle re-verified prior fixes; cycle O confirmed
  cycle-N regression-free and fixed the one N-ST-02 regression it surfaced).
- ✅ Full regression suite passes (878/878, 0 fail, 0 skipped).
- ✅ Production builds and packaging checks pass (explorer Vite build + `tsc --noEmit`; landing
  Next 16 typecheck + build; `verify:package` 724.0 kB / 62 files, isolated install+serve+impact OK).
- ✅ Core CLI, MCP, Explorer and Git workflows function correctly (flagship stages A–J pass;
  Explorer `browserErrors: 0`; Git Guard `rejectedBreakingCommit: true`; cross-surface parity).
- ✅ Remaining findings are low-impact limitations / appropriate future improvements (§9).
- ✅ Git repository clean and synchronized with `origin/main`.

Per the revised directive, **two consecutive completely clean unrestricted cycles are no longer
required**, the hard ceiling is cycle T (20), and the assignment finishes early when the above hold.
They hold at cycle O, so the assignment concludes here. Cycles P–T objectives (regression /
real-world / integration / release-readiness / closure) were already satisfied by the A–O
verification record and the final release-readiness checks; no further unrestricted audits were
launched. The actual hackathon innovation (Geniffy integration, hybrid retrieval, persistent
engineering memory, context optimization, cross-agent continuity) can now begin on this foundation.

---

## 2. Audit cycles & statistics

| Cycle | Scope | New high | Fix commit |
|-------|-------|----------|-----------|
| A (baseline) | 6 wave-1 audits (analyzer, CLI/web, frameworks, guard, store/sync, MCP) | 87 findings (mixed sev) | `af355f3`…`e779361` |
| B | 3 read-only reviewers | 8 (F1–F5, H1–H2, SEC-01) | `136c83f`, `cc1b4c3` |
| C | 3 reviewers | 3 (C-H2-01, C-SEC-02, C-CFG-01) | `bf8b583` |
| D | 3 reviewers | 6 (D-AN-01/02, D-HT-01, D-AS-01, D-H2-01, D-CFG-01) | `fd682b7` |
| E | 3 reviewers | 4 (E-H2-01/02, E-DIFF-01, E-AS-01) | `fd4599c` |
| F | 3 reviewers | 4 (F-AS-01/02, F-DIFF-01, F-CFG-01) | `43be515` |
| G | 3 reviewers | 5 (G-AS-01..04, G-DIFF-01) + app-manifests bonus | `4abd9d1` |
| H | 3 reviewers | 3 (H-AS-01, H-DIFF-01/02) | `a79bdf2` |
| I | 3 reviewers | 5 (I-AS-01/02/03, I-DIFF-01, I-SEC-01) | `d3ab46f` |
| J | 3 reviewers | 4 (J-AS-01, J-1, J-2, J-3) | `57fb28d` |
| K | 3 reviewers | 5 (K-AS-01, K-1/2/3/4) | `82743e4` |
| L | 3 reviewers | 6 (L-1..L-6) | `a0fb86d` |
| M | 3 reviewers | 4 (M-AN-01/02, M-ST-01/02) | `f162842` |
| N | 3 reviewers | 4 (N-AN-01, N-HT-01, N-ST-01/02) | `522cc0d` |
| O | 3 reviewers (FINAL) | 4 (O-AN-01, O-ST-01, O-ST-02, O-1) | `9afb2d0` |

**Total fixed: 152** = 87+8+3+6+4+4+5+3+5+4+5+6+4+4+4. Plus **3 CI-only test fixes**
(CI-01/02/03, not product defects: PTY inherits `NO_COLOR`; `git init` default branch;
machine-specific Python path).

Every fix was **reproduced before fixing** and covered by a **new regression test** (no existing
assertion weakened; one *invalid* M-ST-02 fixture was corrected in cycle O — `load = other.fetch`
now imports `other` so the chain alias genuinely resolves — benign assertion unchanged). Full
evidence, root causes, and per-finding status live in [`audit-ledger.md`](./audit-ledger.md)
(repo-relative paths only; sanitized).

**Regression-chain note (honest):** the Python change-intelligence break-check and the Celery/beat
line scanners were the most persistent defect sources (J/K/L/M/N/O). Several findings were
regressions from the immediately prior fix (I-AS-02→J-AS-01→K-AS-01; I-SEC-01→J-1;
J-2/J-3→K-1/2/3→L-1/2/3→M-ST-01/02→N-ST-02→O-ST-01). Each was caught by the next fresh cycle and
fixed at the root. These components now use the analyzer's **resolved ground truth** (resolved
imports/exports, per-name `resolvedFile`, persisted `_pythonMeta`, validated alias targets,
intact-identity break detection, string-faithful Python sanitization) rather than heuristics —
which closed the regression class. Cycle O's fixes are general (transitive re-export follow,
form-agnostic CJS discovery, intact-identity gates), not special-case accumulation.

---

## 3. Corrections by subsystem (with commit hashes)

| Subsystem | Findings | Key corrections | Checkpoints |
|-----------|----------|-----------------|-------------|
| Analyzer core | AN-01..09, F1–F5, D-AN, E-H2, M-AN-01/02, N-AN-01, O-AN-01 | fabricated call edges removed; class-field arrows; scope-aware Python imports; CJS object-literal exports; parser-based comment stripping; per-name `resolvedFile` bindings; bare-name + transitive (cycle-safe) Celery re-export follow | `af355f3`, `fa4a37a`, `136c83f`, `fd682b7`, `fd4599c`, `f162842`, `522cc0d`, `9afb2d0` |
| Celery / schedulers / HTTP | D-AS-01, E-AS-01, F-AS-01/02, G-AS-01..04, H-AS-01, I-AS-01/02/03, J-AS-01, K-AS-01, N-HT-01 | `{funcs,names}` separation; module-qualified priority; custom `name=` beat; cross-owner; re-export packages; multiline/stacked decorators; APScheduler multiline; quote-aware brace scanner; string-faithful `sanitizePythonLines`; bare/aliased Python HTTP receivers via import bindings | `fd682b7`…`82743e4`, `522cc0d` |
| Frameworks/services | FW-01..15, GG-04, AN-04 | per-app Next base path/middleware scoping; compose container vs host ports; Express mount boundary; CJS queue producers; Python service splitting; script ports | `cc16c38` |
| Git guard / change intel | GG-01..10, H2, E/F/G/H/I-DIFF, J-2/J-3, K-1/2/3/4, L-1/2/3, M-ST-01/02, N-ST-01/02, O-ST-01/02, O-1 | exact route identity; strict read-drop; remote fork-point baselining; rename break-check (JS+Python); deleted-module guard (ESM + CJS require all forms + Python); export-surface gate; AFTER-resolved ground truth; validated alias targets; intact-identity break detection (auth-path safe); parser-based `formattingOnly` | `205a487`, `136c83f`, `fd4599c`…`9afb2d0` |
| Store / sync / server | ST-01..15, H1, SEC-01, CW-20, C-SEC-02, I-SEC-01, J-1, L-4, L-6 | bounded sync retries; corrupt-store quarantine + `quick_check` recovery; stamp-keyed WORKTREE cache; idle-watcher reduction; retention pruning; targeted facts sanitization; SSE redaction; loopback Host/Origin anti-rebinding; static traversal hardening; served snapshot carries sanitized facts; `_pythonMeta` persisted + sanitized → fresh+persisted parity | `8a47ad9`, `4f72a58`, `ebadb02`, `d4827ae`, `bf8b583`, `d3ab46f`, `57fb28d`, `a0fb86d` |
| MCP / integrations | MCP-01..20, CW-04/05, L-5 | compact JSON; arg-schema validation; tokenized ranked search; blast-radius `pathRefs`; concurrent ordered dispatch; protocol echo; client-config correctness; OpenCode schema-correct flat `mcp.<name>`/`enabled`; Relio coexistence | `89b1cd9`, `e56b0c2`, `a0fb86d` |
| CLI / packaging / web | CW-01..20 | equals-form flags; unknown-flag rejection; `status --json`; `--version`; `mcp serve` alias; width wrapping; npm-publication gate; MIT LICENSE/NOTICE; pyright optional; dev version; OG/twitter; CI matrix | `6301c37`, `3265d04`, `51defa7`, `e56b0c2`, `7093cab`, `96deb0e`, `3297cab`, `d4fb3c0` |
| Config editor (TOML/JSONC) | C-CFG-01, D-CFG-01, F-CFG-01, G-AS TOML | quote-aware key-path/assignment parsing; implicit `mcp_servers.weavex`; escape-aware string close; dropped-unrelated-table safety net; multiline escapes | `bf8b583`, `fd682b7`, `43be515`, `4abd9d1` |
| Explorer | CW-10, CW-17 | node-detail refs scoped to selected node; edge-label filter reconciled on live sync; rebuilt stale `dist` | `d67171a` |
| Verification tooling | CI-01/02/03 | flagship script aligned to redesigned UI/CLI; CI-only test portability fixes | `cc1b4c3`, `a716ef6`, `1a61d47` |

---

## 4. Test coverage

| Stage | Passing tests |
|-------|---------------|
| Baseline | 194 |
| Cycle A (cp12) | 294 |
| CLI/security/packaging (cp17) | 306 |
| Cycle B | 350 |
| Cycle C | 370 |
| Cycle D | 433 |
| Cycle E | 472 |
| Cycle F | 527 |
| Cycle G | 558 |
| Cycle H | 588 |
| Cycle I | 629 |
| Cycle J | 669 |
| Cycle K | 702 |
| Cycle L | 751 |
| Cycle M | 794 |
| Cycle N | 829 |
| **Cycle O (final)** | **878** |

- **Full suite: 878/878 pass, 0 fail, 0 skipped** (lead-verified; ~50 s). **94 test files.**
- Determinism asserted: fresh == incremental byte-identical (incl. `_pythonMeta`); edit-then-revert == fresh.
- **Fresh + persisted parity** asserted for the Python/CJS break-checks (CLI/MCP/served after sync).
- Run: `env -u NO_COLOR TERM=xterm-256color npm test` (harness sets `NO_COLOR=1`/`TERM=dumb`).
- **CI replication (owner directive):** before every code push the full `.github/workflows/ci.yml`
  pipeline is replicated locally under the CI env (`NO_COLOR=1 TERM=dumb`, default branch `master`):
  `npm ci` (root/explorer/landing) → `build:explorer` → explorer `tsc --noEmit` → landing `typecheck`
  → landing `build` → `npm test`. **All 8 steps pass** for cycles J/K/L/M/N/O (logs `/tmp/ci-repl-*.log`).
  Only Node v26.13.1 is available locally (CI matrix 22/24/26); `gh` is unauthenticated, so the owner
  confirms the actual GitHub Actions runs. Docs-only commits (ledger/report) do not change code, so
  the pipeline result is unchanged from the last verified code checkpoint (no redundant re-run).

---

## 5. MCP server — before / after

| Aspect | Before | After |
|--------|--------|-------|
| Tool payloads | pretty-printed, null-bloated | compact JSON; `briefNode` omits nulls |
| Arg validation | none (`limit:0`, `depth:1000` accepted) | `validateToolArgs` enforces types/ranges/enums/required |
| Search | literal substring, iteration-order, silent truncation | tokenized + stopword-drop + AND-match, relevance-ranked, `total/truncated/offset` |
| Change report | unbounded arrays (120 files → 47 KB) | capped collections + truncation map + `limit/offset` (max 100) |
| Blast radius | inline duplicated paths | `results[].path` indices into a deduped top-level `pathRefs` |
| Dispatch | sequential (head-of-line blocking) | concurrent dispatch, ordered writes |
| Protocol | pinned version | echoes `2024-11-05 / 2025-03-26 / 2025-06-18`; `serverInfo.version` reads package.json |
| Status | never signaled staleness | live fingerprint vs worktreeKey → `stale` + `nextStep` |
| `trace_request` | empty downstream for inline handlers | sha-verified file-scoped line-range fallback |
| Source slices | — | root-contained + hash-verified (no traversal) |
| Python/CJS break parity | served report hid Python breaks; CJS require/auth-path breaks hidden | **served `/api/changes` + SSE == CLI/MCP** (sanitized facts carried; intact-identity gates; persisted parity) |
| Client configs | Copilot/OpenCode/Codex/Antigravity errors | scope-aware correct formats; OpenCode flat `mcp.<name>`/`enabled` per official schema; absolute root args; Relio report-only coexistence |

Verified by `mcp-audit-fixes` + `integrations-audit-fixes` + `integrations-cycle-l` + stdio JSON-RPC
round-trips + a 42-payload credential-egress sweep across all endpoints/SSE/14 tools (0 leaks).

**OpenCode schema note (honest):** the official `https://opencode.ai/config.json` has *evolved* — it
now defines an `mcp.servers` (Encoded/`disabled`) form and marks the flat `mcp` map `deprecated`
(but still valid). Weavex writes the **flat** form because it is schema-valid under both versions
and is what the audited OpenCode runtime reads; the destructive migration that deleted working flat
configs was removed. A pre-existing orphan `mcp.servers.weavex` is left non-destructively. Supporting
the new Encoded format / runtime-version detection is a documented future enhancement.

---

## 6. Performance (independently re-measured, isolated clones; originals untouched)

Method: `git clone --no-hardlinks` into `$TMPDIR`; Node v26.13.1; auto mode.

| Metric | Baseline (Phase 1) | Verified now | Delta |
|--------|--------------------|--------------|-------|
| WeCertify cold sync (auto) | 8591 ms | **2470 ms** | ~3.5× faster |
| WeCertify files / nodes / edges | 286 / 2372 / 7731 | 286 / 2373 / 8232 | +1 node/+edges (framework corrections) |
| Warm node lookup | — | 0.11 ms | sub-ms |
| Warm search | — | 0.10 ms | sub-ms |
| Warm graph load (direct `store.load`, uncached) | — | 54.7 ms | server ST-02 stamp cache avoids re-parse/request |
| siksha-saathi (Python) cold sync | — | 2594 ms | 278 files / 2432 nodes / 6331 edges |

Store-worker micro-benchmarks (isolated): graph/node/search 119.3/61.0/59.4 → 16.1/2.76/0.17 ms;
idle 11 s sync spawns 28 → 4; `entryReach` n=400 953 → 4.0 ms (~238×); continuous-edit sync
TIMEOUT@4 s/67 previews → 2.78 s/1 preview; TS reuse after external write 144 ms/reused=false → 58 ms/reused=true.

**Explorer (headless Playwright, real WeCertify clone):** 2373 nodes/8232 edges; canvas 138 ms;
overview ready 325 ms; full detail 118 ms (`fullDetailMatch=true`); search 45 ms; pan/zoom median
16.7 ms (60 fps, 0 frames >33 ms); heap 11 MB; **0 console/page errors**. Screenshots:
`$TMPDIR/weavex-shots/wecertify-{overview-dark,subsystems-dark,modules-dark,selected,light}.png`.
Flagship stage I_timeMachine re-confirmed `browserErrors: 0` at the final checkpoint.

**Packaging (final):** `verify:package` pass — tarball **724.0 kB** packed / **2.3 MB** unpacked /
**62 files**; isolated install + serve (`http://127.0.0.1:54270`) + impact (2 results) OK.
**Flagship (final):** all stages A–J pass (`A_startup` 47 nodes; `B_breaking` exit 1, 3 consumers;
`C_impact`; `D_parity` breakingChanges 1; `E_G_repair` rejectedBreakingCommit true, repaired exit 0;
`H_commit`; `I_timeMachine` browserErrors 0; `J_cleanup` exit 0).

No performance regressions were introduced by the correctness fixes; cold sync improved ~3.5×.

---

## 7. Security & privacy review

- **Local-first / no egress:** no telemetry/analytics; `fetch`/`axios` references in source are static
  analysis of *user* code, not network calls by Weavex.
- **Loopback only:** server binds `127.0.0.1`; `--host 0.0.0.0` rejected. **SEC-01** Host/Origin
  allowlist (403 on mismatch) blocks DNS-rebinding exfiltration.
- **Traversal:** static-file containment requires a path separator (CW-20); encoded battery blocked;
  MCP source slices root-contained + hash-verified; malformed URIs tolerated (SPA fallback).
- **Injection:** git argument injection via MCP/HTTP blocked (`ls-tree` rejects option-like revs;
  `git diff-tree --output` write primitive unreachable; stored revisions SHA-validated).
- **Privacy / sanitization:** secrets (`sk_live_`, connection strings, Bearer, `ghp_`, query tokens,
  protocol-relative userinfo) redacted through sanitize/store round-trip. **J-1** targeted facts
  sanitization (specifier/source/module only — never structural ids/paths). **I-SEC-01** closed the
  `_fileFacts` production-point bypass. **L-4/L-6** carry sanitized facts into served snapshots and
  persist `_pythonMeta` with `imports[].module` redaction. **O-1** made break detection robust to
  id redaction (intact-identity gates) so auth-style paths cannot hide a break. Sanitize is DAG-safe
  and idempotent; legitimate specifiers stay byte-identical. A 42-payload egress sweep (all endpoints,
  SSE, 14 MCP tools) shows **0 raw credential leaks**. (Disclosed safe-direction over-redaction:
  `sanitizeString` mangles node-id/path strings containing `Basic Xxxxxxxxx` — consistent, edges
  remap; break detection now uses intact identity so resolution/guard are unaffected.)
- **XSS:** no `innerHTML`/`dangerouslySetInnerHTML`/`eval`; React escaping + `encodeURIComponent`;
  sigma canvas-only; external links `noopener noreferrer`; landing static-only.
- **Config integrity:** atomic writes + `.bak`; JSONC comments/other servers preserved; malformed
  configs refused untouched; skills marker-protected; concurrent install → valid TOML, one weavex
  section, unrelated tables preserved; OpenCode no longer destroys working configs.

---

## 8. Commit list (53 signed checkpoints, baseline `5f1a8ac` → `6423ea5`; + this handover)

All commits GPG-signed (`%G?`=G, key `D023D725C2957D50`); remote `main` == local HEAD; no
force-push, no history rewrite, no empty commits. Each code checkpoint was pushed only after the
full local CI-pipeline replication passed.

```
af355f3 fix(analyzer): eliminate fabricated call edges and preserve unresolved evidence
6301c37 fix(cli): honor --flag=value form and correct history/port argument handling
3265d04 docs(web): gate npm install claims behind a release flag (package unpublished)
d67171a fix(explorer): scope unresolved refs to selected node; reconcile edge-label filter on sync
fa4a37a fix(analyzer): extract class-field function/arrow initializers as method symbols (AN-08)
3297cab chore(legal): add MIT LICENSE and attribution NOTICE (CW-14)
d4fb3c0 ci: add GitHub Actions workflow (Node 22/24/26 matrix)
51defa7 feat(cli): add status --json machine-readable output (CW-03)
205a487 fix(guard): contract accuracy, pre-push baselining, change-report correctness
97ebfca docs: record checkpoints 6-9 and guard GG findings in audit ledger
89b1cd9 fix(mcp): tool correctness, payload bounds, schema validation, client configs
7697f23 docs: populate MCP/store finding tables; record checkpoint 10 and CW statuses
cc16c38 fix(frameworks): service/route/port detection accuracy (FW-01..15, GG-04, AN-04)
dad7a61 docs: mark FW-01..15, GG-04, AN-04 verified; record checkpoint 11
8a47ad9 fix(store): sync resilience, server caching, store integrity, sanitize, config editor
e779361 docs: mark ST-01..15, MCP-06, CW-08 verified; record checkpoint 12 (full suite 294/294)
4f72a58 fix(cli,mcp): consume null-sync and corrupt-store contracts (ST-01/ST-08)
e56b0c2 feat(cli): output contract — reject unknown options, mcp serve alias, --version
7093cab chore(packaging,docs): dev version, optional pyright, OG image, exit-code docs
96deb0e fix(cli): width-aware terminal wrapping (CW-13)
ebadb02 fix(server): harden static-file serving (CW-20)
ed80f7e docs: ledger checkpoints 13-17, CW/MCP verified, independent perf
d4827ae fix(server): validate loopback Host/Origin to block DNS-rebinding (SEC-01)
136c83f fix(analyzer,store): cycle B correctness — scope-aware imports, CJS exports, recovery, regex-aware diff
cc1b4c3 test(flagship): align verification script with current UI/CLI; ledger cycle B verified
bf8b583 fix(store,server,config): cycle C correctness — regex statement-position, SSE redaction, TOML integrity
888c7ae docs: record cycle C findings verified at checkpoint 22
fd682b7 fix(analyzer,store,config): cycle D correctness — Python scope, Vite rewrite, dotted imports, Celery, regex default, implicit TOML
392fb9f docs: record cycle D findings verified at checkpoint 24
fd4599c fix(analyzer,store): cycle E correctness — parser-based comment stripping, rename break-check, Celery cross-owner
bd00768 docs: record cycle E findings verified at checkpoint 26
43be515 fix(analyzer,store,config): cycle F correctness — Celery custom-name/priority, rename reference-scan, TOML multiline escapes
f7710cc docs: record cycle F findings verified at checkpoint 28
4abd9d1 fix(analyzer,store): cycle G correctness — Celery delay/beat separation, aliased-export names, TOML escapes
1d4b6ab docs: record cycle G findings verified at checkpoint 30
a79bdf2 fix(analyzer,store): cycle H correctness — Celery key-namespace separation, default-export public names
257cf80 docs: record cycle H findings verified at checkpoint 32
a716ef6 test: fix CI-only failures (TTY color inherits NO_COLOR; GG-09 default branch)
1a61d47 test: drop machine-specific Python path from config-editor c/d/f validators
d3ab46f fix: cycle I — multiline scheduler scanners, default-export surface gate, _fileFacts sanitizer bypass
cecfd49 docs: record cycle I findings + CI-only test fixes
57fb28d fix: cycle J — quote-aware beat scanner, sanitizer over-redaction crash, Python rename + module-deletion guard gaps
083c780 docs: record cycle J findings verified at checkpoint 38
82743e4 fix: cycle K — string-faithful Python sanitizer, AFTER-ground-truth rename/deletion break-checks
bc9037e docs: record cycle K findings verified at checkpoint 40
a0fb86d fix: cycle L — resolved-ground-truth Python break-checks, served facts, OpenCode schema, _pythonMeta persistence
85aed9e docs: record cycle L findings verified at checkpoint 42
f162842 fix: cycle M — per-name resolvedFile bindings, CJS-aware survivor export check, assignment-alias compat
3b7b2d8 docs: record cycle M findings verified at checkpoint 44
522cc0d fix: cycle N — bare-name Celery re-export, Python HTTP bare/aliased receivers, CJS require deletion guard, removal-context alias
c26b8f4 docs: record cycle N findings verified at checkpoint 46
9afb2d0 fix: cycle O — transitive Celery re-export, validated removal-alias, form-agnostic CJS deletion guard, intact-identity break detection
6423ea5 docs: record cycle O findings and conclude assignment at checkpoint 48
```

---

## 9. Limitations, deferrals & future improvements (honest)

**Accepted limitations (appropriate for a hackathon MVP; static analysis has inherent limits):**

- **MIT license is provisional** (`LICENSE` + `NOTICE` attribute Relio heritage, baseline `5f1a8ac`).
  **Owner must confirm** the license choice before any publication.
- **Package unpublished by design:** version `1.0.0-dev.0`, `SITE.npmPublished=false`. No npm publish
  or website deploy was performed (out of scope).
- **OpenCode schema evolution:** flat `mcp.<name>` retained (valid, audited-runtime form); the new
  `mcp.servers` Encoded format / runtime-version detection is a future enhancement; orphan
  `mcp.servers.weavex` left non-destructively.
- **Static-analysis uncertainty is reported, not fabricated:** occasional unresolved relationships,
  dynamic/non-literal `require`, `require.resolve`-only, `export *` re-export survivors (conservative),
  dotted-import head→leaf same-name collision, namespace-package (PEP-420) exotic layouts,
  `requests.Session()` constructor tracking, one-liner-`def` async-call skip, nested-kwargs `'task'`
  phantom, comment/string regex phantom in the HTTP fallback, `get(url=…)` keyword bare-verb miss,
  `from requests import *` bare verb, beat name referencing a re-export facade. These are documented
  in the ledger with practical justification and deferred (diminishing returns / uncommon patterns).
- **Medium/low deferrals** (full list in ledger): ST-02 adjacency-cache; ST-15 `baseText` not wired;
  FW-08 `keepText` drops `://`; `.py` naive `#`-strip; MCP `-32602/-32603` SHOULD-level; CLI `--json`
  no-sanitize; `serve --port=` empty→random; terminal-escape OSC/CSI in `history` (terminal-gated);
  `/api/changes?base=--help` fabricated all-added (invalid-ref garbage-in); `.weavexignore` `**` glob
  + no watcher refresh; `sanitizeString` node-id/path over-redaction of `Basic Xxxxxxxxx`
  (safe-direction; break detection now intact-identity-based); exotic invalid-URL specifier forms.
- **Out of scope (not reintroduced):** Geniffy, semantic memory, embeddings, vector DBs, AI
  chat/enrichment, cloud sync, monetization. Removed `enrich`/`--enrich*`/`--symbol` stay removed;
  `ask` does not exist. These are the NEXT development phase, not part of this stabilization.
- `test/live-ai.test.mjs` is a stale filename for an on-demand analysis/sync/guard test (not AI chat);
  optional low-priority rename.

**No known critical/high defect affecting a core supported workflow remains unfixed at HEAD.**

---

## 10. Verified development commands (begin further development)

```sh
# Root tool (Node >= 22.13.0; tested on v26.13.1)
npm ci
env -u NO_COLOR TERM=xterm-256color npm test          # full suite (878/878)
npm run build:explorer                                # Vite + sigma WebGL Explorer
npm run verify:package                                # npm pack + isolated install + serve + impact
npm run verify:flagship                               # end-to-end demo (stages A–J)
npm run benchmark:render                              # headless Playwright render (set WEAVEX_RENDER_REPOS)

# Full CI pipeline replication (owner directive — run before every code push)
export NO_COLOR=1 TERM=dumb GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=init.defaultBranch GIT_CONFIG_VALUE_0=master
npm ci && npm --prefix explorer ci && npm --prefix landing-page ci
npm run build:explorer
(cd explorer && ./node_modules/.bin/tsc --noEmit -p tsconfig.json)
npm --prefix landing-page run typecheck && npm --prefix landing-page run build
npm test                                              # all 8 steps must pass

# Explorer (private weavex-explorer)
cd explorer && npm ci && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && npm run build

# Landing (private weavex-website; Next 16 — read node_modules/next/dist/docs before new APIs)
cd landing-page && npm ci && npm run typecheck && npm run build

# CLI smoke
node src/cli.mjs --version                            # 1.0.0-dev.0
node src/cli.mjs init <repo> && node src/cli.mjs status <repo> --json
node src/cli.mjs serve <repo> --no-open               # loopback Explorer + SSE
node src/cli.mjs mcp serve <repo>                     # MCP stdio server
node src/cli.mjs check <repo> --strict --json         # Git Guard breaking-change gate
```

**Next development phase (the actual hackathon innovation):** Geniffy integration, hybrid retrieval,
persistent engineering memory, context optimization, cross-agent continuity. This stabilization
established the reliable graph/store/MCP/Explorer/Git foundation those features build on.

**Standing constraint honored:** `/Users/monojitgoswami/projects/HackOdisha6` was never touched;
all work occurred in `/Users/monojitgoswami/projects/Weavex` and isolated `$TMPDIR` fixtures.
Real-repo profiling used `git clone --no-hardlinks` (originals unmodified).

---

*Assignment concluded at cycle O (15 cycles A–O, 152 defects fixed, 878/878 tests, 53 signed
checkpoints). The repository is a reliable, maintainable, thoroughly tested, demonstrable hackathon
MVP baseline with documented limitations, synchronized with `origin/main`, ready for the next
development phase.*