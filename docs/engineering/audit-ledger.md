# Weavex Engineering Audit Ledger

Stabilization pass over the inherited Relio-derived codebase. Sanitized: repo-relative
paths only, no credentials, no personal machine contents.

- Inherited baseline (signed): `5f1a8ac` — "release: weavex v1.0.0 …" (43 commits; Relio heritage renamed to Weavex).
- Subsequent commits are Weavex stabilization contributions (hashes listed in the morning report).
- Workflow: AUDIT → IDENTIFY → REPRODUCE → FIX → TEST → REVIEW → COMMIT → PUSH → RE-AUDIT.
- Severity: critical / high / medium / low. Status: open / reproduced / fixed / verified.
- Parallel read-only auditors (wave 1): analyzer, frameworks, MCP, guard/change-intel, store/sync, CLI/packaging/web. Single writer (lead) integrates fixes.

## Findings

### Analyzer core (audit-analyzer) — CHECKPOINT 1

| ID | Sev | Evidence (file:line) | Root cause | Correction | Status |
|----|-----|----------------------|------------|------------|--------|
| AN-01 | high | structural-js.mjs:611,387 | `lookupBinding` null conflates shadowed vs unbound; hoisted fallback fires past a shadowed param | `isBoundInScope` guard on call + JSX fallbacks | verified (regression + controls) |
| AN-02 | high | structural-js.mjs:1037 | import fallback matches non-exported same-name decl | restrict fallback to target's actual exports | verified |
| AN-03 | high | structural-python.mjs:1791 | module-ctor inference ignores param shadowing | param shadows module var; only annotation may resolve | verified |
| AN-04 | high | detectors/semantics.mjs:954,1026 | per-file `_pythonMeta` gate never true → raw line-scan; global first-match decorator target | per-file meta + import-bound decorator resolution | open (hold for frameworks overlap) |
| AN-05 | med-high | python.mjs:1403; structural-python.mjs:1906 | unresolved suppression keyed on last segment hides other receiver | suppress by exact call site (source+line) | verified |
| AN-06 | med | structural-python.mjs:1903 | auto mode strips structural import-unresolved for syntax-error files | keep for files semantic did not cleanly process | verified |
| AN-07 | med | structural-js.mjs:330 | `module.exports.foo=` not extracted (object is member_expression) | recognize `module.exports` member assignments | verified |
| AN-08 | med | structural.mjs; typescript.mjs:170-212 | class-field arrow initializers not extracted as symbols | extract public_field/field_definition fn initializers as className-scoped methods; TS mapper handles PropertyDeclaration | verified (checkpoint 5) |
| AN-09 | med | structural-js.mjs:764 | deepest tsconfig borrowed for out-of-scope files | no covering config → no alias resolution | verified |

### CLI / packaging / web (audit-cli-web)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| CW-01 | high | cli.mjs:13-17,526,743 | `--flag=value` equals-form silently ignored → wrong CI results | normalize equals-form into two tokens before parsing | verified (checkpoint 2) |
| CW-02 | high | InstallTabs.tsx:11-20; docsPages.tsx:43,90; Footer.tsx:64 | claims npm publication; package unpublished (E404) | SITE.npmPublished release gate (false); source-first, npm/npx "coming soon" | verified (checkpoint 3) |
| CW-03 | med | cli.mjs:19-29 | unknown flags silently accepted; `status` has no `--json` | reject unknown flags; add status JSON mode | reproduced |
| CW-04 | med | integrations-cli.mjs:564 | `mcp skills remove --json` emits human text when empty | mirror `mcp remove` JSON branch | reproduced |
| CW-05 | med | integrations-cli.mjs:354,431,539,595 | `--json` exits 0 despite result errors | set exitCode=1 on any error result | reproduced |
| CW-06 | med | cli.mjs:19-29,386 | `history -1` bypasses limit validation | treat numeric `-N` as positional limit → validation error | verified (checkpoint 2) |
| CW-07 | med | cli.mjs:158,671; README:51 | `test --affected` documented no-op | implement or drop from usage/README | reproduced |
| CW-08 | med | analysis-mode.mjs:93 | doctor hardcodes tree-sitter/ts available | real load/probe check | code-confirmed |
| CW-09 | med | docsPages.tsx:233,288 | docs overclaim invalid-option exit behavior | align docs with fixed CLI | reproduced |
| CW-10 | med | explorer/App.tsx:600 | node detail attaches unrelated unresolved refs (file/name-only match) | match exact source node id; file-scoped only for file nodes | verified (checkpoint 4) |
| CW-11 | low | cli.mjs:32,386 | `history <dir>` alone parsed as limit | non-numeric first positional → directory, default limit | verified (checkpoint 2) |
| CW-12 | low | cli.mjs:743 | trailing value-less `--port` binds random port | missing-value error | verified (checkpoint 2) |
| CW-13 | low | term.mjs | no width-aware wrapping; long paths overflow | wrap/truncate to terminal width | reproduced |
| CW-14 | low | package.json | no `license` field / LICENSE file | add SPDX license + LICENSE | reproduced |
| CW-15 | low | package.json:37 | pyright (35MB) hard runtime dep though optional | move to optionalDependencies | reproduced |
| CW-16 | low | landing layout.tsx:38 | OG lacks image / twitter card | add openGraph.images + twitter | code-confirmed |
| CW-17 | low | explorer/App.tsx:453 | edge-label filter stale after live sync adds label | reconcile enabled set on graph update (new labels default enabled) | verified (checkpoint 4) |
| CW-18 | low | cli.mjs:414; sync.mjs:303 | `history 0` says "no commits" though commits exist | distinguish limit 0 from empty | verified (checkpoint 2) |

### Frameworks / services (audit-frameworks)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| FW-01 | high | detectors/backend.mjs:239 | Next middleware intercepts other services' routes | scope candidates to owning Next app | reproduced |
| FW-02 | high | detectors/backend.mjs:161,184 | global nextBasePath leaks across apps | per-app basePath from own next.config | reproduced |
| FW-03 | high | http-trace.mjs:1055; applications.mjs:1374 | compose container port collides with host port | localhost match uses published ports only | reproduced |
| FW-04 | med-high | applications.mjs:880,884 | nextEntryFiles double-prefixes middleware/proxy | push already-relative name | reproduced |
| FW-05 | med-high | detectors/async.mjs:579 | queue producer missed for CJS object-literal exports | track named props of module.exports={…}/export{x} | reproduced |
| FW-06 | med | detectors/backend.mjs:267 | Express mount prefix lacks segment boundary (/apiary vs /api) | skip only exact or prefix+'/' | reproduced |
| FW-07 | med | frameworks.mjs:468 | Express middleware mislabeled as route handler | handles only for final handler | reproduced |
| FW-08 | med-high | http-trace.mjs:2186 | httpx.Client(base_url=…) ignored → wrong same-service dest | bind client base_url per var | reproduced |
| FW-09 | med | backend.mjs:638; http-trace.mjs:1484 | internal/localhost proxy not traced; pathRewrite ignored | classify loopback proxy internal; apply rewrite | reproduced |
| FW-10 | med | http-trace.mjs:1075 | Vite object-form proxy entries missed (regex truncation) | balance-brace extract proxy object | reproduced |
| FW-11 | med | applications.mjs:1160 | two Python services under one root manifest merged | split per web-initializer boundary | reproduced |
| FW-12 | med | applications.mjs:1073,1116 | JS services under services/ absorbed into entry-less root | treat strong server initializer dir as own unit | reproduced |
| FW-13 | med-low | applications.mjs:145 | worker claims Redis connection port as listen port | exclude connection/client port patterns | reproduced |
| FW-14 | med-low | applications.mjs:1425,1439 | framework-runner script ports lost (next dev -p) | collect framework-launch script ports | reproduced |
| FW-15 | med-low | applications.mjs:886 | pages-router Next app gets no entry points | add pages/index,_app entries | reproduced |

### Git Guard / change intelligence (audit-guard)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| GG-01 | high | api-contracts.mjs:146,649 | adjacent-route inline callback misattribution (±1 line fuzzy) | exact registration line + method/path identity; unmatched → dynamic | verified (checkpoint 9) |
| GG-02 | high | api-contracts.mjs:785 | required read dropped when left operand of ANY binary expr | only strict `=` (EqualsToken) drops the read | verified (checkpoint 9) |
| GG-03 | high | git-guard.mjs:451 | new remote branch ≥2 commits → empty baseline → break allowed | rev-list --boundary --not --remotes fork point; rootless stays unbaselined | verified (checkpoint 9) |
| GG-04 | high | applications.mjs:161,34 | server filename with space → port/entry detection fails | content/init-based entry detection | in progress (frameworks) |
| GG-05 | high | api-contracts.mjs:976 | removed-endpoint surviving-consumer substring heuristic false block | strong (request/AST) vs weak (substring); weak-only → MEDIUM/inferred | verified (checkpoint 9) |
| GG-06 | high | api-contracts.mjs:781 | optional-chain receiver recorded required → false CRITICAL | optional-chain receiver reads marked optional | verified (checkpoint 9) |
| GG-07 | med | change-intelligence.mjs:24 | normalizeCodeNoise strips // inside strings → real change hidden | string-aware escape/interpolation-aware comment strip | verified (checkpoint 9) |
| GG-08 | med | change-intelligence.mjs:398 | symbolChanges.slice(0,24) silently truncates findings | iterate all symbolChanges; output caps unchanged | verified (checkpoint 9) |
| GG-09 | med | git-guard.mjs:436; cli.mjs:577 | missing remote baseline → strict pre-push exits 0 | parsePrePushRefs.incomplete; CLI strict holds exit 1 | verified (checkpoint 9) |
| GG-10 | low | change-impact.mjs | orphaned dead module (only its own test imports) | removed module + test (zero importers); buildChangeReport canonical | verified (checkpoint 9) |

### MCP / integrations (audit-mcp) — pending report
### Storage / sync / server (audit-store) — pending report

## Baseline measurements (Phase 1, isolated clones; originals untouched)

Environment: macOS, Node v26.13.1, structural mode. Scale: WeCertify (286 tracked files, 34 MB checkout).

| Metric | Value |
|--------|-------|
| CLI startup (`--version`, cold) | 0.18 s real |
| Init cold (structural) | 1.37 s analyze / 1.56 s real |
| Init warm (unchanged) | 0.24 s real |
| Graph nodes / edges | 2,372 / 7,731 |
| Unresolved references | 1 |
| Services detected | 1 (wecertify-next) |
| DB size (`project.weavex`) | 4.35 MB |
| TS parser recovery | 11 files (observable INFO) |
| Explorer build / tsc | pass / pass |
| Landing typecheck / build | pass / pass (13 pages) |
| Full test suite (baseline) | 181/181 pass |

## Audit cycles

- Cycle A (baseline): all six wave-1 audits complete (analyzer 9, CLI/web 18, frameworks 15, guard 10, store/sync 15, MCP 20 = 87 findings).
  - Checkpoint 1 (`af355f3`) = analyzer correctness (AN-01,02,03,05,06,07,09) + 13 regression tests; suite 194/194.
  - Checkpoint 2 = CLI parsing (CW-01,06,11,12,18) + 8 regression tests.
  - Checkpoint 3 (`3265d04`) = identity/docs CW-02 npm-publication release gate; landing typecheck + build pass.
  - Checkpoint 4 (`d67171a`) = explorer CW-10/CW-17; rebuilt stale tracked explorer/dist; tsc + vite build pass.
  - Checkpoint 5 (`fa4a37a`) = analyzer AN-08 class-field arrows (structural + semantic); analyzer-correctness 17/17, core 21/21.
  - Checkpoint 6 (`3297cab`) = legal CW-14 MIT LICENSE + attribution NOTICE (Relio heritage); license field; README.
  - Checkpoint 7 (`d4fb3c0`) = CI GitHub Actions workflow (Node 22/24/26 matrix; tests + builds + typechecks).
  - Checkpoint 8 (`51defa7`) = CLI `status --json` (CW-03 partial) + 3 tests; cli-parsing 11/11.
  - Checkpoint 9 (`205a487`) = guard GG-01/02/03/05/06/07/08/09/10 + Relio hook coexistence; GG-09 CLI wiring; scoped 40/40.
  - Implementation workers (disjoint write scopes, lead integrates/commits): impl-mcp (MCP-01..05,07..19 + CW-04,05 + Relio coexistence), impl-guard (GG-01,02,03,05..10 + Relio hook detection), impl-frameworks (FW-01..15 + GG-04 + AN-04), impl-store (ST-01..15 + MCP-06 + CW-08).
  - Lead lane: CLI output contract (CW-03, MCP-20), explorer (CW-10,17), identity/docs/packaging (CW-02,07,09,13,14,15,16), AN-08, security, integration, cycles B–E, morning report.
- Cycles B–E: pending.

## Verified-working (do not re-audit)

- Analyzer: determinism (fresh==incremental byte-identical), re-export/barrel/alias/namespace resolution, filename-collision safety, cross-file inheritance, Python relative/wildcard imports, anonymous default exports, generators/async, JS class decorators, interfaces/types/enums, parser resilience (missing Python/invalid tsconfig/syntax errors/empty/1MB files/spaces+Unicode), intake exclusions, ambiguity refusal.
- Frameworks: per-manifest monorepo discovery (5 units), Next App/Pages API + dynamic params, Express mounts/middleware ordering, FastAPI include_router/Depends, Flask register_blueprint, frontend consumers, DB reads/writes, env refs, queue consumer, external-origin isolation.
- Guard: all 10 mandatory scenarios pass; staged-content pre-commit; outgoing-revision pre-push (cwd-independent); existing-hook composition; idempotent install; byte-for-byte uninstall; detached/worktree/merge pushes; spaces/Unicode staged reads; cross-service dynamic-route tracing; historical diff; suggested tests.
- CLI/packaging: help/exit codes, core flows, machine-output purity (except CW-04), color/unicode gating, human spacing, flag value validation, guard lifecycle, SIGINT cleanup, real tarball + isolated/global/npx install, bin survives normalization, explorer bundled+served, exclusions clean, explorer impact-color safety (unknown dimmed not green), docs/landing mechanics.
