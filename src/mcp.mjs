import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { analyzeChangeReport } from './change-intelligence.mjs';
import { impact, normalizeImpactOptions } from './impact.mjs';
import { sanitizeValue } from './sanitize.mjs';
import { canonicalLabel } from './schema.mjs';
import { databasePath, openStore } from './store.mjs';
import { sync } from './sync.mjs';
import { selectAffectedTests } from './test-selector.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_ITEMS = 25;

export const MCP_TOOLS = [
  {
    name: 'search_symbols',
    description: 'Search symbols, files, routes, tables, and services in the indexed graph (bounded to 25 results).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to match against name, ID, file path, or route path.' },
        type: { type: 'string', description: 'Optional node type filter (function, class, route, table, component, application).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ITEMS },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_node',
    description: 'Fetch details and direct neighborhood counts for a node by exact ID or unique name.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        revision: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_dependencies',
    description: 'List outgoing dependencies of a symbol or file.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        label: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ITEMS },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_dependents',
    description: 'List incoming dependents/consumers of a symbol, endpoint, or table.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        label: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ITEMS },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_blast_radius',
    description: 'Compute relationship-aware downstream blast radius for a symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        depth: { type: 'integer', minimum: 1, maximum: 10 },
        scope: { type: 'string', enum: ['all', 'production'] },
        tests: { type: 'boolean' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_worktree_changes',
    description: 'Compare HEAD against WORKTREE or staged INDEX and return the structured Change Intelligence report.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: 'Compare HEAD -> INDEX instead of HEAD -> WORKTREE.' },
        base: { type: 'string' },
        target: { type: 'string' },
      },
    },
  },
  {
    name: 'get_breaking_changes',
    description: 'List detected CRITICAL, HIGH, and MEDIUM compatibility findings including API response field breakages.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean' },
        base: { type: 'string' },
        target: { type: 'string' },
      },
    },
  },
  {
    name: 'get_affected_tests',
    description: 'Identify tests and suggested commands affected by current worktree or staged changes.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean' },
      },
    },
  },
  {
    name: 'compare_revisions',
    description: 'Compare two Git revisions or WORKTREE and summarize architectural & contract changes.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'get_service_map',
    description: 'Return discovered applications/services/workers and cross-service interactions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'trace_request',
    description: 'Trace frontend callers -> endpoint -> handlers -> downstream services/tables for a route node or path.',
    inputSchema: {
      type: 'object',
      properties: {
        routeOrSymbol: { type: 'string' },
      },
      required: ['routeOrSymbol'],
    },
  },
];

function briefNode(n) {
  if (!n) return null;
  return {
    id: n.id,
    name: n.name ?? n.id,
    type: canonicalLabel(n.type),
    kind: n.kind ?? null,
    file: n.file ?? null,
    line: n.line ?? null,
    endLine: n.endLine ?? null,
    method: n.method ?? null,
    path: n.path ?? null,
    signature: n.signature ?? null,
    params: Array.isArray(n.params) ? n.params : null,
    returnType: n.returnType ?? null,
  };
}

/**
 * Execute an MCP tool call cleanly against a local repository store without shell execution or mutation.
 */
export async function executeMcpTool(root, name, rawArgs = {}) {
  const absRoot = resolve(root);
  if (!existsSync(databasePath(absRoot))) {
    return { error: `Weavex is not initialized in ${absRoot}. Run "weavex init" first.` };
  }
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const toolSpec = MCP_TOOLS.find((t) => t.name === name);
  if (!toolSpec) return { error: `Unknown tool "${name}"` };
  for (const reqField of toolSpec.inputSchema.required ?? []) {
    if (args[reqField] === undefined || args[reqField] === null || args[reqField] === '') {
      return { error: `Missing required parameter "${reqField}"` };
    }
  }

  const store = openStore(absRoot);
  try {
    const loadGraph = async (revision = 'WORKTREE') => {
      if (revision === 'WORKTREE') {
        const cached = store.load('WORKTREE');
        if (cached) return cached;
        return sync(absRoot, store, createWorktreeAnalyzer({ store }));
      }
      return store.load(revision);
    };

    const resolveTarget = (graph, idOrName) => {
      const nodes = graph?.nodes ?? [];
      let hit = nodes.find((n) => n.id === idOrName);
      if (!hit) {
        const byName = nodes.filter((n) => n.name === idOrName || n.path === idOrName);
        if (byName.length === 1) hit = byName[0];
        else if (byName.length > 1) return { ambiguous: byName.slice(0, 8).map(briefNode) };
      }
      return hit ? { node: hit } : { notFound: true };
    };

    if (name === 'search_symbols') {
      const graph = await loadGraph('WORKTREE');
      const q = String(args.query).toLowerCase();
      const typeFilter = args.type ? canonicalLabel(args.type) : null;
      const limit = Math.min(Math.max(1, Number(args.limit) || MAX_ITEMS), MAX_ITEMS);
      const matches = [];
      for (const n of graph.nodes ?? []) {
        if (typeFilter && canonicalLabel(n.type) !== typeFilter) continue;
        const hay = `${n.name ?? ''} ${n.id ?? ''} ${n.file ?? ''} ${n.path ?? ''}`.toLowerCase();
        if (hay.includes(q)) matches.push(briefNode(n));
        if (matches.length >= limit) break;
      }
      return sanitizeValue({ count: matches.length, results: matches });
    }

    if (name === 'get_node') {
      const graph = await loadGraph(args.revision || 'WORKTREE');
      if (!graph) return { error: `Revision "${args.revision}" not found` };
      const res = resolveTarget(graph, String(args.id));
      if (res.notFound) return { error: `Node "${args.id}" not found` };
      if (res.ambiguous) return { error: `Ambiguous symbol "${args.id}"`, candidates: res.ambiguous };
      const edges = graph.edges ?? [];
      return sanitizeValue({
        node: briefNode(res.node),
        outgoingCount: edges.filter((e) => e.source === res.node.id).length,
        incomingCount: edges.filter((e) => e.target === res.node.id).length,
      });
    }

    if (name === 'get_dependencies' || name === 'get_dependents') {
      const graph = await loadGraph('WORKTREE');
      const res = resolveTarget(graph, String(args.id));
      if (res.notFound) return { error: `Node "${args.id}" not found` };
      if (res.ambiguous) return { error: `Ambiguous symbol "${args.id}"`, candidates: res.ambiguous };
      const byId = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
      const labelFilter = args.label ? canonicalLabel(args.label) : null;
      const limit = Math.min(Math.max(1, Number(args.limit) || MAX_ITEMS), MAX_ITEMS);
      const out = [];
      for (const e of graph.edges ?? []) {
        const matchDir = name === 'get_dependencies' ? e.source === res.node.id : e.target === res.node.id;
        if (!matchDir) continue;
        if (labelFilter && canonicalLabel(e.label) !== labelFilter) continue;
        const peer = byId.get(name === 'get_dependencies' ? e.target : e.source);
        if (!peer) continue;
        out.push({ label: canonicalLabel(e.label), provenance: e.provenance, node: briefNode(peer) });
        if (out.length >= limit) break;
      }
      return sanitizeValue({ id: res.node.id, count: out.length, items: out });
    }

    if (name === 'get_blast_radius') {
      const graph = await loadGraph('WORKTREE');
      const opts = normalizeImpactOptions({
        depth: args.depth ?? 5,
        scope: args.scope ?? 'all',
        tests: args.tests ?? false,
      });
      const hits = impact(graph, String(args.symbol), opts);
      return sanitizeValue({
        symbol: String(args.symbol),
        total: hits.length,
        results: hits.slice(0, MAX_ITEMS).map((h) => ({
          node: briefNode(h.node),
          hops: h.hops,
          crossService: h.crossService,
          confidence: h.confidence,
          context: h.context,
          path: h.path,
        })),
      });
    }

    if (name === 'get_worktree_changes' || name === 'get_breaking_changes' || name === 'compare_revisions' || name === 'get_affected_tests') {
      let base = args.from ?? args.base ?? 'HEAD';
      let target = name === 'compare_revisions'
        ? args.to
        : (args.staged ? 'INDEX' : (args.target ?? 'WORKTREE'));
      if (args.incoming) {
        const transition = store.getMeta?.('last_head_transition');
        if (!transition?.previousHead || !transition?.currentHead) {
          return { hasTransition: false, message: 'No previous indexed HEAD transition recorded yet.' };
        }
        base = transition.previousHead;
        target = transition.currentHead;
      }
      const report = await analyzeChangeReport({ root: absRoot, store, base, target });
      if (name === 'get_affected_tests') {
        return sanitizeValue({ base: report.base, target: report.target, ...report.affectedTests });
      }
      if (name === 'get_breaking_changes') {
        const breaking = report.findings.filter((f) => ['CRITICAL', 'HIGH', 'MEDIUM'].includes(f.severity));
        return sanitizeValue({
          base: report.base,
          target: report.target,
          breakingCount: breaking.length,
          findings: breaking.slice(0, MAX_ITEMS),
          affectedTests: report.affectedTests,
        });
      }
      return sanitizeValue({
        ...report,
        findings: report.findings.slice(0, MAX_ITEMS),
        affectedNodes: report.affectedNodes.slice(0, MAX_ITEMS),
        paths: report.paths.slice(0, 12),
      });
    }

    if (name === 'get_service_map') {
      const graph = await loadGraph('WORKTREE');
      const services = (graph.nodes ?? [])
        .filter((n) => ['application', 'service'].includes(canonicalLabel(n.type)))
        .map(briefNode);
      const links = (graph.edges ?? [])
        .filter((e) => ['depends_on', 'imports_from', 'calls_service', 'exposes'].includes(canonicalLabel(e.label)))
        .slice(0, 60)
        .map((e) => ({ source: e.source, target: e.target, label: canonicalLabel(e.label) }));
      return sanitizeValue({ serviceCount: services.length, services, links });
    }

    if (name === 'trace_request') {
      const graph = await loadGraph('WORKTREE');
      const needle = String(args.routeOrSymbol).toLowerCase();
      const routes = (graph.nodes ?? []).filter((n) =>
        canonicalLabel(n.type) === 'route' &&
        (`${n.id} ${n.name} ${n.path ?? ''}`).toLowerCase().includes(needle),
      );
      if (!routes.length) return { error: `No route matching "${args.routeOrSymbol}" found` };
      const byId = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
      const traces = routes.slice(0, 5).map((r) => {
        const callers = (graph.edges ?? [])
          .filter((e) => e.target === r.id && ['fetches', 'submits_to', 'requests'].includes(canonicalLabel(e.label)))
          .map((e) => ({ ...briefNode(byId.get(e.source)), line: e.line ?? byId.get(e.source)?.line ?? null }))
          .filter(Boolean);
        const handlers = (graph.edges ?? [])
          .filter((e) => e.source === r.id && canonicalLabel(e.label) === 'handles')
          .map((e) => briefNode(byId.get(e.target)))
          .filter(Boolean);
        return { route: briefNode(r), callers, handlers };
      });
      return sanitizeValue({ count: traces.length, traces });
    }

    return { error: `Unhandled tool "${name}"` };
  } finally {
    store.close();
  }
}

/**
 * Start the read-only local MCP JSON-RPC 2.0 stdio server cleanly.
 * Protocol messages are emitted strictly as newline-delimited JSON to stdout; diagnostics to stderr.
 */
export async function startMcpServer(root = process.cwd()) {
  const absRoot = resolve(root);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      continue;
    }

    const { id, method, params } = req;
    if (method === 'notifications/initialized' || id === undefined) continue;

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'weavex', version: '0.1.0' },
          },
        });
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
      } else if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        const output = await executeMcpTool(absRoot, toolName, toolArgs);
        const isErr = Boolean(output?.error);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: isErr,
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          },
        });
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      process.stderr.write(`weavex mcp error (${method}): ${err.message}\n`);
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
    }
  }
}
