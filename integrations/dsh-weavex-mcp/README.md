# Weavex MCP connection for DeepSeek Harness

A config-only DSH bundle that connects the local **Weavex** MCP server over stdio and
exposes its tools to the agent as `mcp__weavex__*` (code graph, dependency/impact analysis,
breaking-change detection, affected tests, Git Guard status, and the opt-in Geniffy
engineering-memory tools).

The connection is **key-free by design**: the deterministic graph tools work fully offline.
The DSH MCP client scrubs ambient environment variables matching `KEY|PASSWORD|SECRET|TOKEN`,
so `GENIFFY_API_KEY` is intentionally dropped — memory tools degrade gracefully (read tools
still return local-graph evidence; write tools return `ok:false` without touching the graph).
To exercise live memory, use the Weavex CLI with the key in the environment instead.

## Install

From the DeepSeek Harness agent (or the Plugins UI), install this directory as a bundle:

```
plugin_manager install_bundle target=<abs-path>/integrations/dsh-weavex-mcp
```

It inserts one row (`weavex-mcp`, module `@deepseek-ai/dsh-mcp-client`) that launches:

```
node <repo>/bin/weavex.js mcp <repo>
```

## Point it at a repository

`cordis.patch.yml` binds **one** repository root via the last `args` entry and `cwd`.
Edit both to the repository you want to query, then reload the row:

```
plugin_manager set_plugin target=include:weavex-mcp enabled=true
```

The bundle is installed as a *link* to this directory, so edits here take effect on reload.
After pointing at a fresh repo, call `mcp__weavex__initialize_weavex` then
`mcp__weavex__analyze_repository` to build the graph.

## Remove

```
plugin_manager remove_bundle target=@local/weavex-mcp
```

## Notes

- `weavex mcp [dir]` serves newline-delimited JSON-RPC 2.0 over stdio (protocol `2024-11-05`).
- Graph/impact/breaking tools are deterministic and local (`.weavex/` SQLite + Git).
- This directory is an integration example; it is not part of the published npm package
  (the package `files` allowlist excludes it).