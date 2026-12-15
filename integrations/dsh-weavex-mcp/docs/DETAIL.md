![Weavex code-graph MCP connection](preview.svg)

Connects the local **Weavex** MCP server over stdio. Exposes the code graph, dependency/impact analysis, breaking-change detection, Git Guard status, and the opt-in Geniffy engineering-memory tools as `mcp__weavex__*`. The connection is key-free: deterministic graph tools work offline; memory tools degrade gracefully unless a key is configured.
