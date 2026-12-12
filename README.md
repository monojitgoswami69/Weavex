# Weavex

Weavex is a CLI-first, local-first architecture intelligence engine and interactive WebGL graph explorer. It indexes JavaScript, TypeScript, JSX, TSX, Python, Prisma, SQL, Docker, Compose, Kubernetes, GitHub Actions, Terraform, manifests, and project documentation inside a local Git repository.

## Requirements & Platforms

- **Node.js**: `>= 22.13.0` (uses built-in `node:sqlite`)
- **Git**: required on `PATH`
- **Python 3** (`python3` or `python`, optional): enables AST, `symtable`, and Pyright semantic resolution for Python codebases; Tree-sitter structural parsing still works without Python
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
weavex impact <symbol> [--revision SHA] [--depth N] [--edges a,b] [--tests] [--json]
weavex serve [directory] [--port N] [--no-open]
```

Typical workflow:

```sh
cd /path/to/repository
weavex init
weavex serve
```

`weavex serve` starts an embedded loopback-only HTTP + SSE server (`127.0.0.1`), opens the prebuilt Sigma.js WebGL Explorer (unless `--no-open` is passed), and streams versioned live graph deltas as files change. No separate frontend server, database setup, cloud account, or API key is required.

## Detector Coverage

- **Structure & packages**: repository, workspaces (`package.json`, `pnpm-workspace.yaml`), services, subsystems, directories, internal/external packages (`pyproject.toml`, `requirements*.txt`, `tsconfig*.json`), entry points.
- **Language semantics**: functions, classes, methods, interfaces, type aliases, enums, exported constants, decorators, validation schemas (Zod/Yup/Joi/Pydantic), inheritance, implementations, overrides, instantiations, type references, callbacks.
- **Frontend**: React & Next.js (App & Pages Router pages, layouts, `'use client'`/`'use server'` boundaries, server actions), components, custom hooks, React Context providers/consumers, Zustand/Redux stores, API clients, JSX renders, navigation.
- **Backend & networking**: Express (apps, routers, mounted prefixes, inline/factory/array middleware, static proxies), Node `http`, NestJS (`@Controller`, `@UseGuards`, `@UseInterceptors`, `@UsePipes`, `@Module`, constructor DI), Next.js (`middleware.ts`, `proxy.ts`, `next.config.*` `basePath`/rewrites/redirects), FastAPI (`APIRouter`, cross-file `include_router`, `Depends()`), Flask (`Blueprint`, `register_blueprint`, `add_url_rule`, hooks), Django & DRF (`urlpatterns`, nested `include()`, CBV `.as_view()`, `DefaultRouter`/`SimpleRouter` ViewSets), WebSockets, GraphQL decorators.
- **HTTP request tracing**: origin-aware resolution for `fetch()`, Axios (`axios.create({ baseURL })`), multi-hop HTTP wrapper functions, template literals, and dynamic route parameters. Arbitrary external URLs never link to local routes and emit sanitized `external_api` nodes instead.
- **Database & persistence**: Prisma, Drizzle ORM (tables, columns, `.references()`), TypeORM, Sequelize, Mongoose, Django ORM, SQLAlchemy, Supabase, raw SQL & migrations, Redis/cache, S3/GCS/Supabase storage buckets.
- **Async & events**: Node `EventEmitter`, Bull/BullMQ queues/jobs/workers, Celery tasks, cron/scheduled tasks, Redis pub/sub, Kafka/AMQP topics.
- **Infra & testing**: environment variable **names only**, Dockerfiles, Compose, Kubernetes, GitHub Actions, Terraform resource declarations, build scripts, Jest/Vitest/`node:test`/Mocha/Pytest/unittest suites/cases/mocks/fixtures, Markdown docs & ADRs.

## Relationship-Aware Impact Analysis

`weavex impact` separates storage direction from change-propagation direction:

- Dependency/consumer edges (`calls`, `imports`, `handles`, `reads_from`, `writes_to`, `fetches`, `submits_to`, `requests`, `tests`, etc.) propagate in reverse (`target` change impacts `source`).
- Action edges (`intercepts`, `protects`, `migrates`, `publishes`, `enqueues`, etc.) propagate forward (`source` change impacts `target`).
- Structural containment (`contains`, `belongs_to`) is never traversed generally (with one schema-specific upward step from `column` to owning `table`/`model`).

```sh
weavex impact certificates --depth 4
weavex impact sendEmailV2 --tests --json
weavex impact authGuard --edges protects,handles,requests
```

## Privacy & Intake Policy

- `.env` and `.env*` variants (including `.envrc*`) are excluded from intake; only `.env.example`/`.env.sample`/`.env.template` are scanned for uppercase variable names.
- Private keys, certificates, keystores, service-account JSONs, `.npmrc`/`.pypirc`/`.netrc`, and credential/secret data files are excluded. Ordinary application source files remain analyzable without persisting secret literals.
- Centralized sanitization strips URL userinfo, fragments, query parameter values (retaining parameter names only), Bearer/Basic auth strings, and connection-string passwords from persisted graphs, API responses, diagnostics, and AI payloads.
- Add `.weavexignore` in a repository root for project-specific ignore patterns (prefix/glob lines).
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
npm run verify:package   # Clean isolated npm pack + tarball install verification
```

## Known Limitations & Troubleshooting

- Dynamic runtime dispatch, computed URLs, and metaprogramming remain reported as `unresolved` rather than guessed.
- Lockfiles are excluded to prevent transitive dependency graph explosion.
- If `weavex serve` reports `Weavex is not initialized`, run `weavex init` inside that Git repository first.
- If Python semantic resolution falls back to AST-only mode, verify `python3` or `python` is available on `PATH`.
