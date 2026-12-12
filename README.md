# Weavex

Weavex builds a small, local graph of JavaScript and TypeScript code and saves snapshots alongside a Git repository. This is an early milestone: the graph is useful for browsing direct calls and asking which functions call a symbol, but it is not a complete program analysis.

## Install

Requires Node.js 22.13 or newer and Git. Clone Weavex, install its dependencies, and link the CLI:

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
weavex init [directory]
weavex status [directory]
weavex sync [directory]
weavex watch [directory]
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

## What the graph covers

The analyzer parses `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, and `.cts` files with the TypeScript compiler API. It records files, named functions and classes, relative imports that resolve inside the repository, and statically recognizable local and imported function calls. Named, default, namespace, and aliased imports are handled for direct call links. Relative imports are resolved using source extensions and `index` files.

This is syntax-based analysis, not type checking. It does not resolve external packages, arbitrary dynamic imports, computed call targets, or every re-export and alias pattern. A call is linked only when the target can be identified without ambiguity. Files under common dependency, build, generated, and output directories are skipped; Git-ignored files are excluded. Tracked files and non-ignored untracked files are considered.

## Data and privacy

Weavex stores snapshots in `.weavex/project.weavex`, a SQLite database created locally and ignored by Git. The database is **not encrypted**. Treat it as readable by anyone with access to the machine or project directory. It contains graph data, file paths, and content hashes; it does not store complete source files. Keep the database private if repository structure or symbol names are sensitive.
