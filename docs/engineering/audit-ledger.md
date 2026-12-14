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
| AN-04 | high | detectors/semantics.mjs:954,1026 | per-file `_pythonMeta` gate never true → raw line-scan; global first-match decorator target | per-file AST meta + same-file/import-bound decorator resolution | verified (checkpoint 11) |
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
| CW-03 | med | cli.mjs:19-29 | unknown flags silently accepted; `status` has no `--json` | status --json (cp8) + comprehensive unknown-flag allowlist rejection; `--version`/`-V` handler | verified (checkpoint 14) |
| CW-04 | med | integrations-cli.mjs:564 | `mcp skills remove --json` emits human text when empty | empty-remove emits JSON | verified (checkpoint 10) |
| CW-05 | med | integrations-cli.mjs:354,431,539,595 | `--json` exits 0 despite result errors | markErrorExit sets exitCode=1 on any error result | verified (checkpoint 10) |
| CW-06 | med | cli.mjs:19-29,386 | `history -1` bypasses limit validation | treat numeric `-N` as positional limit → validation error | verified (checkpoint 2) |
| CW-07 | med | cli.mjs:158,671; README:51 | `test --affected` documented no-op | dropped (test already lists affected tests); now rejected as unknown; README/usage updated | verified (checkpoint 14) |
| CW-08 | med | analysis-mode.mjs:93 | doctor hardcodes tree-sitter/ts available | real require.resolve+load probes (cached); negative test | verified (checkpoint 12) |
| CW-09 | med | docsPages.tsx:233,288 | docs overclaim invalid-option exit behavior | invalid-option exit now matches docs (via CW-03); strict pre-push incomplete hold documented (GG-09) | verified (checkpoint 15) |
| CW-10 | med | explorer/App.tsx:600 | node detail attaches unrelated unresolved refs (file/name-only match) | match exact source node id; file-scoped only for file nodes | verified (checkpoint 4) |
| CW-11 | low | cli.mjs:32,386 | `history <dir>` alone parsed as limit | non-numeric first positional → directory, default limit | verified (checkpoint 2) |
| CW-12 | low | cli.mjs:743 | trailing value-less `--port` binds random port | missing-value error | verified (checkpoint 2) |
| CW-13 | low | term.mjs | no width-aware wrapping; long paths overflow | ANSI-aware soft-wrap when stream.columns known; indent preserved; non-TTY unchanged | verified (checkpoint 16) |
| CW-14 | low | package.json | no `license` field / LICENSE file | MIT LICENSE + NOTICE + license field (provisional; owner confirm) | verified (checkpoint 6) |
| CW-15 | low | package.json:37 | pyright (35MB) hard runtime dep though optional | pyright → optionalDependencies (lock synced, optional:true); version → 1.0.0-dev.0 (unpublished) | verified (checkpoint 15) |
| CW-16 | low | landing layout.tsx:38 | OG lacks image / twitter card | public/og.png (1200x630) + openGraph.images + twitter summary_large_image | verified (checkpoint 15) |
| CW-17 | low | explorer/App.tsx:453 | edge-label filter stale after live sync adds label | reconcile enabled set on graph update (new labels default enabled) | verified (checkpoint 4) |
| CW-18 | low | cli.mjs:414; sync.mjs:303 | `history 0` says "no commits" though commits exist | distinguish limit 0 from empty | verified (checkpoint 2) |
| CW-20 | med | server.mjs:805 | static guard `startsWith(staticDir)` lacks separator (sibling-prefix escape); malformed %URI → 500 | separator-aware containment + decodeURIComponent try/catch → SPA fallback | verified (checkpoint 17) |

### Frameworks / services (audit-frameworks)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| FW-01 | high | detectors/backend.mjs:239 | Next middleware intercepts other services' routes | owner-scoped via ownerOf(appModel) | verified (checkpoint 11) |
| FW-02 | high | detectors/backend.mjs:161,184 | global nextBasePath leaks across apps | per-app nextBasePathByApp from own next.config | verified (checkpoint 11) |
| FW-03 | high | http-trace.mjs:1055; applications.mjs:1374 | compose container port collides with host port | container→internalPorts; published→ports only | verified (checkpoint 11) |
| FW-04 | med-high | applications.mjs:880,884 | nextEntryFiles double-prefixes middleware/proxy | filesIn already full paths; no re-prefix | verified (checkpoint 11) |
| FW-05 | med-high | detectors/async.mjs:579 | queue producer missed for CJS object-literal exports | exportKindFor + object-literal/named-export handling | verified (checkpoint 11) |
| FW-06 | med | detectors/backend.mjs:267 | Express mount prefix lacks segment boundary (/apiary vs /api) | segment-boundary check | verified (checkpoint 11) |
| FW-07 | med | frameworks.mjs:468 | Express middleware mislabeled as route handler | handlers.slice(-1) final callback only | verified (checkpoint 11) |
| FW-08 | med-high | http-trace.mjs:2186 | httpx.Client(base_url=…) ignored → wrong same-service dest | per-var base_url binding (source-text fallback; keepText residual) | verified (checkpoint 11) |
| FW-09 | med | backend.mjs:638; http-trace.mjs:1484 | internal/localhost proxy not traced; pathRewrite ignored | trace loopback internal + apply pathRewrite | verified (checkpoint 11) |
| FW-10 | med | http-trace.mjs:1075 | Vite object-form proxy entries missed (regex truncation) | brace-balanced extraction | verified (checkpoint 11) |
| FW-11 | med | applications.mjs:1160 | two Python services under one root manifest merged | split per web-initializer file | verified (checkpoint 11) |
| FW-12 | med | applications.mjs:1073,1116 | JS services under services/ absorbed into entry-less root | nestedProjectDir hasStrongServer → own unit | verified (checkpoint 11) |
| FW-13 | med-low | applications.mjs:145 | worker claims Redis connection port as listen port | collectJsPorts excludes client/connection context | verified (checkpoint 11) |
| FW-14 | med-low | applications.mjs:1425,1439 | framework-runner script ports lost (next dev -p) | collect framework-category start/dev script ports | verified (checkpoint 11) |
| FW-15 | med-low | applications.mjs:886 | pages-router Next app gets no entry points | pages/index + pages/_app entries | verified (checkpoint 11) |

### Git Guard / change intelligence (audit-guard)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| GG-01 | high | api-contracts.mjs:146,649 | adjacent-route inline callback misattribution (±1 line fuzzy) | exact registration line + method/path identity; unmatched → dynamic | verified (checkpoint 9) |
| GG-02 | high | api-contracts.mjs:785 | required read dropped when left operand of ANY binary expr | only strict `=` (EqualsToken) drops the read | verified (checkpoint 9) |
| GG-03 | high | git-guard.mjs:451 | new remote branch ≥2 commits → empty baseline → break allowed | rev-list --boundary --not --remotes fork point; rootless stays unbaselined | verified (checkpoint 9) |
| GG-04 | high | applications.mjs:161,34 | server filename with space → port/entry detection fails | content-based entry (strong server init bypasses name regex) | verified (checkpoint 11) |
| GG-05 | high | api-contracts.mjs:976 | removed-endpoint surviving-consumer substring heuristic false block | strong (request/AST) vs weak (substring); weak-only → MEDIUM/inferred | verified (checkpoint 9) |
| GG-06 | high | api-contracts.mjs:781 | optional-chain receiver recorded required → false CRITICAL | optional-chain receiver reads marked optional | verified (checkpoint 9) |
| GG-07 | med | change-intelligence.mjs:24 | normalizeCodeNoise strips // inside strings → real change hidden | string-aware escape/interpolation-aware comment strip | verified (checkpoint 9) |
| GG-08 | med | change-intelligence.mjs:398 | symbolChanges.slice(0,24) silently truncates findings | iterate all symbolChanges; output caps unchanged | verified (checkpoint 9) |
| GG-09 | med | git-guard.mjs:436; cli.mjs:577 | missing remote baseline → strict pre-push exits 0 | parsePrePushRefs.incomplete; CLI strict holds exit 1 | verified (checkpoint 9) |
| GG-10 | low | change-impact.mjs | orphaned dead module (only its own test imports) | removed module + test (zero importers); buildChangeReport canonical | verified (checkpoint 9) |

### MCP / integrations (audit-mcp)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| MCP-01 | high | integrations.mjs:311 | Copilot global entry type "stdio" (should be "local") | scope-aware: global local+tools[*], project stdio | verified (checkpoint 10) |
| MCP-02 | med | mcp.mjs:508 | unbounded change-report arrays (120 files → 47KB) | cap collections + truncation map + limit/offset | verified (checkpoint 10) |
| MCP-03 | high | mcp.mjs:555 | trace_request downstream empty for inline handlers | sha-verified file-scoped line-range call fallback | verified (checkpoint 10) |
| MCP-04 | med | mcp.mjs:400 | literal-substring search, no NL tokenization | tokenize query, drop stopwords, AND-match | verified (checkpoint 10) |
| MCP-05 | med | mcp.mjs:405 | iteration-order ranking + silent truncation | relevance ranking + total/truncated/offset | verified (checkpoint 10) |
| MCP-06 | med | sanitize.mjs:39 | sanitizer strips signature/code/state from nodes | node-shaped objects keep signature/code/state via sanitizeString (redaction preserved) | verified (checkpoint 12) |
| MCP-07 | med | mcp.mjs:227 | status never signals staleness | live fingerprint vs worktreeKey → stale + nextStep | verified (checkpoint 10) |
| MCP-08 | high | integrations.mjs:190 | OpenCode V1 format + cold-service race | V2 mcp.servers/disabled; V1 auto-upgrade + dual removal | verified (checkpoint 10) |
| MCP-09 | med | integrations.mjs:123 | Codex project scope needs trust | trust note + realpath; no auto-trust | verified (checkpoint 10) |
| MCP-10 | low | mcp.mjs:633 | pretty-printed tool payloads | compact JSON.stringify | verified (checkpoint 10) |
| MCP-11 | low | mcp.mjs:181 | null-field bloat / misleading counts | briefNode omits nulls; pathRefs dedup; totals | verified (checkpoint 10) |
| MCP-12 | med | mcp.mjs:590 | head-of-line blocking (sequential dispatch) | concurrent dispatch, ordered writes | verified (checkpoint 10) |
| MCP-13 | med | mcp.mjs | tool arg schema not enforced (limit:0, depth:1000) | validateToolArgs types/ranges/enums/required | verified (checkpoint 10) |
| MCP-14 | med | integrations.mjs:265 | Antigravity project scope wrongly unsupported | .agents/mcp_config.json project support | verified (checkpoint 10) |
| MCP-15 | low | integrations.mjs:141,273 | shared skill path content flip-flop | identical content for shared .agents paths | verified (checkpoint 10) |
| MCP-16 | med | integrations.mjs:549 | portable project config cwd-dependent (".") | absolute root args matching launch validation | verified (checkpoint 10) |
| MCP-17 | low | mcp.mjs:14 | protocol version pinned | echo supported version + instructions | verified (checkpoint 10) |
| MCP-18 | low | mcp.mjs:389 | get_node resolution/UX gaps | file resolution + suggestions + revision guidance | verified (checkpoint 10) |
| MCP-19 | low | mcp.mjs:440,522 | neighborhood noise (contains/self-exposes) | exclude contains; service map excludes self-exposes | verified (checkpoint 10) |
| MCP-20 | med | cli.mjs:36 | `mcp serve` misroutes root to cwd/serve | `mcp serve [dir]` alias with correct root resolution | verified (checkpoint 14) |

### Storage / sync / server (audit-store)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| ST-01 | high | sync.mjs:64,101; analyze.mjs:152 | sync() livelock + preview storm | bounded retries+backoff; preview once; returns last committed (or null) | verified (checkpoint 12) |
| ST-02 | med | server.mjs:326 | re-reads/re-sanitizes full snapshot per request (~25ms) | stamp-keyed WORKTREE cache | verified (checkpoint 12; skip-sanitize + adjacency-cache deferred) |
| ST-03 | med | sync.mjs:282 | idle watcher constant work (52 spawns/20s) | async overlap-guarded pollers; event-driven; stat/fingerprint/probe caches | verified (checkpoint 12) |
| ST-04 | med | sync.mjs:263 | debounce has no maxWait | debounce 80ms + maxWait 1500ms; ignored dirs filtered | verified (checkpoint 12) |
| ST-05 | high | sanitize.mjs:132 | sanitizeValue WeakSet drops shared DAG refs | ancestor-path-only cycle detection (try/finally delete) | verified (checkpoint 12) |
| ST-06 | med | sync.mjs:77 | mode ping-pong re-analysis | watch acceptOtherModes; one-shot transitions stay strict | verified (checkpoint 12) |
| ST-07 | med | contexts.mjs:375 | entryReach ~cubic | precomputed attachments + single worklist (oracle-equivalent) | verified (checkpoint 12) |
| ST-08 | high | store.mjs:91 | corrupt DB dead-end + handle leak | WEAVEX_STORE_CORRUPT code; handle closed; recoverStore quarantine | verified (checkpoint 12) |
| ST-09 | med | sync.mjs:301 | unbounded snapshot retention (~298KB/commit) | pruneSnapshots retention 20 (WORKTREE never pruned); env override | verified (checkpoint 12) |
| ST-10 | med | store.mjs:14 | pragma ordering defeats busy_timeout | busy_timeout first; isolated pragma try/catch | verified (checkpoint 12) |
| ST-11 | med | store.mjs:118 | structural-over-complete TOCTOU | guard inside BEGIN IMMEDIATE (ROLLBACK+return) | verified (checkpoint 12) |
| ST-12 | med | server.mjs:324 | unbounded graph caches | commit-graph LRU cap 8; watcher stop evicts | verified (checkpoint 12) |
| ST-13 | med | server.mjs:615 | sinceVersion mixes newer stats | dbAhead forces full; deltas from published lastCompleteGraph | verified (checkpoint 12) |
| ST-14 | med | analyze.mjs:93 | semantic reuse lost after restart | reattachSemanticCache copies non-enumerable TS program keys | verified (checkpoint 12) |
| ST-15 | med | config-editor.mjs:727 | lost update / tmp litter / BOM / no fsync | BOM strip; reentrant lock; baseText 3-way merge; tmp sweep; fsync | verified (checkpoint 12) |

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
  - Checkpoint 10 (`89b1cd9`) = MCP-01..05,07..19 + CW-04/05 + Relio coexistence; README client-config consistency; scoped 28/28.
  - Checkpoint 11 (`cc16c38`) = frameworks FW-01..15 + GG-04 + AN-04; 16 new regressions; scoped 44/44 (worker 76/76).
  - Checkpoint 12 (`8a47ad9`) = store ST-01..15 + MCP-06 + CW-08; 40 new tests; FULL SUITE 294/294; perf verified on isolated clones.
  - Checkpoint 13 (`4f72a58`) = cli/mcp null-sync + corrupt-store wiring (ST-08 CLI recovery; analyze_repository failed state); cli-parsing 14/14, mcp 13/13.
  - Checkpoint 14 (`e56b0c2`) = CLI output contract CW-03/MCP-20/CW-07 + `--version`; 7 new tests; FULL SUITE 301/301.
  - Checkpoint 15 (`7093cab`) = packaging/identity CW-15 (pyright optional, dev version) + CW-16 OG/twitter + CW-09 docs; landing typecheck+build pass.
  - Checkpoint 16 (`96deb0e`) = CW-13 width-aware wrapping; 5 new tests; FULL SUITE 306/306.
  - Checkpoint 17 (`ebadb02`) = CW-20 static-file traversal hardening + malformed-URI tolerance; security review (no egress, loopback, MCP root-contained+hash-verified, redaction preserved).
  - Implementation workers (disjoint write scopes, lead integrates/commits): impl-mcp (MCP-01..05,07..19 + CW-04,05 + Relio coexistence), impl-guard (GG-01,02,03,05..10 + Relio hook detection), impl-frameworks (FW-01..15 + GG-04 + AN-04), impl-store (ST-01..15 + MCP-06 + CW-08).
  - Lead lane (done): CLI output contract (CW-03, MCP-20, CW-07), identity/docs/packaging (CW-02,09,13,14,15,16), AN-08, security (CW-20), integration, packaging verification.
- Cycle B (fresh read-only review, 3 reviewers): COMPLETE — 8 NEW high-severity defects (no new critical).
  - SEC-01 (surface, HIGH): server accepted arbitrary Host/Origin → DNS-rebinding exfiltration of private graph/commit metadata. FIXED checkpoint 19 (`d4827ae`): loopback Host allowlist + Origin validation, 403 on mismatch; regression test.
  - F1–F5 (analyzer, HIGH): Python flat import-dict scope overwrite; CJS object-literal function exports dropped; Python class-name cross-scope collision; structural CJS/ESM export-surface gaps; requests.request/session.request tracing hole. impl-b-analyzer fixing.
  - H1–H2 (store, HIGH): data-page corruption (intact page 1) unrecoverable dead-end; comment-stripper not regex-literal-aware → strict guard passes breaking changes. impl-b-store fixing.
  - Surface reviewer CONFIRMED clean: CW-20 traversal (22-path battery), CLI exit codes/flags, MCP protocol/arg validation, git argument injection blocked, config integrity, no XSS. Medium notes (not findings): ST-15 baseText wiring deferral; MCP -32602 vs isError (spec SHOULD-level).
- Cycle B corrections: SEC-01 committed (cp19 `d4827ae`); F1–F5 + H1–H2 + package-precedence committed (cp20 `136c83f`); lead-verified FULL SUITE 350/350; flagship re-verified (all stages A–J).
- Cycle C (fresh read-only review, 3 reviewers): COMPLETE — 3 NEW high; analyzer scope CLEAN (differential A/B over 58 Python/JS cases, cycle B regression-free). C-H2-01 (incomplete H2 regex stripper, statement-position), C-SEC-02 (SSE `connected` unsanitized secret leak), C-CFG-01 (Codex TOML quote-aware corruption). All FIXED checkpoint 22 (`bf8b583`); lead-verified FULL SUITE 370/370. Stale landing docs (`--affected`, false OpenAI claim) also corrected.
- Cycle D (fresh read-only review, 3 reviewers): COMPLETE — 6 NEW high. D-AN-01 (Python class scope leaks into methods), D-HT-01 (Vite escaped-slash rewrite), D-AN-02 (unaliased dotted imports), D-AS-01 (Celery global task map), D-H2-01 (regex after `export default`), D-CFG-01 (implicit TOML tables). All FIXED checkpoint 24 (`fd682b7`); lead-verified FULL SUITE 433/433. Cycle C fixes confirmed regression-free by the D reviewers.
- Cycle E (fresh read-only review, 3 reviewers): COMPLETE — 4 NEW high; surface scope CLEAN (D-CFG-01 regression-free via 20-case adversarial + multiline tomllib batteries). E-H2-01 (template-interpolation regex), E-H2-02 (JSX text as comments), E-DIFF-01 (confident rename suppresses removed-used), E-AS-01 (D-AS-01 Celery over-correction regression). All FIXED checkpoint 26 (`fd4599c`); lead-verified FULL SUITE 472/472. formattingOnly now uses the TypeScript parser to identify true comments (eliminates the hand-rolled-lexer hiding class).
- Cycle F (fresh read-only review, 3 reviewers): COMPLETE — 4 NEW high. F-AS-01 (beat `name=` custom-task full-name match), F-AS-02 (module-qualified priority over own task), F-DIFF-01 (rename check fabricates for member accesses), F-CFG-01 (TOML multiline escaped-quote phantom swallows tables). All FIXED checkpoint 28 (`43be515`); lead-verified FULL SUITE 527/527. E-H2 parser-based formattingOnly confirmed robust (16-case adversarial, 0 hidden). Disclosed below-bar limits: namespace-member access of a renamed export; nested-scope shadowing; TOML line-ending backslash parity across continuation lines (safety net refuses).
- Cycle G (fresh read-only review, 3 reviewers): COMPLETE — 5 NEW high; surface scope CLEAN (F-CFG-01 regression-free across ~30 tomllib fixtures). G-AS-01..04 (Celery delay/beat conflation: re-export edges, .delay full-key mis-target, multiline decorators, beat module mapping), G-DIFF-01 (aliased-export local-vs-public name). All FIXED checkpoint 30 (`4abd9d1`); lead-verified FULL SUITE 558/558. Celery now cleanly separated into resolveCeleryFunction (delay) + resolveCeleryTaskName (beat). Bonus medium fixed: app-manifests tomlValueComplete dead escape branch (no graph impact).
- Cycle H (fresh read-only review, 3 reviewers): COMPLETE — 3 NEW high; surface scope CLEAN (~900 probes; 730 TOML + 88 JSONC ops 0 corruption; MCP 40/40). H-AS-01 (Celery shared-map namespace conflation — root cause beneath D/E/F/G collisions), H-DIFF-01 (default-export hiding), H-DIFF-02 (default-export fabrication, G-DIFF-01 regression). All FIXED checkpoint 32 (`a79bdf2`); lead-verified FULL SUITE 588/588. Celery now uses separate {funcs,names} namespaces; default exports record public name 'default'. Flagship re-verified PASS A–J after cycle G.
- Cycle I (fresh read-only review, 3 reviewers): COMPLETE — 5 NEW high; surface scope CLEAN (140/140 surface tests; tsc clean both apps; server 60 / MCP 22 / CLI 33 checks; config fuzz 38 PASS; XSS sweep clean). I-AS-01/02/03 (async.mjs Python scheduler line-scanner: stacked multiline second decorator, beat 40-line cap, APScheduler multiline decorator), I-DIFF-01 (declaration-less literal-default export surface gate hides/fabricates), I-SEC-01 (_fileFacts bypasses sanitizeGraph → specifier credentials persisted raw + served). All FIXED checkpoint 36 (`d3ab46f`); lead-verified FULL SUITE 629/629, also green under simulated CI (NO_COLOR=1 TERM=dumb init.defaultBranch=master). H {funcs,names} separation regression-free (33/33). CI-only test failures fixed separately (`a716ef6`, `1a61d47`).
- Cycle J (fresh read-only review, 3 reviewers): COMPLETE — 4 NEW high; surface scope CLEAN (148/148 surface tests; I-SEC-01 redaction verified clean at every egress incl. live SSE; server/MCP/CLI/config/XSS batteries clean). J-AS-01 (beat brace-depth scanner not quote-aware — I-AS-02 regression: phantom/truncation from braces in strings), J-1 (sanitizeFileFacts over-redacts structural identifiers → 'Basic Auth/' path crash — I-SEC-01 regression), J-2 (confident Python rename hides unmigrated callers — Python instance of E-DIFF-01), J-3 (declaration-less whole-module deletion hidden from strict guard). All FIXED checkpoint 38 (`57fb28d`); lead-verified FULL SUITE 669/669 AND full CI pipeline replication (ci×3, build:explorer, explorer tsc, landing typecheck+build, test) green under simulated CI env. MEDIUM bonus: protocol-relative userinfo redaction. Disclosed below-bar: pre-existing sanitizeString node-id/path over-redaction of 'Basic Xxxxxxxxx' paths (consistent, edges remap, safe-direction); exotic invalid-URL specifier residuals (non-resolvable).
- Cycle K (fresh read-only review, 3 reviewers): COMPLETE — 5 NEW high; surface scope CLEAN (J-1 redaction verified clean at every egress incl. live SSE; 'Basic Auth/' paths index without crash, 0 dangling edges; server/MCP/CLI/config/XSS batteries clean). K-AS-01 (sanitizePythonLines stray open quotes — J-AS-01 regression: escape-unaware triple-close + backslash-continuation #-strip → beat truncation/phantom), K-1 (Python compat-alias rename fabrication — J-2 regression), K-2 (same-base-name module fallback fabrication — J-2 regression), K-3 (deleted-module BEFORE-set resolution fabricates on .js→.ts/dir-index — J-3 regression), K-4 (declaration-less Python module deletion hiding — J-3 parity gap). All FIXED checkpoint 40 (`82743e4`); lead-verified FULL SUITE 702/702 AND full CI pipeline replication green under simulated CI env. Rename/deletion break-checks now use AFTER-resolved imports edges as ground truth; sanitizePythonLines string-faithful. Disclosed below-bar: PEP 701 same-quote f-string nested-brace exotic (pre-existing); exotic non-root pythonRoot absolute import false-negative (not fabrication).
- Cycle L (fresh read-only review, 3 reviewers): COMPLETE — 6 NEW high; analyzer scope CLEAN (K string-faithful sanitizer regression-free, ~46 adversarial valid-Python cases). L-1 (deleted-module AFTER-resolution export-blind — K-3 regression), L-2 (from-import-of-module rename consumers dropped — K-2 regression), L-3 (from-import-of-module deletion gap — K-4 residual), L-4 (served snapshotGraph drops _fileFacts/_pythonMeta → live Python-break hiding), L-5 (OpenCode mcp.servers/disabled "V2" invalid + destroys working flat configs — MCP-08 regression), L-6 (_pythonMeta non-enumerable/never persisted → K-4/L-2/L-3 hide on loaded graphs). All FIXED checkpoint 42 (`a0fb86d`); lead-verified FULL SUITE 751/751 AND full CI pipeline replication green under simulated CI env. Python break-checks now use the analyzer's RESOLVED imports (_pythonMeta.imports resolvedFile, persisted+sanitized) as ground truth on ALL paths (fresh+persisted CLI/MCP/served parity). Disclosed below-bar: PEP-420 namespace dead-import fabrication (P4); dotted-tail attribute call (B7) pre-existing; export-* re-export survivor binding conservative; J-1 structural-name credential-as-module-name limitation; pre-fix snapshots re-analyze automatically. NOTE: official OpenCode schema evolved (mcp.servers Encoded now exists, flat deprecated-but-valid); flat retained per audited-runtime evidence.
- Cycle M (fresh read-only review, 3 reviewers): COMPLETE — 4 NEW high; surface scope CLEAN (L-4 served Python parity + L-5 OpenCode schema regression-verified; 42-payload credential egress sweep clean; server/MCP/CLI/config/XSS batteries clean). M-AN-01 (async.mjs pyImportBindings entry-level vs per-name resolvedFile → multi-name from-of-module Celery enqueues mis-bound + beat triggers dropped; PRE-EXISTING shared root cause), M-AN-02 (semantics.mjs importedFilesFor same flaw → decorated_by dropped; PRE-EXISTING), M-ST-01 (survivorProvides ESM-syntax-blind → CJS survivor fabricates break on benign ESM→CJS migration — L-1 regression), M-ST-02 (from-of-module rename arm flags backward-compat assignment alias load=fetch — L-2 new path; root partially pre-existing). All FIXED checkpoint 44 (`f162842`); lead-verified FULL SUITE 794/794 AND full CI pipeline replication green under simulated CI env. Cycle-L enumerable/sanitize change regression-free. Disclosed below-bar: removal-context assignment-alias fabrication (pre-existing, separate removed-used path); terminal-escape OSC/CSI in history (medium, terminal-gated); /api/changes?base=--help fabricated all-added (medium, invalid-ref garbage-in); one-liner def async-call skip (medium); beat_schedule regex not quote-aware exotic; export-* re-export survivor conservative.
- Cycle N (fresh read-only review, 3 reviewers): COMPLETE — 4 NEW high (ALL pre-existing, A/B-confirmed; cycle-M fixes regression-free, entry-vs-name root cause fully contained); surface scope CLEAN (credential redaction at every egress; 10-scenario cross-surface change-report parity; live-watch SSE clean; security/CLI/integrations/XSS clean). N-AN-01 (async.mjs bare-name Celery re-export through __init__ mis-binds on collision), N-HT-01 (http-trace.mjs drops bare from-imported verb / import-aliased Python HTTP receivers), N-ST-01 (CJS require() importer of deleted declaration-less module invisible to strict guard), N-ST-02 (removal-context assignment alias fabricates break — UPGRADED from cycle-M disclosed below-bar to HIGH, identical impact to M-ST-02). All FIXED checkpoint 46 (`522cc0d`); lead-verified FULL SUITE 829/829 AND full CI pipeline replication green under simulated CI env. Disclosed below-bar: namespace-package + Celery worker app-split (P4 family); dotted head→leaf mis-descent (disclosed family); non-callable removal alias (load=1) trusted as compat; export-* re-export survivor conservative; requests.Session() constructor tracking.
- Cycle O (fresh read-only review, 3 reviewers; FINAL audit cycle per owner's revised hackathon-MVP directive): COMPLETE — 4 NEW high. O-AN-01 (async.mjs single-hop Celery re-export → depth≥2 nested-facade mis-bind on collision; pre-existing), O-ST-01 (change-intelligence.mjs removal-alias gate trusts non-existent RHS target → hides genuine removed-used break; REGRESSION from N-ST-02), O-ST-02 (CJS require() bare side-effect / module.exports=require() re-export forms invisible to deleted-module guard; pre-existing N-ST-01 form-parity residual), O-1 (auth-header-like path segments 'Basic Auth/' redact node ids/edge targets → hide CJS/Python/removed-export breaks from strict guard; pre-existing J-1↔N-ST-01/K-4 interaction). Surface otherwise CLEAN (credential egress 0 leaks; Host/Origin/traversal/injection/MCP/CLI/config/integrations/XSS clean). Cycle-N fixes regression-free. All FIXED checkpoint 48 (`9afb2d0`); lead-verified FULL SUITE 878/878 AND full CI pipeline replication green under simulated CI env; O-AN-01/O-ST-01/O-1 independently re-verified. One invalid M-ST-02 fixture corrected (load=other.fetch now imports other; benign assertion unchanged — not a weakening). Disclosed below-bar: comment/string regex phantom (pre-existing heuristic class); get(url=…) keyword bare-verb miss; from requests import * bare verb; beat name referencing re-export facade; dynamic non-literal require / require.resolve-only (statically unresolvable); export-* re-export survivor conservative; Python rename ownership gate edge-target compare (unreachable for auth-path — Python identifiers cannot contain whitespace).
- ASSIGNMENT CONCLUDED at cycle O (15 cycles A–O). Per the owner's revised directive (2026-12-14): hard ceiling cycle T (20); unrestricted fresh audits withdrawn; strict practical-significance threshold; two-consecutive-clean no longer required; early completion when no confirmed critical/high affecting core workflows remains + fixes verified + full suite/builds/packaging pass + core CLI/MCP/Explorer/Git function + repo clean/synced. All early-completion criteria MET at checkpoint 48. Cycles P–T objectives (regression / real-world / integration / release-readiness / closure) already satisfied by the A–O verification record and the final release-readiness checks (verify:package, verify:flagship, full CI replication); no further unrestricted audit cycles launched. Remaining items are documented low/medium limitations + future improvements (see deferrals below and morning-report.md).

### Cycle B findings (fresh review; distinct from the 87 cycle-A IDs)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| F1 | high | python.mjs:664-665,699,1036-1052 | flat per-file import dict; function-scoped import overwrites module binding → fabricated cross-file call (auto/full) | scope-aware import bindings (mirror structural importBindingFor) | verified (checkpoint 20) |
| F2 | high | structural-js.mjs:344-356; typescript.mjs:377-397 | CJS object-literal function/arrow exports record no surface → consumer calls dropped (all modes) | extract inline function values in export object literals | verified (checkpoint 20) |
| F3 | high | structural-python.mjs:1496; python.mjs:524,1046 | classMethods keyed by bare class name → self.g() resolves into unrelated same-named class scope | key methods by qualified scope path | verified (checkpoint 20) |
| F4 | high | structural-js.mjs:341,363,371,656-676,1102-1108 | structural CJS/ESM export-surface resolution gaps (exports.foo, module.exports=fn, default import, export*as ns) | mirror working destructured-require fallback; import-kind member calls | verified (checkpoint 20) |
| F5 | high | structural-python.mjs:4-11; http-trace.mjs:2298-2317 | generic requests.request/session.request(method,url) invisible to http-trace | record 'request' metaCall; handle method-first arg order | verified (checkpoint 20) |
| H1 | high | store.mjs:98-119,147-160,267-276,177-233,55-58 | data-page corruption with intact page 1 opens clean; load/save throw raw ERR_SQLITE_ERROR; recoverStore says healthy | guardData wraps all data paths; recoverStore probes via PRAGMA quick_check | verified (checkpoint 20) |
| H2 | high | change-intelligence.mjs:65-102,308-310,426 | stripJsComments not regex-literal-aware; /[/*]/ opens spurious block comment → formattingOnly hides breaking change | regex-literal-aware stripping (preserve GG-07 string-awareness) | verified (checkpoint 20) |
| SEC-01 | high | server.mjs:465-467 | no Host/Origin validation → DNS-rebinding reads private graph/commit metadata | loopback Host allowlist + Origin validation; 403 on mismatch | verified (checkpoint 19) |

### Cycle C findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| C-H2-01 | high | change-intelligence.mjs stripJsComments / prevEndsExpression | regex in statement position after a control-flow ')' or division slash misjudged as division; inner '/*' of its char class hits the comment branch → strict guard passes a breaking change | stateful lexer (control-paren tracking, division-vs-regex, ASI newline bias); ambiguous cases preserve source verbatim | verified (checkpoint 22) |
| C-SEC-02 | high | server.mjs:824-825 | SSE /api/events 'connected' sent changeReport without sanitizeValue → raw secret literals from contract-diff RHS leak | wrap connected changeReport in sanitizeValue (matches every other egress) | verified (checkpoint 22) |
| C-CFG-01 | high | config-editor.mjs parseTomlHeaderName:591-596 | not quote-aware; quoted keys with '#'/brackets unparseable → removal deletes unrelated tables, replace swallows/empties, install duplicates invalid TOML | quote-aware canonical key parsing + per-segment matching + duplicate-table recheck | verified (checkpoint 22) |

### Cycle D findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| D-AN-01 | high | structural-python.mjs:1680; python.mjs | bare-name resolution in methods searched class scopes (Python skips them) → wrong/fabricated sibling-method & class-body-import edges | scopeChainPrefixes skips class scopes from function bodies (both passes); self/cls untouched | verified (checkpoint 24) |
| D-HT-01 | high | http-trace.mjs:179 | rewrite regex `([^/]+)` cannot contain escaped slash `/^\/api/`; string-form unparsed → missed frontend→backend edges | parseRewriteReplace explicit scanner (regex escapes/char-classes + string prefixes) | verified (checkpoint 24) |
| D-AN-02 | high | structural-python.mjs:1536,1693; python.mjs | unaliased dotted import bound head to leaf; pkg.mod.fn forwarded into leaf; Pyright edges carried no line → phantom unresolved | bind head package + route dotted tail through leaf; Pyright edges carry line | verified (checkpoint 24) |
| D-AS-01 | high | async.mjs:1241,1335,1388,1462 | global last-wins celeryTasksByName ignored caller imports → cross-app enqueues on name collision | per-file task table + caller import/application-scoped resolution; global map removed | verified (checkpoint 24) |
| D-H2-01 | high | change-intelligence.mjs KEYWORDS_BEFORE_REGEX | `default` missing → `export default /regex/` lexed as division; inner /* swallows file → strict guard passes breaking change | add `default` keyword + block-comment safety net (unterminated /* emits verbatim) | verified (checkpoint 24) |
| D-CFG-01 | high | config-editor.mjs findDuplicateTomlTable:715, parseTomlMcpSection:750 | implicit mcp_servers.weavex (dotted/inline) unrecognized → install appends conflicting header (invalid TOML), remove no-ops | recognize implicit defs; install converts implicit→explicit; remove deletes implicit spans; unsafe forms refused | verified (checkpoint 24) |

### Cycle E findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| E-H2-01 | high | change-intelligence.mjs scanStringLiteral:36-53 | `${}` interpolation scanner not regex-aware; a regex with '}' closes interpolation early → nested template `/*` swallowed as comment → hides breaking change | parser-based true-comment stripping for AST_EXTS (TS parser); regex/template never mistaken for comments | verified (checkpoint 26) |
| E-H2-02 | high | change-intelligence.mjs stripJsComments:120-130 | JSX text children lexed as JS comments (`/*` text, `//` URL) → over-strips real code | same parser path; JsxText-overlap filter discards misread ranges; ScriptKind JSX/TSX | verified (checkpoint 26) |
| E-DIFF-01 | high | diff.mjs detectRenames:129; change-intelligence.mjs:455-496,632 | confident same-span rename suppresses removed-used check; un-migrated callers break but reported benign LOW | findUnmigratedRenameConsumers AST old-name reference scan → HIGH removed-used-symbol; migrated renames stay benign | verified (checkpoint 26) |
| E-AS-01 | high | async.mjs resolveCeleryJob:1374-1402 (D-AS-01 regression) | bare-name binding + same-owner wall dropped cross-owner module-qualified/beat edges; phantom job fabricated | full dotted receiver + module-binding resolution via import-model `allows`; phantom fallback removed | verified (checkpoint 26) |

### Cycle F findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| F-AS-01 | high | async.mjs resolveCeleryJob:1416 (E-AS-01 regression) | only last dotted segment matched; full custom `name=` key never queried → beat triggers edge dropped/mis-targeted | taskInFile prefers exact full dotted receiver key; fullMatches over nameMatches | verified (checkpoint 28) |
| F-AS-02 | high | async.mjs:1423-1443 | module-qualified step-1 result overridden by own-file merge + inApp tiebreak | module-qualified resolves exclusively; own-file fallback only for unqualified bare names | verified (checkpoint 28) |
| F-DIFF-01 | high | change-intelligence.mjs findUnmigratedRenameConsumers:450 (E-DIFF-01 regression) | flagged any matching Identifier incl. member-access/JSX-attr/qualified-name → fabricated HIGH break | isNonReferencePosition excludes non-reference positions + local-binding shadowing guard | verified (checkpoint 28) |
| F-CFG-01 | high | config-editor.mjs scanTomlLines:543 | multiline close indexOf ignores backslash escapes → phantom multiline swallows tables → install/remove deletes unrelated tables | escape-aware findTomlBasicStringClose + findDroppedUnrelatedTomlTable safety net on all 4 write paths | verified (checkpoint 28) |

### Cycle G findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| G-AS-01 | high | async.mjs:1437 (F-AS-02 regression) | exclusive module-qualified return null on re-export package → producer→job edges lost | resolveCeleryFunction follows re-export binding then allows-gated fallback | verified (checkpoint 30) |
| G-AS-02 | high | async.mjs:1429 (F-AS-01 over-application) | full-key priority applied to .delay function chains → mis-target | delay path function-name only; full-key reserved for beat | verified (checkpoint 30) |
| G-AS-03 | high | async.mjs:1327 | single-line decorator regex misses multiline @app.task(...) → task never registered | balanced-paren quote-aware multiline span scan | verified (checkpoint 30) |
| G-AS-04 | high | async.mjs:1457-1472,1575 | beat default dotted name unbound prefix → alphabetical last-segment pick → wrong target | resolveCeleryTaskName mapModulePath respects qualifier; no own-task override | verified (checkpoint 30) |
| G-DIFF-01 | high | change-intelligence.mjs:323 | aliased export recorded by local name (propertyName) not public (name) → hides removed alias / fabricates benign-alias break | record el.name.text | verified (checkpoint 30) |
| G bonus | medium | app-manifests.mjs tomlValueComplete:70 | dead escape branch → escaped quote swallows following manifest lines (no graph impact) | handle backslash escapes before close check | verified (checkpoint 30) |

### Cycle H findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| H-AS-01 | high | async.mjs:1403-1406 | per-file task map conflated funcName + custom name= keys in one namespace → clobber; delay/beat semantics leak | celeryTasksByFile → {funcs,names}; delay reads funcs only, beat step-1 names only | verified (checkpoint 32) |
| H-DIFF-01 | high | change-intelligence.mjs:314-321 | default export recorded by local name; ExportAssignment unhandled → removed default export invisible | record 'default' for DefaultKeyword decls + ExportAssignment | verified (checkpoint 32) |
| H-DIFF-02 | high | change-intelligence.mjs:326 vs 314-321 (G-DIFF-01 regression) | named-export side records 'default' but default-decl side records local → benign default rewrite fabricates HIGH | same default-name normalization (both sides agree on 'default') | verified (checkpoint 32) |

### Cycle I findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| I-AS-01 | high | async.mjs:1378-1413 | def-search breaks on a stacked multiline second decorator's continuation lines → task job/enqueues/beat silently lost | reusable scanCallArgs/skipDecoratorLine balanced-paren span scanner; def-search skips full decorator spans | verified (checkpoint 36) |
| I-AS-02 | high | async.mjs:1638 | beat_schedule scan hard-capped at 40 lines → 11th+ periodic task dropped | bound by brace depth (large safety cap) instead of fixed window | verified (checkpoint 36) |
| I-AS-03 | high | async.mjs:1693 | APScheduler @scheduled_job single-line regex misses multiline decorator → no scheduled_task/trigger | span-aware head matcher + scanCallArgs | verified (checkpoint 36) |
| I-DIFF-01 | high | change-intelligence.mjs:271-282,333 | export/import surface recorded only for files with a declaration node; literal `export default {…}` (file: node only) hides removed default / fabricates benign-rewrite break | record surface for every eligible source file (nodes=[] for declaration-less) | verified (checkpoint 36) |
| I-SEC-01 | high | structural.mjs:252; sanitize.mjs:181-246; store.mjs:176,330 | _fileFacts enumerable, never sanitized → module-specifier credentials persist raw to SQLite + served via load | sanitizeSpecifier (userinfo+token) + cycle-safe in-place sanitizeFileFacts; wired into sanitizeGraph (persist+load) + structural() production point | verified (checkpoint 36) |

### CI-only test failures (Linux runner; distinct from product defects)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| CI-01 | medium | test/cli.test.mjs:208 | PTY child env built with dict(os.environ,…) leaks CI's global NO_COLOR=1 into the color case → no ANSI → assertion fails (passes locally where NO_COLOR is unset) | strip NO_COLOR/WEAVEX_PLAIN from the inherited env | verified (checkpoint 34, `a716ef6`) |
| CI-02 | medium | test/git-guard.test.mjs:35,364 | makeRepo `git init -q` uses the runner default 'master'; GG-09 checks out origin/main → fatal (passes locally where the default is main) | pin `git init -b main` for deterministic fixtures | verified (checkpoint 34, `a716ef6`) |
| CI-03 | low | test/config-editor-cycle-d/f.test.mjs:31/34 | hardcoded machine-specific bundled-Python absolute path (fallback worked on CI but non-portable) | align with cycle-c ['python3','python'] probe | verified (checkpoint 35, `1a61d47`) |

### Cycle J findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| J-AS-01 | high | async.mjs:1669-1672,1716 (I-AS-02 regression) | beat brace-depth counter not quote-aware; 40→5000 cap lets unbalanced '{' in a string fabricate phantom beat nodes/edges, '}' truncates early | scanBracesQuoteAware (Python string state across lines); 'task': key accepted only outside strings | verified (checkpoint 38) |
| J-1 | high | sanitize.mjs sanitizeFileFacts; structural.mjs:209 (I-SEC-01 regression) | facts walker redacted every string incl. definitions[].id/file/_parent; Bearer/Basic/Token pattern mangled 'Basic Auth/login.js' → Invalid graph node crash | target only specifier/source/module fields; start-anchor header pattern in sanitizeSpecifier; strip protocol-relative userinfo | verified (checkpoint 38) |
| J-2 | high | diff.mjs:128-134; change-intelligence.mjs:546-547,290-301 | confident Python rename filters old node from removed; E-DIFF-01 consumer scan JS-only; .py records no surface → unmigrated callers unflagged | findUnmigratedRenameConsumers .py branch + pyImportTargetsFile, gated on resolved imports/ownership → HIGH removed-used | verified (checkpoint 38) |
| J-3 | high | change-intelligence.mjs:899,686-690 | removed-export requires file survive; removed-used excludes file nodes → declaration-less module deletion with importers = zero findings | deleted-module loop resolves importer AFTER specifier vs BEFORE file set (resolveJsModuleTarget) → HIGH removed-export | verified (checkpoint 38) |
| J bonus | medium | sanitize.mjs:143 | protocol-relative '//user:pass@host' userinfo persisted raw (not served) | sanitizeSpecifier strips ^//[^/\s@]+@ | verified (checkpoint 38) |

### Cycle K findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| K-AS-01 | high | async.mjs sanitizePythonLines:212,254,240-247 (J-AS-01 regression) | escape-unaware triple-close + per-line quote reset/#-strip on backslash-continued strings leave stray open quote → quote-aware beat scanner truncates/fabricates | findTripleClose (backslash parity) + backslash-continuation quote carry; '#' comment only outside strings | verified (checkpoint 40) |
| K-1 | high | change-intelligence.mjs:616 (J-2 regression) | .py from-import asname===oldName arm fires on compat alias `from mod import other as load` (valid migration) | only imported symbol n.name===oldName matters (mirror JS importsBindingNamed) | verified (checkpoint 40) |
| K-2 | high | change-intelligence.mjs:613 (J-2 regression) | module last-segment fallback blames unrelated same-base-name package | target renamed module by full module-path resolution only | verified (checkpoint 40) |
| K-3 | high | change-intelligence.mjs:1002,1012 (J-3 regression) | deleted-module check resolves vs BEFORE set → fabricates HIGH on .js→.ts/dir-index where surviving alternative satisfies import | resolve vs AFTER set (survives()); break only when no surviving file resolves | verified (checkpoint 40) |
| K-4 | high | change-intelligence.mjs:291-303,1009-1018 | declaration-less Python module deletion hidden (J-3 loop JS-only; .py no import surface) | resolvePyModuleTarget + Python importer pass driven by BEFORE resolved imports edges → HIGH | verified (checkpoint 40) |

### Cycle L findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| L-1 | high | change-intelligence.mjs:1063 (K-3 regression) | deleted-module AFTER-resolution export-blind: .js→.ts/dir-index migration dropping the export hid the break | survivorProvides() checks AFTER export surface (default/named/namespace) | verified (checkpoint 42) |
| L-2 | high | change-intelligence.mjs:648-658 (K-2 regression) | from-import-of-module rename consumers dropped (attribute-call gated to import-kind; fromImport matched symbol only) | read resolved _pythonMeta.imports; names[].resolvedFile===renamed identifies module binding; flag alias.oldName() | verified (checkpoint 42) |
| L-3 | high | change-intelligence.mjs:554-573,1076 (K-4 gap) | from-import-of-module deletion missed (resolver only imp.module, never names-as-modules) | deletion pass uses BEFORE resolved imports edges + resolvedFile ground truth | verified (checkpoint 42) |
| L-4 | high | server.mjs:123-135 | snapshotGraph dropped _fileFacts/_pythonMeta → live /api/changes + SSE hid Python breaking changes (CLI/MCP correct) | carry sanitized facts (sanitizeFileFacts + sanitizePythonMetaSpecifiers); /api/graph excludes them | verified (checkpoint 42) |
| L-5 | high | integrations.mjs:190-214 (MCP-08 regression) | OpenCode mcp.servers/disabled "V2" invalid per official schema; destructive legacy migration deleted working flat mcp.weavex | revert to flat mcp.<name>/enabled; remove legacy migration; correct README + tests | verified (checkpoint 42) |
| L-6 | high | structural-python.mjs:1902/2002; sync.mjs reattachSemanticCache | _pythonMeta non-enumerable/never persisted/reattached → K-4/L-2/L-3 hide on loaded graphs (CLI/MCP/served after sync) | enumerable _pythonMeta + sanitizePythonMeta at save/load → fresh+persisted parity | verified (checkpoint 42) |

### Cycle M findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| M-AN-01 | high | async.mjs:1375-1380 (pre-existing) | pyImportBindings used entry-level imp.resolvedFile (package) not per-name n.resolvedFile (member) for multi-name from-of-submodules → wrong enqueues target + missed beat triggers | per-name n.resolvedFile ?? imp.resolvedFile, symbol '*' for module members (mirror backend-python.mjs:47) | verified (checkpoint 44) |
| M-AN-02 | high | semantics.mjs:1045 (pre-existing) | importedFilesFor added entry-level package not per-name member → decorated_by dropped for multi-name module-alias decorators | per-name clean(n.resolvedFile ?? imp.resolvedFile) | verified (checkpoint 44) |
| M-ST-01 | high | change-intelligence.mjs:1029-1034 (L-1 regression) | survivorProvides ESM-syntax-only export surface; CJS survivor defined-but-empty Set → fabricated break on benign ESM→CJS migration (strict guard blocked) | consult resolved _fileFacts.js.exports too (CJS module.exports/exports.x); default import satisfied by CJS survivor | verified (checkpoint 44) |
| M-ST-02 | high | change-intelligence.mjs:627-633 (L-2 new path) | from-of-module rename arm flags backward-compat assignment alias (load=fetch) | honor _pythonMeta.varAssignments/callableAliases top-level alias → benign (from-of-module + from-of-symbol + chain) | verified (checkpoint 44) |

### Cycle N findings (fresh review)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| N-AN-01 | high | async.mjs:1606-1621 (pre-existing) | resolveCeleryFunction bare-name path doesn't follow task re-exported through package __init__ → alphabetical pick mis-binds on collision | follow pyImportBindings.get(binding.file)?.get(binding.symbol) re-export before fallback (mirror qualified/G-AS-01) | verified (checkpoint 46) |
| N-HT-01 | high | http-trace.mjs:2366,2372-2374,2401 (pre-existing) | Python HTTP calls dropped for bare from-imported verb / import-aliased module (member-call literal-name gate + regex literal requests./httpx. only) | consult import bindings: httpModuleAlias map + lookbehind-gated bare-verb regex scan; no fabrication for non-HTTP verbs | verified (checkpoint 46) |
| N-ST-01 | high | change-intelligence.mjs:1068-1078 (pre-existing) | J-3 JS deleted-module loop discovers ESM importers only (importedNamesByFile), never require() → CJS declaration-less deletion hidden | CJS require() importer pass via BEFORE resolved imports edges + _fileFacts.js.imports.cjs → HIGH module:removed when no surviving alternative | verified (checkpoint 46) |
| N-ST-02 | high | change-intelligence.mjs:958-962 (upgraded from M disclosure) | removed-used path fires HIGH when removed function still provided via top-level assignment alias (load=other.fetch); M-ST-02 fixed rename only | shared pyProvidesNameViaAlias (varAssignments/callableAliases, _fileFacts.py fallback) gates removed-used push for .py | verified (checkpoint 46) |

### Cycle O findings (fresh review — final audit cycle)

| ID | Sev | Evidence | Root cause | Correction | Status |
|----|-----|----------|------------|------------|--------|
| O-AN-01 | high | async.mjs:1588-1629 (pre-existing) | resolveCeleryFunction re-export follow single-hop; depth≥2 nested facade lands on intermediate re-export → alphabetical pickJob mis-binds on collision | shared transitive cycle-safe followReexport (visited-set, 32-hop cap) in both branches before pickJob | verified (checkpoint 48) |
| O-ST-01 | high | change-intelligence.mjs:974-978,553-558 (REGRESSION from N-ST-02) | removal-alias gate suppresses removed-used without validating RHS target exists (load=fetch, fetch deleted → NameError hidden) | pyProvidesNameViaAlias follows RHS chain to surviving AFTER name (pyChainResolves/pyNameSurvives); shared by removal + M-ST-02 rename paths | verified (checkpoint 48) |
| O-ST-02 | high | change-intelligence.mjs:1101-1115 (pre-existing) | N-ST-01 CJS pass reads js.imports only; bare side-effect require (facts.imports) + module.exports=require re-export (js.reexports) hidden | form-agnostic discovery js.imports OR js.reexports OR facts.imports → resolveJsModuleTarget===deletedFile → AFTER existence | verified (checkpoint 48) |
| O-1 | high | change-intelligence.mjs:1103,1122,1078-1086 (pre-existing) | sanitizeString header pattern redacts node ids/edge targets for 'Basic Auth/' paths; deletion + removed-export gates compare intact file:${file} vs redacted edge target → hide break from strict guard | gates match intact specifier/resolvedFile/node.file identity (mirror robust ESM J-3); pyFileSurvives compares node.file | verified (checkpoint 48) |

## Independent perf verification (lead, isolated WeCertify clone; original untouched)

`git clone --no-hardlinks` of WeCertify into $TMPDIR; auto mode; Node v26.13.1.

| Metric | Baseline (Phase 1) | Verified now | Note |
|--------|--------------------|--------------|------|
| Cold sync (auto) | 8591 ms | 2470 ms | ~3.5× faster (confirms store-worker claim) |
| Files / nodes / edges | 286 / 2372 / 7731 | 286 / 2373 / 8232 | +1 node / +edges from frameworks corrections |
| Warm node lookup | — | 0.11 ms | find + neighbor edges over loaded graph |
| Warm search | — | 0.10 ms | substring over node names |
| Warm graph load (direct store.load, uncached) | — | 54.7 ms | server ST-02 stamp cache avoids re-parse per request |

Cross-language check — siksha-saathi clone (Python; 378 tracked / 278 analyzed files): 2432 nodes / 6331 edges; cold sync (auto) 2594 ms; warm graph load 54.4 ms; node 0.09 ms; search 0.08 ms. Consistent with WeCertify.

Packaging: `npm run verify:package` pass — tarball 691.7 kB packed / 2.1 MB unpacked / 62 files, version 1.0.0-dev.0; isolated install + serve + impact (2 results) OK.

## Explorer browser verification (headless Playwright, real WeCertify clone)

`benchmark-browser.mjs` (WEAVEX_SKIP_SYNTH=1, WEAVEX_RENDER_REPOS=<clone>): 2373 nodes / 8232 edges; canvas 138 ms; overview ready 325 ms (architecture LOD, 25 nodes/75 edges); full detail 118 ms with fullDetailMatch=true (all 2373 nodes render); search 45 ms; pan/zoom median 16.7 ms (60 fps, 0 frames >33 ms); heap 11 MB; **0 console/page errors**. Screenshots: wecertify-overview/subsystems/modules/selected/light. Confirms CW-10/CW-17 render correctly in a real browser. (Synthetic 5000-node screenshots also captured; the 50000-node SwiftShader pass was stopped as too slow — not a defect.)

Flagship `verify-flagship.mjs`: the script was STALE relative to the redesigned Explorer UI ("Live Change Radar" panel → "Live Impact Analysis" banner; "Return to Live" → timeline X button), the dropped `--affected` flag (CW-07), and the removed `ask` AI command. Updated selectors/commands to the current product while preserving all substantive assertions. RE-VERIFIED PASS (all stages A–J): baseline 47 nodes; breaking change detected with consumers AccountSettings/ProfilePage/UserCard; suggested tests fail; strict guard rejects the breaking commit; repair clears it (worktree/staged exit 0); repaired commit advances HEAD; Time Machine 0 browser errors; clean exit. Screenshots 01–07 captured.

## Verified-working (do not re-audit)

- Analyzer: determinism (fresh==incremental byte-identical), re-export/barrel/alias/namespace resolution, filename-collision safety, cross-file inheritance, Python relative/wildcard imports, anonymous default exports, generators/async, JS class decorators, interfaces/types/enums, parser resilience (missing Python/invalid tsconfig/syntax errors/empty/1MB files/spaces+Unicode), intake exclusions, ambiguity refusal.
- Frameworks: per-manifest monorepo discovery (5 units), Next App/Pages API + dynamic params, Express mounts/middleware ordering, FastAPI include_router/Depends, Flask register_blueprint, frontend consumers, DB reads/writes, env refs, queue consumer, external-origin isolation.
- Guard: all 10 mandatory scenarios pass; staged-content pre-commit; outgoing-revision pre-push (cwd-independent); existing-hook composition; idempotent install; byte-for-byte uninstall; detached/worktree/merge pushes; spaces/Unicode staged reads; cross-service dynamic-route tracing; historical diff; suggested tests.
- CLI/packaging: help/exit codes, core flows, machine-output purity (except CW-04), color/unicode gating, human spacing, flag value validation, guard lifecycle, SIGINT cleanup, real tarball + isolated/global/npx install, bin survives normalization, explorer bundled+served, exclusions clean, explorer impact-color safety (unknown dimmed not green), docs/landing mechanics.
