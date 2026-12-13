import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveAnalysisMode } from './analysis-mode.mjs';
import { analyzeChangeReport } from './change-intelligence.mjs';
import { impact, normalizeImpactOptions } from './impact.mjs';
import { sanitizeValue } from './sanitize.mjs';
import { canonicalLabel } from './schema.mjs';
import { databasePath, initStore, openStore } from './store.mjs';
import { sync } from './sync.mjs';
import { selectAffectedTests } from './test-selector.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_ITEMS = 25;
const mcpAnalysisState = new Map();

function getAnalysisTracker(absRoot) {
  let entry = mcpAnalysisState.get(absRoot);
  if (!entry) {
    entry = { status: 'idle', phase: null, mode: null, startedAt: null, completedAt: null, nodeCount: 0, edgeCount: 0, error: null, runningPromise: null };
    mcpAnalysisState.set(absRoot, entry);
  }
  return entry;
}

export const MCP_TOOLS = [
  {
    name: 'get_weavex_status',
    description: 'Check whether Weavex is initialized in the configured repository, whether a graph exists, and inspect analysis progress/completion without triggering analysis.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'initialize_weavex',
    description: 'Initialize Weavex local SQLite database (.weavex/project.weavex) for the configured repository without starting analysis.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'analyze_repository',
    description: 'Analyze or reanalyze the configured repository using Weavex deterministic local parsers and save the WORKTREE graph snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['auto', 'structural', 'full'], description: 'Analysis depth: auto (default), structural, or full.' },
        force: { type: 'boolean', description: 'Force reanalysis even when files and capabilities are unchanged.' },
      },
      additionalProperties: false,
    },
  },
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
        incoming: { type: 'boolean', description: 'Compare the previous indexed HEAD against the current HEAD.' },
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
        incoming: { type: 'boolean' },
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
 * Execute an MCP tool call cleanly against the configured local repository without shell execution.
 */
export async function executeMcpTool(root, name, rawArgs = {}) {
  const absRoot = resolve(root);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    return { error: `Configured repository directory does not exist: ${absRoot}` };
  }

  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const toolSpec = MCP_TOOLS.find((t) => t.name === name);
  if (!toolSpec) return { error: `Unknown tool "${name}"` };
  for (const reqField of toolSpec.inputSchema.required ?? []) {
    if (args[reqField] === undefined || args[reqField] === null || args[reqField] === '') {
      return { error: `Missing required parameter "${reqField}"` };
    }
  }
  if (toolSpec.inputSchema.additionalProperties === false) {
    const allowed = new Set(Object.keys(toolSpec.inputSchema.properties ?? {}));
    for (const k of Object.keys(args)) {
      if (!allowed.has(k)) return { error: `Unexpected parameter "${k}" for ${name}` };
    }
  }

  const dbFile = databasePath(absRoot);
  const initialized = existsSync(dbFile);
  const tracker = getAnalysisTracker(absRoot);

  if (name === 'get_weavex_status') {
    if (!initialized) {
      return sanitizeValue({
        repository: absRoot,
        initialized: false,
        graphAvailable: false,
        analysisState: tracker.status,
        phase: tracker.phase,
        error: null,
        message: 'Weavex is not initialized in this repository. Call initialize_weavex and analyze_repository to build the graph.',
      });
    }
    const store = openStore(absRoot);
    try {
      const meta = store.listMeta?.() ?? [];
      const worktreeMeta = meta.find((m) => m.revision === 'WORKTREE') ?? null;
      const worktreeGraph = store.load('WORKTREE');
      const graphAvailable = Boolean(worktreeGraph);
      const effectiveState = tracker.runningPromise
        ? 'running'
        : tracker.status !== 'idle'
          ? tracker.status
          : (graphAvailable ? 'completed' : 'not-analyzed');
      return sanitizeValue({
        repository: absRoot,
        initialized: true,
        graphAvailable,
        analysisState: effectiveState,
        phase: tracker.runningPromise ? tracker.phase : (worktreeGraph?.phase ?? tracker.phase),
        mode: worktreeGraph?.analysis?.mode ?? tracker.mode ?? null,
        nodeCount: worktreeGraph?.nodes?.length ?? worktreeMeta?.nodeCount ?? 0,
        edgeCount: worktreeGraph?.edges?.length ?? worktreeMeta?.edgeCount ?? 0,
        fileCount: Object.keys(worktreeGraph?.files ?? {}).length || worktreeMeta?.fileCount || 0,
        updatedAt: worktreeMeta?.updatedAt ?? tracker.completedAt ?? null,
        revisionCount: meta.length,
        lastError: tracker.error,
      });
    } finally {
      store.close();
    }
  }

  if (name === 'initialize_weavex') {
    const alreadyInitialized = initialized;
    if (!alreadyInitialized) initStore(absRoot);
    const store = openStore(absRoot);
    try {
      const hasGraph = Boolean(store.load('WORKTREE'));
      return sanitizeValue({
        repository: absRoot,
        initialized: true,
        alreadyInitialized,
        graphAvailable: hasGraph,
        nextStep: hasGraph ? 'Graph already exists. Ready for queries.' : 'Call analyze_repository to analyze this repository.',
      });
    } finally {
      store.close();
    }
  }

  if (name === 'analyze_repository') {
    if (!initialized) {
      return {
        initialized: false,
        graphAvailable: false,
        error: 'Graph unavailable; initialize and analyze first (call initialize_weavex first).',
      };
    }
    let effectiveMode;
    try {
      effectiveMode = args.mode !== undefined ? resolveAnalysisMode(String(args.mode)) : 'auto';
    } catch (err) {
      return { error: err.message };
    }
    if (tracker.runningPromise) {
      const result = await tracker.runningPromise;
      return sanitizeValue(result);
    }
    tracker.status = 'running';
    tracker.phase = 'structural';
    tracker.mode = effectiveMode;
    tracker.startedAt = new Date().toISOString();
    tracker.completedAt = null;
    tracker.error = null;

    const runPromise = (async () => {
      const store = openStore(absRoot);
      try {
        const analyzer = createWorktreeAnalyzer({ store, analysisMode: effectiveMode });
        const graph = await sync(absRoot, store, analyzer, (preview) => {
          tracker.phase = preview?.phase ?? 'structural';
          tracker.nodeCount = preview?.nodes?.length ?? 0;
          tracker.edgeCount = preview?.edges?.length ?? 0;
        }, { forceRefresh: Boolean(args.force), analysisMode: effectiveMode });
        tracker.status = 'completed';
        tracker.phase = graph?.phase ?? 'complete';
        tracker.mode = graph?.analysis?.mode ?? effectiveMode;
        tracker.nodeCount = graph?.nodes?.length ?? 0;
        tracker.edgeCount = graph?.edges?.length ?? 0;
        tracker.completedAt = new Date().toISOString();
        return {
          repository: absRoot,
          initialized: true,
          graphAvailable: true,
          analysisState: 'completed',
          phase: tracker.phase,
          mode: tracker.mode,
          nodeCount: tracker.nodeCount,
          edgeCount: tracker.edgeCount,
          fileCount: Object.keys(graph?.files ?? {}).length,
        };
      } catch (err) {
        tracker.status = 'failed';
        tracker.error = err.message;
        tracker.completedAt = new Date().toISOString();
        return { error: `Analysis failed: ${err.message}` };
      } finally {
        store.close();
      }
    })();

    tracker.runningPromise = runPromise;
    try {
      return sanitizeValue(await runPromise);
    } finally {
      if (tracker.runningPromise === runPromise) tracker.runningPromise = null;
    }
  }

  if (!initialized) {
    return {
      initialized: false,
      graphAvailable: false,
      error: 'Graph unavailable; initialize and analyze first (call initialize_weavex and analyze_repository, or run "weavex init").',
    };
  }

  const store = openStore(absRoot);
  try {
    const loadGraph = (revision = 'WORKTREE') => {
      const graph = store.load(revision);
      if (!graph) {
        return null;
      }
      return graph;
    };
    const requireGraph = (revision = 'WORKTREE') => {
      const g = loadGraph(revision);
      if (!g) {
        return {
          err: {
            initialized: true,
            graphAvailable: false,
            error: revision === 'WORKTREE'
              ? 'Graph unavailable; initialize and analyze first (call analyze_repository, or run "weavex sync").'
              : `Graph unavailable for revision "${revision}".`,
          },
        };
      }
      return { graph: g };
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
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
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
      const { graph, err } = requireGraph(args.revision || 'WORKTREE');
      if (err) return err;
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
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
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
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      try {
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
      } catch (impactErr) {
        return { error: impactErr.message };
      }
    }

    if (name === 'get_worktree_changes' || name === 'get_breaking_changes' || name === 'compare_revisions' || name === 'get_affected_tests') {
      const { err } = requireGraph('WORKTREE');
      if (err) return err;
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
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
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
      const { graph, err } = requireGraph('WORKTREE');
      if (err) return err;
      const needle = String(args.routeOrSymbol).toLowerCase();
      const routes = (graph.nodes ?? []).filter((n) =>
        canonicalLabel(n.type) === 'route' &&
        (`${n.id} ${n.name} ${n.path ?? ''}`).toLowerCase().includes(needle),
      );
      if (!routes.length) return { error: `No route matching "${args.routeOrSymbol}" found` };
      const byId = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
      const downstreamLabels = new Set([
        'calls', 'reads_from', 'writes_to', 'fetches', 'requests',
        'publishes', 'enqueues', 'invokes_llm', 'generates_embedding', 'calls_service',
      ]);
      const traces = routes.slice(0, 5).map((r) => {
        const callers = (graph.edges ?? [])
          .filter((e) => e.target === r.id && ['fetches', 'submits_to', 'requests'].includes(canonicalLabel(e.label)))
          .map((e) => {
            const src = byId.get(e.source);
            return src ? { ...briefNode(src), line: e.line ?? src.line ?? null } : null;
          })
          .filter(Boolean);
        const handlers = (graph.edges ?? [])
          .filter((e) => e.source === r.id && canonicalLabel(e.label) === 'handles')
          .map((e) => briefNode(byId.get(e.target)))
          .filter(Boolean);
        const handlerIds = new Set(handlers.map((h) => h.id));
        const seenDownstream = new Set();
        const downstream = [];
        for (const e of graph.edges ?? []) {
          if (!handlerIds.has(e.source)) continue;
          const lbl = canonicalLabel(e.label);
          if (!downstreamLabels.has(lbl)) continue;
          const tgt = byId.get(e.target);
          if (!tgt || seenDownstream.has(tgt.id)) continue;
          seenDownstream.add(tgt.id);
          downstream.push({ ...briefNode(tgt), via: lbl });
          if (downstream.length >= MAX_ITEMS) break;
        }
        return { route: briefNode(r), callers, handlers, downstream };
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
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' } });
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
            serverInfo: { name: 'weavex', version: '1.0.0' },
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
