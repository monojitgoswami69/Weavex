# Weavex

Weavex is a CLI-first, local-first architecture intelligence engine and interactive WebGL graph explorer. It indexes JavaScript, TypeScript, JSX, TSX, Python, Prisma, Drizzle, SQL, MongoDB, Qdrant, Redis, Docker, Compose, Kubernetes, GitHub Actions, Terraform, manifests, and project documentation inside a local Git repository.

## Requirements & Platforms

- **Node.js**: `>= 22.13.0` (uses built-in `node:sqlite`)
- **Git**: required on `PATH`
- **Python 3** (`python3` or `python`, optional): enables AST, `symtable`, and Pyright semantic resolution scoped to each application's Python import roots
- **Platforms**: macOS, Linux, and Windows (browser auto-open supports `open`, `xdg-open`, and `cmd /c start`)

## Installation

Install globally from GitHub:

```sh
npm install --global git+https://github.com/monojitgoswami69/Weavex.git
weavex --help
```

Or develop from a local checkout:

```sh
git clone https://github.com/monojitgoswami69/Weavex.git
cd Weavex
npm ci
npm run build:explorer
npm link
```

## Commands

```text
weavex init [directory] [--enrich]
weavex status [directory]
weavex sync [directory] [--enrich]
weavex watch [directory] [--enrich]
weavex history [limit] [directory]
weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--scope production|all] [--tests] [--json]
weavex serve [directory] [--port N] [--no-open]
```

Typical workflow:

```sh
cd /path/to/repository
weavex init
weavex serve
```

`weavex serve` starts an embedded loopback-only HTTP + SSE server (`127.0.0.1`), opens the prebuilt Service-Aware WebGL2 Explorer (unless `--no-open` is passed), and streams versioned live `graph-delta` events as files change. No separate frontend server, database setup, cloud account, or API key is required.

## Detector & Graph Coverage

- **Applications & Workspaces**: recursive application/service/worker/CLI/library discovery from manifests (`package.json`, `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements*.txt`, pnpm/Lerna/Turbo/Nx, Dockerfiles, Compose, Procfiles, cloud deployment manifests), compiler configs, and entry points. Every source file has one `belongs_to` owner (`owner -> file`) and an execution context (`category` + `runtime`).
- **Structure & Packages**: repository, workspaces, applications, subsystems, directories, internal/external packages, entry points, and cross-application `depends_on` / `imports_from` / `exposes` / `configured_by` / `runs` / `executes` edges.
- **Language Semantics**: functions, classes, methods, interfaces, type aliases, enums, exported constants, decorators, validation schemas (Zod/Yup/Joi/Pydantic), TypeScript `tsconfig.json` path aliases, scoped Python import roots (`pythonRoots`) with ambiguity reporting, Pyright execution environments, and Tree-sitter AST recovery fallback via `ts.createSourceFile` (surfaces false grammar warnings as informational `recovered` diagnostics).
- **Frontend**: React & Next.js (root and nested App/Pages Router pages, layouts, re-exported route handlers, `'use client'`/`'use server'` boundaries, server actions), components, custom hooks, React Context providers/consumers, Zustand/Redux stores, API clients, JSX renders, navigation.
- **Backend & Networking**: Express (apps, routers, mounted prefixes, inline/factory/array middleware, static proxies), Node `http`, NestJS (`@Controller`, `@UseGuards`, `@UseInterceptors`, `@UsePipes`, `@Module`, constructor DI), Next.js (`middleware.ts`, `proxy.ts`, `next.config.*` `basePath`/rewrites/redirects, App Router re-exports), FastAPI (`APIRouter`, nested cross-file `include_router` prefixes, `Depends()`/`Security()`/`Annotated`, router dependencies, middleware, lifespan, WebSockets, `dependency_overrides`), Flask (`Blueprint`, `register_blueprint`, `add_url_rule`, hooks), Django & DRF (`urlpatterns`, nested `include()`, CBV `.as_view()`, ViewSet routers), WebSockets, GraphQL decorators.
- **HTTP Request Tracing**: origin- and port-aware resolution for `fetch()`, Axios, HTTP wrapper functions, `requests`/`httpx`, template literals, and cross-service `calls_service` aggregation. Arbitrary external URLs never link to local routes and emit sanitized `external_api` nodes instead.
- **Database, Cache & Storage**: Prisma, Drizzle ORM (tables, columns, `.references()`, column writes), TypeORM, Sequelize, Mongoose, MongoDB (`motor`/`pymongo`/`mongodb` collections & indexes), Qdrant vector collections, Django ORM, SQLAlchemy, Supabase, raw SQL & migrations, Redis (client calls + static Lua script command extraction without executing Lua), S3, and GCS storage buckets.
- **External SDKs & AI Pipelines**: active usage tracking for LLM, embedding, storage, email, payments, and auth SDKs (`invokes_llm`, `generates_embedding`, `calls_service`, `ai_model` nodes), ignoring unused installed packages.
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

## Privacy & Intake Policy

- `.env` and `.env*` variants (including `.envrc*`) are excluded from intake; only `.env.example`/`.env.sample`/`.env.template` are scanned for uppercase variable names.
- Private keys, certificates, keystores, service-account JSONs, `.npmrc`/`.pypirc`/`.netrc`, and credential/secret data files are excluded. Ordinary application source files remain analyzable without persisting secret literals.
- Process/deployment manifests (`Procfile`, `vercel.json`, `turbo.json`, `nx.json`, `lerna.json`, `rush.json`, Dockerfiles, Compose) are indexed statically without executing commands or persisting embedded credentials.
- Centralized sanitization strips URL userinfo, fragments, query parameter values (retaining parameter names only), Bearer/Basic auth strings, and connection-string passwords from persisted graphs, API responses, diagnostics, and AI payloads.
- Add `.weavexignore` in a repository root for project-specific ignore patterns.
- Snapshots are stored unencrypted in `.weavex/project.weavex` (SQLite with WAL mode and atomic transactions, ignored by Git).

## Optional AI Enrichment & Graph Assistant

Set `WEAVEX_AI_URL` to an OpenAI-compatible `/chat/completions` URL and `WEAVEX_AI_MODEL` to a model name (plus optional `WEAVEX_AI_KEY`). Run `weavex sync --enrich` or use the Explorer assistant drawer.

- Valid summaries and digests are preserved across `weavex serve`, `weavex sync`, `weavex watch`, and failed AI requests.
- Only allowlisted graph metadata (never raw source files or credentials) is sent to AI endpoints.
- Historical commit indexing (`weavex history`) never invokes AI automatically.

## Verification & Benchmarks

```sh
npm test                 # Full test suite
npm run test:accuracy    # Framework, HTTP tracing, DB, and P0 privacy/enrichment regression tests
npm run test:incremental # Incremental parity, symbol-level diffing, and SSE delta tests
npm run test:integration # CLI and embedded server tests
npm run benchmark        # Synthetic expected/forbidden edge checks + optional --repo /path/to/repo
npm run benchmark:render # Playwright WebGL overview & full-detail benchmarks
npm run verify:package   # Clean isolated npm pack + tarball install verification
```

## Known Limitations & Troubleshooting

- Dynamic runtime dispatch, computed URLs without static base/route bindings, unresolvable `app.state` lookups inside inline lambdas, and metaprogramming remain reported in `unresolved` rather than guessed.
- Lockfiles are excluded to prevent transitive dependency graph explosion.
- Headless software-rendered WebGL (SwiftShader) frame times on 25k–50k+ node full-detail views are slower than hardware-accelerated GPU sessions.
- If `weavex serve` reports `Weavex is not initialized`, run `weavex init` inside that Git repository first.
- If Python semantic resolution falls back to AST-only mode, verify `python3` or `python` is available on `PATH`.
