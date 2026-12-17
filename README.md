# Weavex

Weavex is a local-first code intelligence CLI that maps your repository’s services, routes, and dependencies into a local graph so you can check blast radius and API contract changes before committing.

Website: [weavex.mgbuilds.in](https://weavex.mgbuilds.in/) · [GitHub](https://github.com/monojitgoswami69/Weavex) · npm: coming soon (not yet published)

It indexes JavaScript, TypeScript, JSX, TSX, Python, Prisma, Drizzle, SQL, MongoDB, Qdrant, Redis, Docker, Compose, Kubernetes, GitHub Actions, Terraform, manifests, and project documentation inside a local Git repository using Tree-sitter WASM and optional compiler-backed semantic analysis. Indexing needs no background AI enrichment, no API keys, and no external model servers.

An **optional Geniffy engineering-memory layer** (Studio1 Buildathon PS-05 "Shared Memory for Coding Agents") lets multiple coding agents and sessions **save → return → retrieve → continue** work on the same project. It is opt-in and off by default; the local graph, Explorer, impact analysis, and Git Guard stay fully offline. See [Shared Engineering Memory](#shared-engineering-memory-geniffy--studio1-buildathon-ps-05).

## Requirements & Platforms

- **Node.js**: `>= 22.13.0` (uses built-in `node:sqlite`)
- **Git**: required on `PATH`
- **Python 3** (`python3` or `python`, optional): enables supplementary Python AST, `symtable`, and Pyright semantic upgrades. When Python is absent (or with `--analysis structural`), Weavex builds a complete Base Graph purely through Tree-sitter WASM across JS, TS, JSX, TSX, and Python.
- **Platforms**: macOS, Linux, and Windows (browser auto-open supports `open`, `xdg-open`, and `cmd /c start`)

## Quick Start

1. **Install Weavex** from source. The package is **not yet published to npm**; `npm install -g` / `npx` will be available after publication.
   ```sh
   git clone https://github.com/monojitgoswami69/Weavex.git
   cd Weavex
   npm ci
   npm --prefix explorer ci
   npm run build:explorer
   npm link
   ```
   Once published to npm, global install will be:
   ```sh
   npm install -g @monojitgoswami69/weavex
   weavex --help
   weavex doctor
   ```
2. **Navigate to a Git repository**:
   ```sh
   cd /path/to/your-repo
   ```
3. **Initialize & index the codebase**:
   ```sh
   weavex init
   weavex status
   ```
4. **Open the Service-Aware WebGL Explorer**:
   ```sh
   weavex serve
   ```
   `weavex serve` starts a loopback-only HTTP + SSE server (`127.0.0.1`), opens the prebuilt WebGL2 Explorer (unless `--no-open` is passed), and streams versioned live `graph-delta` and `change-report` updates as files change.
5. **Inspect working-tree or commit changes**:
   ```sh
   weavex check --explain
   weavex impact <symbol>
   weavex test
   ```
6. **Optionally install Git guards**:
   ```sh
   weavex guard install --strict
   ```
7. **Optionally connect an MCP-compatible coding agent** (works even before `weavex init`, so your agent can query Weavex’s graph tools directly from its own chat interface):
   ```sh
   weavex mcp list
   weavex mcp install --agent claude-code --scope project --skills yes --dry-run
   weavex mcp install --agent claude-code --scope project --skills yes --yes
   ```

## Commands

```text
weavex init [directory] [--analysis auto|structural|full]
weavex status [directory] [--verbose] [--json]
weavex doctor [directory]
weavex sync [directory] [--analysis auto|structural|full]
weavex watch [directory] [--analysis auto|structural|full]
weavex history [limit] [directory]
weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--scope production|all] [--tests] [--json]
weavex risk <symbol> [--revision SHA] [--depth N] [--scope production|all] [--json]
weavex why <symbol> [--depth N] [--json]
weavex trace <route-or-symbol> [--json]
weavex query <expression> [--limit N] [--json]
weavex review [--base REV] [--target REV] [--staged] [--run] [--json]
weavex tests [--staged] [--run] [--json]
weavex owners <symbol> [--file PATH] [--json]
weavex check [directory] [--staged] [--incoming] [--pre-push] [--explain] [--json] [--strict] [--base REV] [--target REV] [--analysis auto|structural|full]
weavex guard <install|status|uninstall> [directory] [--strict] [--pre-push] [--json]
weavex test [directory] [--staged] [--json] [--base REV] [--target REV]
weavex diff <revA> <revB> [directory] [--explain] [--json]
weavex serve [directory] [--port N] [--no-open] [--analysis auto|structural|full]
weavex mcp [serve] [directory]
weavex mcp list [directory] [--json]
weavex mcp install [directory] [--agent <name>] [--scope global|project] [--skills yes|no] [--dry-run] [--yes] [--json]
weavex mcp remove [directory] [--agent <name>] [--scope global|project|all] [--dry-run] [--yes] [--json]
weavex mcp skills [list|install|remove|print] [directory] [--agent <name>] [--scope global|project|all] [--dry-run] [--yes] [--generic] [--json]
weavex memory <setup|status|sync|search|briefing|record|handover|forget> [directory] [--space <name>] [--yes] [--json]   # opt-in Geniffy memory (see below)
```

Analysis modes (`--analysis` or `WEAVEX_ANALYSIS_MODE`):
- `auto` (default): Tree-sitter structural base graph (`phase: 'structural'`) upgraded with bundled TypeScript Compiler API and optional local Python AST/Pyright semantic passes, gracefully falling back to Tree-sitter when Python/Pyright are unavailable.
- `structural`: Pure Tree-sitter WASM + lightweight syntax extraction without creating a TypeScript `Program` or spawning Python/Pyright.
- `full`: Runs all supplementary semantic engines and surfaces availability diagnostics cleanly.

## Detector & Graph Coverage

- **Applications & Workspaces**: recursive application/service/worker/CLI/library discovery from manifests (`package.json`, `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements*.txt`, pnpm/Lerna/Turbo/Nx, Dockerfiles, Compose, Procfiles, cloud deployment manifests), compiler configs, and entry points. Every source file has one `belongs_to` owner (`owner -> file`) and an execution context (`category` + `runtime`).
- **Structure & Packages**: repository, workspaces, applications, subsystems, directories, internal/external packages, entry points, and cross-application `depends_on` / `imports_from` / `exposes` / `configured_by` / `runs` / `executes` edges.
- **Language Semantics**: functions, classes, methods, interfaces, type aliases, enums, exported constants, decorators, validation schemas (Zod/Yup/Joi/Pydantic), TypeScript `tsconfig.json` path aliases, scoped Python import roots (`pythonRoots`) with ambiguity reporting, Pyright execution environments, and Tree-sitter AST recovery fallback via `ts.createSourceFile`.
- **Frontend**: React & Next.js (root and nested App/Pages Router pages, layouts, re-exported route handlers, `'use client'`/`'use server'` boundaries, server actions), components, custom hooks, React Context providers/consumers, Zustand/Redux stores, API clients, JSX renders, navigation.
- **Backend & Networking**: Express (apps, routers, mounted prefixes, inline/factory/array middleware, static proxies), Node `http`, NestJS (`@Controller`, `@UseGuards`, `@UseInterceptors`, `@UsePipes`, `@Module`, constructor DI), Next.js (`middleware.ts`, `proxy.ts`, `next.config.*` `basePath`/rewrites/redirects, App Router re-exports), FastAPI (`APIRouter`, nested cross-file `include_router` prefixes, `Depends()`/`Security()`/`Annotated`, router dependencies, middleware, lifespan, WebSockets, `dependency_overrides`), Flask (`Blueprint`, `register_blueprint`, `add_url_rule`, hooks), Django & DRF (`urlpatterns`, nested `include()`, CBV `.as_view()`, ViewSet routers), WebSockets, GraphQL decorators.
- **HTTP Request Tracing**: origin- and port-aware resolution for `fetch()`, Axios, HTTP wrapper functions, `requests`/`httpx`, template literals, and cross-service `calls_service` aggregation. Arbitrary external URLs never link to local routes and emit sanitized `external_api` nodes instead.
- **Database, Cache & Storage**: Prisma, Drizzle ORM (tables, columns, `.references()`, column writes), TypeORM, Sequelize, Mongoose, MongoDB (`motor`/`pymongo`/`mongodb` collections & indexes), Qdrant vector collections, Django ORM, SQLAlchemy, Supabase, raw SQL & migrations, Redis (client calls + static Lua script command extraction without executing Lua), S3, and GCS storage buckets.
- **External SDKs & AI App Code Tracking**: detects application code calling LLM, embedding, storage, email, payments, and auth SDKs (`invokes_llm`, `generates_embedding`, `calls_service`, `ai_model` nodes), ignoring unused installed packages.
- **Async, Infra & Testing**: Node `EventEmitter`, Bull/BullMQ queues/jobs/workers, Celery tasks, cron/scheduled tasks, Kafka/AMQP topics, environment variable **names only**, Jest/Vitest/`node:test`/Mocha/Pytest/unittest suites/cases/mocks/fixtures, test-override isolation (`patches` + `test-override` diagnostics), `substitutes` edges (`vi.mock`, `spyOn.mockImplementation`, `__mocks__`, `moduleNameMapper`, DI container overrides), Markdown docs & ADRs.

## Relationship-Aware Impact Analysis

`weavex impact` separates storage direction, change-propagation direction, and execution context (`--scope production|all`):

- Dependency/consumer edges (`calls`, `imports`, `handles`, `reads_from`, `writes_to`, `fetches`, `submits_to`, `requests`, `tests`, etc.) propagate in reverse (`target` change impacts `source`).
- Action edges (`intercepts`, `protects`, `migrates`, `publishes`, `enqueues`, etc.) propagate forward (`source` change impacts `target`).
- In `--scope production` (default in the UI, optional on CLI), traversal does not pass through non-production files (`test`, `fixture`, `mock`, `script`).
- Structural containment (`contains`, `belongs_to`) is never traversed generally (with schema-specific upward propagation from `column` to owning `table`/`model`).

```sh
weavex impact certificates --depth 4
weavex impact sendEmailV2 --scope production --json
weavex impact sendEmailV2 --tests --json
weavex impact authGuard --edges protects,handles,requests
```

## Change Intelligence, API Contract Checks & Weavex Guard

Weavex compares repository revisions (`HEAD -> WORKTREE`, `HEAD -> INDEX` staged blobs, or `COMMIT A -> COMMIT B`) deterministically to detect structural changes, breaking API contracts (`Express`, `NextResponse`, `FastAPI` <-> `fetch`, Axios, 1-hop API wrappers, React/TSX consumers), required parameter additions, removed exports, affected services, and impacted test files (`Vitest`, `Jest`, `node:test`, `pytest`, `unittest`).

```sh
weavex check                       # Analyze HEAD -> WORKTREE (advisory exit 0)
weavex check --staged --strict     # Pre-commit check on staged Git index (exit 1 on breaking CRITICAL/HIGH)
weavex check --incoming            # Compare previous indexed HEAD against current HEAD (pull/checkout transitions)
weavex check --pre-push            # Inspect committed ref ranges from Git pre-push stdin
weavex check --explain             # Print detailed consumer locations and remediations
weavex check --json                # Emit versioned v1 change report JSON
weavex diff HEAD~1 HEAD --explain  # Compare two Git revisions
weavex test --staged               # List statically affected test files & runnable commands
weavex guard install               # Install advisory wrapper (preserves & composes existing shell hooks)
weavex guard install --strict      # Block commits when CRITICAL/HIGH breaking changes are staged (exit 2 if weavex missing)
weavex guard status                # Inspect installed hook status
weavex guard uninstall             # Restore preserved original hook and remove Weavex wrapper
```

`weavex check` exit codes: `0` (clean or advisory findings), `1` (blocking `CRITICAL`/`HIGH` breaking findings with `--strict`), `2` (invalid options, bad revision, or analysis failure). Hooks set `WEAVEX_GUARD_RUNNING=1` to avoid recursion and never initiate LLM inference.

## Live Change Radar, Time Machine & MCP Server

- **Live Change Radar & Time Machine** (`weavex serve`): `LIVE CHANGES` highlights breaking/stale consumers, modified/added nodes, and removed symbols over live `change-report` SSE events. Developers can inspect affected consumers, trace paths (`View impact`), check suggested tests, or scrub commit history with the Time Machine bar.
- **Interactive Guard Demo**: run `npm run demo:guard` to walk offline through baseline -> breaking `username` removal -> Live Change Radar & deterministic explanation -> rejected breaking commit -> staged consumer/test repair -> clean commit -> Time Machine history.
- **Offline Architecture Walkthrough**: run `npm run demo` to launch a live sample storefront + Express API and toggle `loadOrders` filter changes live in the Explorer.
- **Local Stdio MCP Server** (`weavex mcp [directory]`): runs over clean newline-delimited JSON-RPC 2.0 on stdout (diagnostics on stderr) and works even in a fresh, uninitialized repository with **zero automatic indexing or LLM calls on connect**. It exposes repository-scoped lifecycle tools (`get_weavex_status`, `initialize_weavex`, `analyze_repository`) plus read-only architectural query and change-safety tools (`search_symbols`, `get_node`, `get_dependencies`, `get_dependents`, `get_blast_radius`, `assess_change`, `plan_change`, `verify_change`, `get_owners`, `get_worktree_changes`, `get_breaking_changes`, `get_affected_tests`, `compare_revisions`, `get_service_map`, `trace_request`). `assess_change` returns a quantified change-risk score + verdict + proof paths; `plan_change` returns a safe ordered edit sequence; `verify_change` runs the breaking-change gate and identifies (or, with `runTests:true`, executes) the exact affected tests, returning a `pass`/`warn`/`fail` verdict; `get_owners` reports git ownership + churn. Large responses accept `budget_chars` for token-budgeting. Never edits source code; the only execution is `verify_change` optionally running the repository's own statically-identified test commands (bounded, opt-in).
- **Optional Geniffy memory workflow tools** (when `weavex memory setup` is configured): `get_task_context`, `get_session_briefing`, `match_skills`, `check_skills` (read), and `record_engineering_memory`, `record_session_handover`, `record_session`, `record_skill_outcome`, `correct_memory` (write). Without a key/config they degrade gracefully and every local graph tool keeps working. See [Shared Engineering Memory](#shared-engineering-memory-geniffy--studio1-buildathon-ps-05).

## Coding Agent Integrations & Skills

Weavex can safely configure MCP connections (tools) and reusable `SKILL.md` workflow instructions separately without touching unrelated user settings. Every existing file modification creates a timestamped `.bak.*` backup, writes atomically via a temporary file, preserves JSONC comments and TOML sections, refuses malformed configs, and requires interactive confirmation (or explicit `--yes` non-interactively).

### Claude Code plugin (commands, verifier agent, Git Guard hooks)

A complete, validated Claude Code plugin ships in [`plugins/weavex/`](plugins/weavex/README.md): five slash commands (`/weavex:weavex-risk|review|tests|trace|why`), a **read-only `weavex-verifier` subagent** to delegate to before claiming a task done or committing, a `weavex` skill, an auto-wired MCP server, and two hooks — a post-edit reminder and a pre-commit **Git Guard** that blocks commits containing breaking changes (`weavex check --strict`, exit 2). Install locally with `claude --plugin-dir plugins/weavex`, or via the marketplace manifest (`.claude-plugin/marketplace.json`): `/plugin marketplace add monojitgoswami69/Weavex` then `/plugin install weavex@weavex`. Codex (`AGENTS.md` + `config.toml`) and Cursor (`mcp.json` + always-on `.mdc` rule) snippets are bundled in the same directory. The plugin is best-effort at the agent layer; for a hard git-level gate use `weavex guard install --strict`.

### Supported Clients & Verified Configuration Paths

| Agent (`--agent`) | MCP Support & Format | Global Config (`--scope global`) | Project Config (`--scope project`) | Skills Support (`weavex mcp skills`) |
|---|---|---|---|---|
| `codex` | `stdio` (TOML `[mcp_servers.weavex]`) | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` | `.codex/config.toml` (team-committable) | `~/.agents/skills/weavex/SKILL.md` / `.agents/skills/weavex/SKILL.md` |
| `claude-code` | `stdio` (JSON `mcpServers`) | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`) | `.mcp.json` (team-committable) | `~/.claude/skills/weavex/SKILL.md` / `.claude/skills/weavex/SKILL.md` |
| `opencode` | `stdio` via `"type": "local"` (JSON/JSONC flat `mcp.<name>`, `enabled`) | `$XDG_CONFIG_HOME/opencode/opencode.json` (or `~/.config/opencode/opencode.json`; `%USERPROFILE%\.config\opencode\opencode.json` on Windows) | `opencode.json` or `opencode.jsonc` (team-committable) | `~/.config/opencode/skills/weavex/SKILL.md` / `.opencode/skills/weavex/SKILL.md` |
| `cursor` | `stdio` (JSON/JSONC `mcpServers`) | `~/.cursor/mcp.json` (`%USERPROFILE%\.cursor\mcp.json` on Windows) | `.cursor/mcp.json` (team-committable) | `~/.cursor/skills/weavex/SKILL.md` / `.cursor/skills/weavex/SKILL.md` |
| `antigravity` | `stdio` (JSON `mcpServers`) | `~/.gemini/config/mcp_config.json` | `.agents/mcp_config.json` (team-committable) | `~/.gemini/config/skills/weavex/SKILL.md` / `.agents/skills/weavex/SKILL.md` |
| `copilot` | `"local"` global (`tools: ["*"]`) / `"stdio"` project (JSON) | `~/.copilot/mcp-config.json` (`$COPILOT_HOME`, Copilot CLI `mcpServers`) | `.vscode/mcp.json` (VS Code Copilot Workspace `servers`, team-committable) | `~/.copilot/skills/weavex/SKILL.md` / `.github/skills/weavex/SKILL.md` |

### MCP Setup & Skill Commands

```sh
weavex mcp list                                                         # Detect installed & configured agents + skills
weavex mcp install                                                      # Interactive setup wizard (agents, scope, skills, preview)
weavex mcp install --agent cursor --scope project --skills yes --dry-run
weavex mcp install --agent codex --scope global --skills yes --yes      # Non-interactive setup with explicit --yes
weavex mcp remove --agent cursor --scope all                            # Remove only Weavex entries cleanly (with backup)

weavex mcp skills list                                                  # List global & project skill paths
weavex mcp skills print                                                 # Print Weavex SKILL.md without writing
weavex mcp skills print --generic                                       # Print portable AGENTS.md / CLAUDE.md snippet
weavex mcp skills install --agent codex --scope project                 # Install .agents/skills/weavex/SKILL.md
weavex mcp skills remove --agent codex --scope all                      # Remove only Weavex-managed SKILL.md
```

### Verified Manual MCP Config Examples

- **Claude Code / Cursor / Antigravity / Copilot CLI (`mcpServers` JSON):**
```json
{
  "mcpServers": {
    "weavex": {
      "command": "weavex",
      "args": ["mcp", "/path/to/repo"]
    }
  }
}
```
- **Codex (`config.toml`):**
```toml
[mcp_servers.weavex]
command = "weavex"
args = ["mcp", "/path/to/repo"]
enabled = true
```
- **OpenCode (`opencode.json`):**
```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "weavex": {
      "type": "local",
      "command": ["weavex", "mcp", "/path/to/repo"],
      "enabled": true
    }
  }
}
```
- **VS Code Copilot Workspace (`.vscode/mcp.json`):**
```json
{
  "servers": {
    "weavex": {
      "type": "stdio",
      "command": "weavex",
      "args": ["mcp", "/path/to/repo"]
    }
  }
}
```

## Shared Engineering Memory (Geniffy · Studio1 Buildathon PS-05)

Weavex optionally syncs an evidence-based summary of your code graph to **[Geniffy](https://geniffy.com)** (a hosted memory layer for coding agents) so multiple agents/sessions can **save → return → retrieve → continue** work on the same project. This is the Studio1 Buildathon **PS-05 "Shared Memory for Coding Agents" (Path 2)** integration. It is **opt-in and off by default**: the local graph, Explorer, impact analysis, and Git Guard all work fully offline with no Geniffy account.

> **Verified live** against the real Geniffy API (15 Dec 2026): incremental sync, cross-session recall + graph validation, recording, handover, forget, and space isolation all pass; the live demo shows the full save→return→retrieve→continue "memory moment". The key is read only from `GENIFFY_API_KEY` (env), never committed.

**Division of responsibility.** Weavex stays the deterministic source of truth (local SQLite graph + Git history). Geniffy manages semantic indexing/recall — Weavex does **not** build its own embeddings or vector store. Weavex uploads concise, grounded *representations* (overview, services, routes, important symbols, resources, tests) plus engineering memories (decisions, failed approaches, verified fixes, risks, handovers), then resolves Geniffy's recall back against the current graph, flagging stale/missing references.

### Where Geniffy is used (file map)

| Concern | File |
|---|---|
| REST client (auth, space, retries, errors; dependency-free `fetch`) | [src/geniffy.mjs](src/geniffy.mjs) |
| Evidence-based graph → memory representations | [src/memory-representations.mjs](src/memory-representations.mjs) |
| Opt-in config, incremental sync, recall + validation, record/handover/forget | [src/memory.mjs](src/memory.mjs) |
| `weavex memory` CLI | [src/memory-cli.mjs](src/memory-cli.mjs) |
| MCP workflow tools | [src/mcp.mjs](src/mcp.mjs) |
| Measured 4-arm benchmark | [benchmarks/scripts/benchmark-memory.mjs](benchmarks/scripts/benchmark-memory.mjs) |
| Cross-session demo | [scripts/demo-memory.mjs](scripts/demo-memory.mjs) |

### Setup (Path 2: one shared project space, a scoped key per teammate)

1. Create a key at <https://geniffy.com/app/keys> (starts `gnf_live_`). For a team, create one shared space and a key scoped to it per teammate, and pass the same `--space` to every tool.
2. Provide the key via the environment only — **never commit it**:
   ```sh
   export GENIFFY_API_KEY=gnf_live_…        # or a git-ignored .env (see .env.example)
   ```
3. Opt in and sync:
   ```sh
   weavex memory setup --space myproject --project "My Project" --yes
   weavex memory sync --wait 30
   weavex memory status --probe
   ```

### Memory commands

```text
weavex memory setup --space <name> [--project <name>] [--yes] [--dry-run] [--dir <path>]
weavex memory status [--probe] [--json] [--dir <path>]
weavex memory sync [--wait <seconds>] [--dry-run] [--json] [--dir <path>]
weavex memory search <query> [--limit N] [--json] [--dir <path>]
weavex memory briefing [--cue <text>] [--budget <chars>] [--json] [--dir <path>]
weavex memory record --kind <decision|failed_approach|fix|risk> --text <text> [--refs a,b] [--verified] [--why <text>] [--instead <text>] [--session <id>]
weavex memory handover --done <text> --next <text> [--blocked <a|b>] [--session <id>] [--note <text>]
weavex memory forget [--space] --yes [--dir <path>]
weavex memory match "<error>" [--command <cmd>] [--project <name>] [--json] [--dir <path>]
weavex memory session --transcript <file.json> [--session-id <id>] [--tool <name>] [--branch <b>] [--commits <c>] [--title <t>]
weavex memory skills [--check] [--state <active|retired>] [--project <name>] [--json] [--dir <path>]
weavex memory outcome --id <skill id> (--helped|--failed) [--json]
weavex memory correct --id <memory id> --text <text> [--json]
weavex memory blocks [--limit N] [--json] [--dir <path>]   # Git Guard blocks remembered locally (auto-recorded on strict blocks)
```

### MCP workflow tools

With memory configured, `weavex mcp` also exposes:
- `get_task_context` — Geniffy briefing + recall resolved against the current graph (currency: `current`/`stale`/`missing`), 1-hop relationships, and recorded failed approaches. Compact and bounded.
- `get_session_briefing` — fast project briefing + failed attempts (no model call).
- `record_engineering_memory` — save a decision/failed_approach/fix/risk, with optional `why`/`instead` for failed approaches (write). Git Guard strict-mode blocks are auto-recorded as failed approaches and surfaced in the briefing tools.
- `record_session_handover` — save done/next/blocked for the next session (write).
- `match_skills` — on a failed tool/command, the proven fix (skill card) + prior failed attempts matched by the error's own words; each skill's mentions validated against the current graph (currency: `current`/`partial`/`stale`).
- `record_session` — save a whole coding session WITH its tool calls so Geniffy learns proven skills + failed attempts (write).
- `check_skills` — validate each active skill's mentions (files/symbols) against the current graph and report found/missing to Geniffy.
- `record_skill_outcome` — report whether a matched skill helped or failed again (write).
- `correct_memory` — mark a recalled memory wrong (never used again) and save the correction (write).

### The skills loop (PS-05: never repeat a failed fix)

Geniffy learns **skills** (proven fixes) and **attempts** (failed fixes) from whole sessions saved with their tool calls (`record_session` / `weavex memory session`). When a tool or command fails, `match_skills` / `weavex memory match "<error>"` returns the proven fix as a ready-to-read card plus prior failed attempts matched by the error's own words — so an agent skips the dead end and applies the fix that worked. Weavex adds deterministic grounding: each skill's mentions (files/symbols) are validated against the **current local graph** (`current`/`partial`/`stale`), and `check_skills` reports which mentions are gone so Geniffy can set aside or retire stale skills. `record_skill_outcome` closes the loop (three failures without a success retire a skill), and `correct_memory` marks a mistaken recall wrong and saves the fix.

### Git Guard blocks become shared memory (PS-05: know what causes errors)

Weavex's **Git Guard** (`weavex guard install --strict`) blocks commits/pushes that introduce CRITICAL/HIGH breaking changes (e.g. removing an export that consumers still import). When memory is enabled, each strict-mode block is **auto-recorded as a verified `failed_approach`** — the breaking findings, the affected files/symbols, *why* it breaks, and *what to do instead* — deduplicated by content. Any agent connecting via MCP then instantly sees it in `get_session_briefing` / `get_task_context` as a prior failed attempt, so it knows what kind of change gets blocked **before** trying it. The recording is best-effort and bounded (short timeout, no retries): it never hangs the hook or changes the block, and degrades silently when Geniffy is unavailable. List what has been remembered locally with `weavex memory blocks` (offline). Disable auto-recording by setting `recordGuardBlocks:false` in the memory config.

### Reproduce the demo & benchmark

```sh
npm run demo:memory                              # save→return→retrieve→continue across two agents (offline mock)
GENIFFY_API_KEY=gnf_live_… npm run demo:memory   # same flow against live Geniffy
npm run benchmark:memory                         # 4 arms: baseline / graph / Geniffy / combined (--json for raw)
```

The benchmark reports **measured** retrieval-payload size, tool calls, latency, target-entity correctness, and currency validation; token counts are a clearly-labeled `chars/4` **estimate**. Offline it uses a deterministic mock recall; with `GENIFFY_API_KEY`, `npm run benchmark:memory -- --live` measures real Geniffy semantic recall (verified 15 Dec 2026). Real agent token savings still require a model run (see the report's LIMITATIONS).

### Data & privacy (Geniffy)

- **Opt-in only.** Nothing is sent to Geniffy until `weavex memory setup --yes` with a key present.
- **What is sent:** concise grounded representations (names, signatures/docstrings, routes, relationships, file paths) and the engineering memories you explicitly record — **not** full source files. Inferred relationships are labelled "(inferred)".
- **Key handling:** the API key is read from `GENIFFY_API_KEY` (env or git-ignored `.env`) only; it is **never** written to the repo, the `.weavex` graph DB, logs, or tool results.
- **Isolation & deletion:** each repo maps to a space; use one shared space per project (Path 2). `weavex memory forget` deletes this project's synced sources; `--space` deletes the whole space.
- Use synthetic or consented data only. `.env`/`.env.local` are git-ignored; `.env.example` is tracked.

### Inherited baseline vs new Buildathon work

Weavex is derived from the author's earlier **Relio** project (MIT; see [NOTICE](NOTICE)). The local graph engine, detectors, impact/contract analysis, Explorer, Git Guard, and MCP query tools are the **inherited baseline**. The **new Studio1 Buildathon work** is the Geniffy engineering-memory integration above: client, representations, incremental sync, recall + validation, record/handover/forget, the skills loop (session save → skill match → graph-validated check → outcome → correct), Git Guard block reasons auto-recorded to shared memory and surfaced in agent briefings, the `weavex memory` CLI, the 9 MCP workflow tools, benchmark, demo, and tests.

## Privacy & Intake Boundaries

- Core graph generation, structural analysis, contract checking, blast radius, and Explorer visualization run locally on your machine with **zero LLM inference**.
- If you want conversational graph Q&A, connect an MCP-compatible coding agent with `weavex mcp` so it can query Weavex’s architecture tools from its own chat interface.
- External MCP clients control how they handle the structured JSON tool results returned by `weavex mcp`.
- `.env` and `.env*` variants (including `.envrc*`), private keys, certificates, keystores, service-account JSONs, `.npmrc`/`.pypirc`/`.netrc`, and credential data files are excluded from intake; only `.env.example`/`.env.sample`/`.env.template` are scanned for uppercase variable names.
- Centralized sanitization strips URL userinfo, fragments, query parameter values (retaining parameter names only), Bearer/Basic auth headers, and connection-string passwords across snapshots, APIs, and MCP responses.
- Add `.weavexignore` in a repository root for project-specific ignore patterns.
- Snapshots are stored unencrypted in `.weavex/project.weavex` (SQLite with WAL mode and atomic transactions, ignored by `.weavex/.gitignore`).
- **Geniffy memory is opt-in and separate** from local intake: only concise grounded representations and explicitly recorded engineering memories are synced (never full source or the API key). See [Data & privacy (Geniffy)](#data--privacy-geniffy).

## Verification & Benchmarks

```sh
npm test                 # Full test suite
npm run test:accuracy    # Framework, HTTP tracing, DB, and P0 privacy/zero-inference regression tests
npm run test:incremental # Incremental parity, symbol-level diffing, and SSE delta tests
npm run test:integration # CLI and embedded server tests
npm run benchmark        # Synthetic expected/forbidden edge checks + optional --repo /path/to/repo
npm run benchmark:render # Playwright WebGL overview & full-detail benchmarks
npm run benchmark:memory # Geniffy memory: 4-arm retrieval benchmark (baseline/graph/Geniffy/combined)
npm run demo:memory      # Cross-session save→return→retrieve→continue demo (offline mock or live Geniffy)
GENIFFY_API_KEY=gnf_live_… node --test test/memory-live.test.mjs   # live Geniffy smoke (auto-skipped without a key)
npm run verify:package   # Clean isolated npm pack + tarball install verification
npm run verify:flagship  # End-to-end Playwright + CLI flagship demo acceptance check
```

## Known Limitations & Troubleshooting

- Dynamic runtime dispatch, computed URLs without static base/route bindings, unresolvable `app.state` lookups inside inline lambdas, and metaprogramming remain reported in `unresolved` rather than guessed.
- Lockfiles are excluded to prevent transitive dependency graph explosion.
- Headless software-rendered WebGL (SwiftShader) frame times on 25k–50k+ node full-detail views are slower than hardware-accelerated GPU sessions.
- API response-field contract tracing covers Express (including same-file response helpers up to depth 3), Next.js `NextResponse`/`Response`, FastAPI handlers, `fetch()`, Axios, and 1-hop API wrappers with static/literal object properties or Pydantic return models up to depth 2. Imported helpers, computed calls, and dynamic spreads remain marked dynamic and are reported conservatively.
- Git pre-commit hooks require an initialized or readable Git index (`HEAD` unborn commits are supported) and never execute repository test suites automatically.
- If `weavex serve` reports `Weavex is not initialized`, run `weavex init` inside that Git repository first.
- If Python semantic resolution falls back to AST-only mode, verify `python3` or `python` is available on `PATH`.
- If a setup run fails with `Malformed JSON/TOML`, repair the syntax error in that client config file first; Weavex refuses to overwrite malformed user configs.
- If `weavex` is not on your `PATH`, Weavex records the local Node executable + launcher path cleanly; link or install `weavex` globally for portable team-shared `.mcp.json` / `.codex/config.toml` configs. Restart or reload your coding client after modifying MCP settings.

## License

MIT © Monojit Goswami. See [LICENSE](LICENSE). Weavex is derived from the author's earlier Relio project; see [NOTICE](NOTICE) for provenance and the inherited baseline.
