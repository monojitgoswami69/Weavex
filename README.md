# Weavex

Weavex is a local-first code intelligence engine that continuously maps your software architecture, detects potentially breaking changes, and gives developers and AI coding agents the context to make safer changes.

Website: [weavex.mgbuilds.in](https://weavex.mgbuilds.in/) · [GitHub](https://github.com/monojitgoswami69/Weavex) · [npm](https://www.npmjs.com/package/@monojitgoswami69/weavex)

It indexes JavaScript, TypeScript, JSX, TSX, Python, Prisma, Drizzle, SQL, MongoDB, Qdrant, Redis, Docker, Compose, Kubernetes, GitHub Actions, Terraform, manifests, and project documentation directly inside a local Git repository using Tree-sitter WASM and optional compiler-backed semantic analysis — with zero background AI enrichment, zero mandatory API keys, and zero external model servers required.

## Requirements & Platforms

- **Node.js**: `>= 22.13.0` (uses built-in `node:sqlite`)
- **Git**: required on `PATH`
- **Python 3** (`python3` or `python`, optional): enables supplementary Python AST, `symtable`, and Pyright semantic upgrades. When Python is absent (or with `--analysis structural`), Weavex builds a complete Base Graph purely through Tree-sitter WASM across JS, TS, JSX, TSX, and Python.
- **Platforms**: macOS, Linux, and Windows (browser auto-open supports `open`, `xdg-open`, and `cmd /c start`)

## Quick Start

1. **Install Weavex** from GitHub or a local checkout:
   ```sh
   npm install --global git+https://github.com/monojitgoswami69/Weavex.git
   weavex --help
   ```
   Or build and link from source:
   ```sh
   git clone https://github.com/monojitgoswami69/Weavex.git
   cd Weavex
   npm ci
   npm --prefix explorer ci
   npm run build:explorer
   npm link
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
   weavex test --affected
   ```
6. **Optionally install Git guards**:
   ```sh
   weavex guard install --strict
   ```
7. **Optionally connect an MCP-compatible coding agent** (works even before `weavex init`):
   ```sh
   weavex integrations list
   weavex integrations setup --client claude-code --scope project --dry-run
   weavex integrations setup --client claude-code --scope project
   weavex skills install --client claude-code --scope project
   ```
8. **Optionally configure on-demand AI chat** (uses deterministic local graph search when unset):
   ```sh
   export WEAVEX_AI_URL="https://your-provider.example/v1/chat/completions"
   export WEAVEX_AI_MODEL="your-model-name"
   export WEAVEX_AI_KEY="your-api-key" # if required by your endpoint
   weavex ask "What did I just change and what could break?"
   ```

## Commands

```text
weavex init [directory] [--analysis auto|structural|full]
weavex status [directory]
weavex doctor [directory]
weavex sync [directory] [--analysis auto|structural|full]
weavex watch [directory] [--analysis auto|structural|full]
weavex history [limit] [directory]
weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--scope production|all] [--tests] [--json]
weavex check [directory] [--staged] [--incoming] [--pre-push] [--explain] [--json] [--strict] [--base REV] [--target REV] [--analysis auto|structural|full]
weavex guard <install|status|uninstall> [directory] [--strict] [--pre-push] [--json]
weavex test [directory] [--affected] [--staged] [--json] [--base REV] [--target REV]
weavex diff <revA> <revB> [directory] [--explain] [--json]
weavex ask "Which endpoints depend on this function?"
weavex chat [directory]
weavex serve [directory] [--port N] [--no-open] [--analysis auto|structural|full]
weavex mcp [directory]
weavex integrations [list|setup|remove] [directory] [--client <name>] [--scope user|project|all] [--dry-run] [--yes] [--json]
weavex skills [list|print|install|remove] [directory] [--client <name>] [--scope project|user|all] [--dry-run] [--yes] [--generic] [--json]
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
weavex test --affected --staged    # List statically affected test files & runnable commands
weavex guard install               # Install advisory wrapper (preserves & composes existing shell hooks)
weavex guard install --strict      # Block commits when CRITICAL/HIGH breaking changes are staged (exit 2 if weavex missing)
weavex guard status                # Inspect installed hook status
weavex guard uninstall             # Restore preserved original hook and remove Weavex wrapper
```

`weavex check` exit codes: `0` (clean or advisory findings), `1` (blocking `CRITICAL`/`HIGH` breaking findings with `--strict`), `2` (invalid options, bad revision, or analysis failure). Hooks set `WEAVEX_GUARD_RUNNING=1` to avoid recursion and never initiate LLM inference.

## Live Change Radar, Time Machine & MCP Server

- **Live Change Radar & Time Machine** (`weavex serve`): `LIVE CHANGES` floats in the Explorer over live `change-report` SSE events, highlighting breaking/stale consumers, modified/added nodes, and removed ghosts. Developers can jump to affected consumers, inspect paths (`View impact`), check suggested tests, ask `Weavex AI` (`"What did I just break?"`), or scrub commit history with the Time Machine bar.
- **Interactive Guard Demo**: run `npm run demo:guard` to walk offline through baseline -> breaking `username` removal -> Live Change Radar & deterministic explanation -> rejected breaking commit -> staged consumer/test repair -> clean commit -> Time Machine history.
- **Offline Architecture Walkthrough**: run `npm run demo` to launch a live sample storefront + Express API and toggle `loadOrders` filter changes live in the Explorer.
- **Local Stdio MCP Server** (`weavex mcp [directory]`): runs over clean newline-delimited JSON-RPC 2.0 on stdout (diagnostics on stderr) and works even in a fresh, uninitialized repository with **zero automatic indexing or LLM calls on connect**. It exposes repository-scoped lifecycle tools (`get_weavex_status`, `initialize_weavex`, `analyze_repository`) plus 11 read-only architectural query tools (`search_symbols`, `get_node`, `get_dependencies`, `get_dependents`, `get_blast_radius`, `get_worktree_changes`, `get_breaking_changes`, `get_affected_tests`, `compare_revisions`, `get_service_map`, `trace_request`). Never edits source code or executes arbitrary shell commands.

## Coding Agent Integrations & Skills

Weavex can safely configure MCP connections (tools) and reusable `SKILL.md` workflow instructions separately without touching unrelated user settings. Every existing file modification creates a timestamped `.bak.*` backup, writes atomically via a temporary file, preserves JSONC comments and TOML sections, refuses malformed configs, and requires interactive confirmation (or explicit `--yes` non-interactively).

### Supported Clients & Verified Configuration Paths

| Client (`--client`) | MCP Support & Format | User Config (`--scope user`) | Project Config (`--scope project`) | Skills Support (`weavex skills`) |
|---|---|---|---|---|
| `codex` | `stdio` (TOML `[mcp_servers.weavex]`) | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` | `.codex/config.toml` (team-committable) | `~/.agents/skills/weavex/SKILL.md` / `.agents/skills/weavex/SKILL.md` |
| `claude-code` | `stdio` (JSON `mcpServers`) | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`) | `.mcp.json` (team-committable) | `~/.claude/skills/weavex/SKILL.md` / `.claude/skills/weavex/SKILL.md` |
| `opencode` | `stdio` via `"type": "local"` (JSON/JSONC `mcp`) | `$XDG_CONFIG_HOME/opencode/opencode.json` (or `~/.config/opencode/opencode.json`; `%USERPROFILE%\.config\opencode\opencode.json` on Windows) | `opencode.json` or `opencode.jsonc` (team-committable) | `~/.config/opencode/skills/weavex/SKILL.md` / `.opencode/skills/weavex/SKILL.md` |
| `cursor` | `stdio` (JSON/JSONC `mcpServers`) | `~/.cursor/mcp.json` (`%USERPROFILE%\.cursor\mcp.json` on Windows) | `.cursor/mcp.json` (team-committable) | `~/.cursor/skills/weavex/SKILL.md` / `.cursor/skills/weavex/SKILL.md` |
| `antigravity` | `stdio` (JSON `mcpServers`) | `~/.gemini/config/mcp_config.json` | Unsupported (`project` MCP not standalone; use `.agents/skills/`) | `~/.gemini/config/skills/weavex/SKILL.md` / `.agents/skills/weavex/SKILL.md` |
| `copilot` | `stdio` (`"type": "stdio"`, JSON) | `~/.copilot/mcp-config.json` (`$COPILOT_HOME`, Copilot CLI `mcpServers`) | `.vscode/mcp.json` (VS Code Copilot Workspace `servers`, team-committable) | `~/.copilot/skills/weavex/SKILL.md` / `.github/skills/weavex/SKILL.md` |

### Integration & Skill Commands

```sh
weavex integrations                                       # Detect installed & configured clients cleanly
weavex integrations setup --client cursor --dry-run       # Preview exact paths & JSON/TOML changes without writing
weavex integrations setup --client cursor --scope project # Interactive confirmation; adds Weavex to .cursor/mcp.json
weavex integrations setup --client codex --scope user --yes # Non-interactive setup with explicit --yes
weavex integrations remove --client cursor --scope all    # Remove only Weavex entries cleanly (with backup)

weavex skills                                             # List user & project skill paths
weavex skills print                                       # Print Weavex SKILL.md without writing
weavex skills print --generic                             # Print portable AGENTS.md / CLAUDE.md snippet
weavex skills install --client codex --scope project      # Install .agents/skills/weavex/SKILL.md
weavex skills remove --client codex --scope all           # Remove only Weavex-managed SKILL.md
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
      "args": ["mcp", "."]
    }
  }
}
```

## Optional On-Demand AI Chat

Core graph indexing, contract checking, Explorer browsing, Live Change Radar, Git guards, and MCP run with **zero automatic LLM inference**. Both `weavex ask` / `weavex chat` and the Explorer **Weavex AI** / **Explain** controls operate offline via deterministic local graph search (`local-search`) by default.

If you explicitly want LLM phrasing on top of Weavex's graph tool results when you ask a question, configure an OpenAI-compatible chat completions endpoint:
- `WEAVEX_AI_URL`: chat completions HTTP(S) URL (e.g., `http://127.0.0.1:11434/v1/chat/completions` or a remote provider URL)
- `WEAVEX_AI_MODEL`: model identifier
- `WEAVEX_AI_KEY`: optional bearer token
- `WEAVEX_AI_TIMEOUT_MS`: per-chat request timeout in milliseconds (default `12000`, clamped `100`–`60000`)
- `WEAVEX_AI_REASONING_EFFORT`: optional reasoning-effort parameter forwarded to compatible endpoints

Providers initialize lazily only when you explicitly invoke `weavex ask`, `weavex chat`, or submit a question / **Explain** action in the Explorer. If a provider fails or times out, Weavex reports the fallback notice and still returns deterministic graph-grounded answers and citations.

## Privacy & Intake Boundaries

- Core graph generation, structural analysis, contract checking, blast radius, and Explorer visualization run locally on your machine.
- Optional remote AI chat, when explicitly triggered by you, can transmit selected sanitized graph facts, tool results, change evidence, your prompt, and recent conversation turns to the configured `WEAVEX_AI_URL` endpoint. Raw `.env` secrets, key files, and secret literals are never ingested into the graph or forwarded.
- External MCP clients control how they handle the structured JSON tool results returned by `weavex mcp`.
- `.env` and `.env*` variants (including `.envrc*`), private keys, certificates, keystores, service-account JSONs, `.npmrc`/`.pypirc`/`.netrc`, and credential data files are excluded from intake; only `.env.example`/`.env.sample`/`.env.template` are scanned for uppercase variable names.
- Centralized sanitization strips URL userinfo, fragments, query parameter values (retaining parameter names only), Bearer/Basic auth headers, and connection-string passwords across snapshots, APIs, MCP responses, and optional chat payloads.
- Add `.weavexignore` in a repository root for project-specific ignore patterns.
- Snapshots are stored unencrypted in `.weavex/project.weavex` (SQLite with WAL mode and atomic transactions, ignored by `.weavex/.gitignore`).

## Verification & Benchmarks

```sh
npm test                 # Full test suite
npm run test:accuracy    # Framework, HTTP tracing, DB, and P0 privacy/zero-inference regression tests
npm run test:incremental # Incremental parity, symbol-level diffing, and SSE delta tests
npm run test:integration # CLI and embedded server tests
npm run benchmark        # Synthetic expected/forbidden edge checks + optional --repo /path/to/repo
npm run benchmark:render # Playwright WebGL overview & full-detail benchmarks
npm run verify:package   # Clean isolated npm pack + tarball install verification
npm run verify:flagship  # End-to-end Playwright + CLI flagship demo acceptance check
```

## Known Limitations & Troubleshooting

- Dynamic runtime dispatch, computed URLs without static base/route bindings, unresolvable `app.state` lookups inside inline lambdas, and metaprogramming remain reported in `unresolved` rather than guessed.
- Lockfiles are excluded to prevent transitive dependency graph explosion.
- Headless software-rendered WebGL (SwiftShader) frame times on 25k–50k+ node full-detail views are slower than hardware-accelerated GPU sessions.
- API response-field contract tracing focuses on Express, Next.js `NextResponse`/`Response`, FastAPI handlers, `fetch()`, Axios, and 1-hop API wrappers with static/literal object properties or Pydantic return models up to depth 2; extracting `NextResponse.json(...)` into separate helper functions or dynamic spreads/runtime payloads is not inlined and is reported conservatively.
- Git pre-commit hooks require an initialized or readable Git index (`HEAD` unborn commits are supported) and never execute repository test suites automatically.
- If `weavex serve` reports `Weavex is not initialized`, run `weavex init` inside that Git repository first.
- If Python semantic resolution falls back to AST-only mode, verify `python3` or `python` is available on `PATH`.
- If a setup run fails with `Malformed JSON/TOML`, repair the syntax error in that client config file first; Weavex refuses to overwrite malformed user configs.
- If `weavex` is not on your `PATH`, Weavex records the local Node executable + launcher path cleanly; link or install `weavex` globally for portable team-shared `.mcp.json` / `.codex/config.toml` configs. Restart or reload your coding client after modifying MCP settings.
