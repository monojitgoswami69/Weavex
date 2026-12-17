---
description: Trace a request end-to-end with Weavex — frontend callers -> endpoint -> handlers -> downstream services and tables.
argument-hint: <route-or-symbol>
allowed-tools: mcp__plugin_weavex_weavex__trace_request, mcp__plugin_weavex_weavex__search_symbols, mcp__plugin_weavex_weavex__get_node, mcp__plugin_weavex_weavex__get_weavex_status, mcp__plugin_weavex_weavex__analyze_repository, mcp__weavex__trace_request, mcp__weavex__search_symbols, mcp__weavex__get_node, mcp__weavex__get_weavex_status, mcp__weavex__analyze_repository, Bash(weavex trace:*), Read, Grep, Glob
---

# Weavex request trace

Target route or symbol: `$ARGUMENTS`

## Instructions

1. If `$ARGUMENTS` is empty, ask which route (e.g. `/api/users/:id`) or handler symbol to trace.
2. Call the Weavex MCP tool **`trace_request`** with:
   ```json
   { "routeOrSymbol": "<route-or-symbol>" }
   ```
   Tool name with this plugin: `mcp__plugin_weavex_weavex__trace_request`; standalone server: `mcp__weavex__trace_request`.
3. If the route is not found, call **`search_symbols`** with `{ "query": "<route-or-symbol>", "type": "route" }` (drop `type` if nothing matches), show the candidates, and retry with the exact route path or node ID. **`get_node`** can confirm a node's identity and neighborhood.
4. If Weavex reports no graph or stale data, call **`get_weavex_status`** and, when needed, **`analyze_repository`**, then retry. If uninitialized, tell the user to run `weavex init`.
5. CLI fallback only when no Weavex MCP server is connected: `weavex trace <route-or-symbol> --json`.

## Present the results

- The full chain in order: **frontend callers -> route/endpoint -> handler(s) -> downstream services -> tables**, each hop with its `file:line` citation and edge provenance/confidence where provided.
- Call out cross-service boundaries explicitly (which application/service each hop belongs to).
- Mark unresolved or inferred hops honestly: dynamic dispatch and untyped payloads may hide edges; state what static analysis could not verify.
- Finish with a one-paragraph plain-language summary of what the request does — useful for onboarding.
