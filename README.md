# Weavex

Weavex indexes JavaScript, TypeScript and Python in a local Git working tree. Trace callers, watch edits and pulls, or query a saved commit without checking it out.

## Install

Use Node.js 22.13 or newer and Git. Install directly from GitHub with npm.

```sh
npm install --global git+https://github.com/monojitgoswami69/Weavex.git
weavex --help
```

npm installs the command and its parser dependencies. Python semantic analysis also needs Python 3 on PATH (`python3` or `python`). Tree-sitter can still extract Python structure without it.

For development from a checkout, run these commands instead.

```sh
git clone https://github.com/monojitgoswami69/Weavex.git
cd Weavex
npm ci
npm link
```

Then initialize the Git repository you want to analyze:

```sh
cd /path/to/repository
weavex init
```

`init` creates `.weavex/project.weavex` and immediately indexes the current working tree. Run Weavex commands from the target repository. It must be a Git repository.

## Commands

```text
weavex init [directory] [--enrich]
weavex status [directory]
weavex sync [directory] [--enrich]
weavex watch [directory] [--enrich]
weavex history [limit] [directory]
weavex impact <symbol> [--revision SHA]
```

Directory arguments default to the current directory. `history` defaults to the newest 20 commits; pass a non-negative limit to change that. `impact` has one option, `--revision SHA`, and defaults to `WORKTREE`. A symbol can be an exact node ID or an unambiguous function name. `help` and `--help` print usage.

For example, after initializing a repository:

```sh
cd /path/to/repository
weavex init
weavex sync
weavex history 5
weavex impact renderPage
weavex impact renderPage --revision "$(git rev-parse HEAD)"
weavex watch
```

`sync` refreshes the current working tree snapshot. `watch` keeps it refreshed as files and Git state change; stop it with Ctrl-C. `history` analyzes and stores snapshots for recent commits, printing their full Git revision IDs. Those commit snapshots are separate from `WORKTREE`; `impact --revision SHA` queries a stored commit snapshot, while the default queries the latest synced working tree. `status` reports whether Weavex is initialized, the number of stored revisions, and the current working tree graph size.

## How analysis works

Tree-sitter extracts declarations, containment and imports. The watcher reports this preliminary pass before the semantic pass finishes. It reuses unchanged file facts and keeps a bounded in-memory cache of editable syntax trees. Weavex still scans working files and resolves the project graph on refresh.

The TypeScript checker resolves JavaScript and TypeScript calls against the supplied project sources. Python uses isolated AST and symbol table analysis, with Pyright definition queries for typed method calls. Pyright uses a temporary copy of Python sources which Weavex removes after analysis. The CLI recognizes selected Express and Next.js routes and FastAPI and Flask decorators. Dynamic dispatch, external packages and framework conventions can leave unresolved references.

Edges record whether a relationship was extracted from syntax, resolved to a declaration or inferred by a rule. Missing targets are excluded from traversal. Use `weavex status` to see unresolved counts and diagnostics.

## Optional summaries

Set `WEAVEX_AI_URL` to the full URL of an OpenAI-compatible chat completions endpoint and `WEAVEX_AI_MODEL` to its model name. Use `WEAVEX_AI_KEY` if that server requires a bearer token. Run `weavex sync --enrich` or `weavex watch --enrich` to generate summaries from graph metadata. The configured server receives symbol names, paths, hashes, locations and dependency context. Use a local endpoint for fully local processing.

Each pass allows up to 24 requests and 30 seconds. Rerun sync with enrichment to continue. Weavex processes callees before callers and reuses matching summaries. Historical indexing runs without AI.

## Data and privacy

Weavex stores snapshots in `.weavex/project.weavex`, a SQLite database created locally and ignored by Git. The database is **not encrypted**. Treat it as readable by anyone with access to the machine or project directory. It contains graph data, file paths, and content hashes; it does not store complete source files. Keep the database private if repository structure or symbol names are sensitive.
