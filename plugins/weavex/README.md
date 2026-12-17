# Weavex plugin for Claude Code (plus Codex & Cursor configs)

Weavex is a deterministic local code graph + Git Guard safety gate. This plugin wires the
Weavex MCP server into Claude Code and adds a complete change-safety workflow:

- **5 slash commands** — risk scoring, diff review, affected tests, request tracing, symbol dossiers.
- **1 read-only subagent** (`weavex-verifier`) — the gate to delegate to *before claiming a task done and before committing*.
- **1 skill** (`weavex`) — teaches the agent when to pull blast radius, plan risky edits, and verify.
- **2 hooks** — a post-edit reminder and a pre-commit Git Guard that blocks breaking changes.
- **MCP server config** — launches `weavex mcp serve` (27 tools) automatically when the plugin is enabled.

All tool names and argument schemas in this plugin come from Weavex's real `MCP_TOOLS`
(`src/mcp.mjs`) and CLI (`src/cli.mjs`). Nothing is invented.

## Requirements

1. **Node.js >= 22.13.0** (Weavex runtime requirement).
2. **`weavex` on PATH** — install the CLI:
   ```sh
   npm install -g @monojitgoswami69/weavex
   # or from a checkout:
   npm install && npm link
   ```
3. **Initialize the repository** you work in:
   ```sh
   weavex init          # creates .weavex/project.weavex and analyzes the worktree
   weavex watch         # optional: keep the graph fresh while you edit
   ```
4. Claude Code with plugin support. The hooks' `if` filter needs **v2.1.85+**; on older
   versions the guard script's own fallback filter keeps it working (see Hooks below).

The plugin itself bundles no binaries and stores no secrets. Geniffy memory tools are
opt-in (`GENIFFY_API_KEY`); every local graph/verification tool works without them.

## Install

### Local development (one session)

```sh
claude --plugin-dir /path/to/Weavex/plugins/weavex
```

Validate the plugin before loading:

```sh
cd plugins/weavex
claude plugin validate .
```

### Via a marketplace (persistent)

Marketplace installation needs a `.claude-plugin/marketplace.json` at the **repository
root** (outside this plugin directory). Suggested entry for the repo maintainer:

```json
{
  "name": "weavex",
  "owner": { "name": "Monojit Goswami", "url": "https://github.com/monojitgoswami69" },
  "description": "Weavex code-graph plugins",
  "plugins": [
    {
      "name": "weavex",
      "source": "./plugins/weavex",
      "description": "Weavex code-graph workflow: risk, trace, tests, verify, and Git Guard hooks."
    }
  ]
}
```

Then, in Claude Code:

```text
/plugin marketplace add monojitgoswami69/Weavex
/plugin install weavex@weavex
```

(Local checkout: `/plugin marketplace add ./path/to/Weavex`.) On Claude Code v2.1.337+,
`/plugin install monojitgoswami69/Weavex` can install directly from the git address when
the repository holds a single plugin. After installing, run `/reload-plugins` or start a
new session, then check `/mcp` — the server appears as `plugin:weavex:weavex`.

## What each component does

Plugin components are namespaced under `weavex`. Commands are invoked as
`/weavex:<command>` (typing the short name, e.g. `/weavex-risk`, finds them in the `/` menu).

| Component | Name | Behavior |
| --- | --- | --- |
| Command | `/weavex:weavex-risk <symbol>` | Calls `assess_change`; presents the 0-100 `riskScore`, verdict (low/moderate/high/critical), drivers, proof paths with `file:line`, and recommendations. Resolves ambiguous symbols via `search_symbols`. |
| Command | `/weavex:weavex-review [--staged]` | Calls `verify_change` on the diff (HEAD -> WORKTREE, or HEAD -> INDEX with `--staged`). Presents pass/warn/fail, `safeToCommit`, breaking findings, affected tests. Offers `runTests: true` on `warn`. Never commits or edits. |
| Command | `/weavex:weavex-tests [--staged]` | Calls `get_affected_tests`; lists affected test files + suggested commands. Execution only with the user's go-ahead (or via `verify_change` `runTests: true`). |
| Command | `/weavex:weavex-trace <route>` | Calls `trace_request`; presents frontend callers -> endpoint -> handlers -> services/tables with citations and confidence. |
| Command | `/weavex:weavex-why <symbol>` | Dossier composed from `get_node` + `get_dependencies` + `get_dependents` + `get_owners` + `assess_change`: identity, callers/callees, ownership/churn, risk-to-change. |
| Subagent | `weavex:weavex-verifier` | Read-only verification gate. Runs `verify_change` (`runTests: true` when safe), reads the verdict, returns pass/warn/fail + proof + recommendations. Tool allowlist excludes Edit/Write/NotebookEdit; Bash is policy-restricted to read-only `weavex`/git inspection. Delegate before "done" claims and commits. |
| Skill | `weavex` (`/weavex:weavex`) | Auto-loads for change/refactor/review work: bootstrap status, blast radius before refactors, `plan_change` for risky edits, `trace_request` for onboarding, `verify_change` before committing, evidence honesty. |
| MCP server | `plugin:weavex:weavex` | `.mcp.json` launches `weavex mcp serve` (stdio). The server analyzes the directory Claude Code was started in. To pin it explicitly, add `"${CLAUDE_PROJECT_DIR}"` as a third arg. |

### MCP tool names

Tools from a plugin-bundled server are named `mcp__plugin_<plugin>_<server>__<tool>`, so
here: **`mcp__plugin_weavex_weavex__verify_change`**, etc. If you instead configured Weavex
standalone (`weavex mcp install`), the names are `mcp__weavex__<tool>`. The commands,
skill, and agent accept both forms.

## Hooks (safe, non-destructive)

Defined in `hooks/hooks.json`; the guard script is `hooks/git-commit-guard.sh` (POSIX sh,
no `jq`/bash dependencies).

### 1. Post-edit reminder — `PostToolUse` on `Edit|Write|MultiEdit`

After any successful file edit, prints a static JSON `additionalContext` reminder telling
the agent to run `/weavex:weavex-review` (`verify_change`) before claiming done or
committing. Exit 0, ~instant, **no tests and no analysis run on edit** — deliberately fast.

### 2. Pre-commit Git Guard — `PreToolUse` on `Bash` + `if: Bash(git commit:*)`

Before a `git commit` Bash call, runs `WEAVEX_GUARD_RUNNING=1 weavex check --strict`:

- Gate clean (exit 0) → commit proceeds.
- Gate non-zero (breaking changes, or a gate error) → the script re-emits the report to
  stderr and **exits 2, which blocks the tool call**; Claude sees the findings and must
  fix them (or version the contract) before retrying.
- `weavex` not on PATH → warning to stderr, exit 0 (**fail-open**, so the plugin never
  wedges machines without Weavex). Install Weavex + `weavex init` to activate the gate.
- Hook crash/timeout (180 s) → non-blocking error by default; the commit proceeds with a
  warning. The deterministic exit-2 block is unaffected.

Timing note: the hook fires **before** the Bash command runs, so for
`git add -A && git commit ...` the index is not populated yet. The gate therefore checks
HEAD -> WORKTREE (files on disk) — a superset of the commit. Unrelated unstaged edits can
also block; that is the conservative choice. For an exact staged-only, git-level hard gate
(independent of Claude Code), install the native guard:

```sh
weavex guard install --strict    # adds .git/hooks/pre-commit: weavex check --staged --strict
```

Portability note: the `if` field requires Claude Code v2.1.85+; earlier versions ignore it
and run the hook on every Bash call. The script's own substring filter (`*"git commit"*`)
then limits the gate to commit-looking inputs. Both filters are best-effort for exotic
command shapes (e.g. `git -c k=v commit`); the native git guard above is the hard gate.

## Codex integration (`codex/`)

- `codex/config.toml` — merge the `[mcp_servers.weavex]` table into `~/.codex/config.toml`
  (user scope) or `<repo>/.codex/config.toml` (project scope, trusted projects only).
  Equivalent CLI: `codex mcp add weavex -- weavex mcp serve`.
- `codex/AGENTS.md` — copy/append the snippet into your repository's `AGENTS.md` so Codex
  follows the same blast-radius -> plan -> verify workflow.

## Cursor integration (`cursor/`)

- `cursor/mcp.json` — copy to `<repo>/.cursor/mcp.json` (project) or `~/.cursor/mcp.json`
  (global). Cursor reads the same `mcpServers` shape.
- `cursor/rules/weavex.mdc` — copy to `<repo>/.cursor/rules/weavex.mdc`. It is an
  always-on rule (`alwaysApply: true`) telling the agent to check blast radius before
  refactors and verify before committing.

## Safety notes

- The verifier subagent is **read-only by construction**: no Edit/Write/NotebookEdit in
  its tool allowlist, plus explicit prompt prohibitions on file mutation and state-changing
  git commands. Bash remains available for the `weavex` CLI fallback and is policy-limited
  to read-only commands (a subagent's `tools` field cannot express per-command Bash scopes).
- Hooks never edit files, never run tests on edit, and never rewrite git state. The only
  blocking behavior is the deterministic breaking-change gate on `git commit`.
- `verify_change` with `runTests: true` executes the repository's own affected test
  commands server-side (bounded: 10 commands, 120 s each by default). Only enable it when
  running that project's tests is safe.
- No secrets anywhere in this plugin. Geniffy memory is opt-in and never required.
- Weavex MCP tools never write source code; edits always go through your normal coding
  tools, then get verified.

## Validation

Every `.json` file parses (`node -e "JSON.parse(...)"`), all markdown frontmatter is
`---`-delimited YAML, and the hook script passes `sh -n`. To validate against Claude Code
itself: `claude plugin validate .` from this directory.

## Caveats

- `weavex` must be on PATH and the repo initialized; otherwise MCP tools report the missing
  state and the commit gate fails open with a warning.
- Static analysis has limits: dynamic dispatch and untyped payloads can hide edges. A
  `pass` verdict is grounded evidence, not a formal proof; `possible`/`INFERRED` paths are
  uncertain.
- The plugin's MCP server analyzes the session's start directory. In monorepos, start
  Claude Code at the repo root (or pin `${CLAUDE_PROJECT_DIR}` in `.mcp.json` args).
- Commands are namespaced (`/weavex:weavex-risk`); the bare `/weavex-risk` form resolves
  through the `/` menu, not as a guaranteed exact alias.

## Format references (official docs)

- Plugin manifest: https://code.claude.com/docs/en/plugins/manifest-reference
- Plugin components & layout: https://code.claude.com/docs/en/plugins/components
- Hooks reference (events, matchers, `if`, exit codes): https://code.claude.com/docs/en/hooks
- Hooks guide: https://code.claude.com/docs/en/hooks-guide
- Skills / command frontmatter: https://code.claude.com/docs/en/skills
- Subagents: https://code.claude.com/docs/en/sub-agents
- MCP (plugin servers & tool naming): https://code.claude.com/docs/en/mcp
- Install & marketplaces: https://code.claude.com/docs/en/plugins/install ,
  https://code.claude.com/docs/en/plugins/marketplace-reference
- Codex MCP config: https://learn.chatgpt.com/docs/extend/mcp
- Cursor rules: https://docs.cursor.com/context/rules (frontmatter: description/globs/alwaysApply)

License: MIT (same as Weavex).
