import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { watch } from './sync.mjs';
import { impact, neighborhood, normalizeImpactOptions } from './impact.mjs';
import { diffGraphs } from './diff.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';
import { sanitizeString, sanitizeValue } from './sanitize.mjs';
import { buildAdjacencyIndex, canonicalLabel, nodeMeta, edgeMeta, NODE_TYPES, EDGE_TYPES } from './schema.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const EXPLORER_DIST = resolve(HERE, '../explorer/dist');
const DELTA_RING_LIMIT = 10;
const MAX_TOOL_ITEMS = 25;
const MAX_ASSISTANT_ROUNDS = 4;
const MAX_HISTORY_TURNS = 6;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limit = 1024 * 256) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function compactGraph(graph, revision, version = null) {
  if (!graph) return null;
  return {
    revision,
    version,
    schemaVersion: graph.schemaVersion ?? 1,
    pipelineVersion: graph.pipelineVersion ?? null,
    phase: graph.phase ?? 'complete',
    nodes: graph.nodes ?? [],
    edges: graph.edges ?? [],
    stats: graph.stats ?? null,
    unresolvedCount: Array.isArray(graph.unresolved) ? graph.unresolved.length : 0,
    unresolved: Array.isArray(graph.unresolved) ? graph.unresolved.slice(0, 200) : [],
    diagnostics: Array.isArray(graph.diagnostics) ? graph.diagnostics.slice(0, 100) : [],
    detectors: graph.detectors ?? null,
    fileCount: Object.keys(graph.files ?? {}).length,
  };
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a).filter(k => a[k] !== undefined);
  const keysB = Object.keys(b).filter(k => b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function edgeKey(edge) {
  return `${edge.source}\0${edge.target}\0${canonicalLabel(edge.label)}`;
}

function snapshotGraph(graph) {
  if (!graph) return null;
  return {
    phase: graph.phase ?? 'complete',
    worktreeKey: graph.worktreeKey ?? null,
    stats: graph.stats ? structuredClone(graph.stats) : null,
    unresolvedCount: Array.isArray(graph.unresolved) ? graph.unresolved.length : 0,
    nodes: Array.isArray(graph.nodes) ? graph.nodes.map(n => structuredClone(n)) : [],
    edges: Array.isArray(graph.edges) ? graph.edges.map(e => structuredClone(e)) : [],
  };
}

function computeGraphDelta(prevGraph, nextGraph, { version, baseVersion, updatedAt }) {
  const nodesA = new Map((prevGraph?.nodes ?? []).map(n => [n.id, n]));
  const nodesB = new Map((nextGraph?.nodes ?? []).map(n => [n.id, n]));

  const addedNodes = [];
  const updatedNodes = [];
  const removedNodeIds = [];

  for (const [id, node] of nodesB) {
    if (!nodesA.has(id)) {
      addedNodes.push(node);
    } else if (!deepEqual(nodesA.get(id), node)) {
      updatedNodes.push(node);
    }
  }
  for (const id of nodesA.keys()) {
    if (!nodesB.has(id)) removedNodeIds.push(id);
  }

  const edgesA = new Map((prevGraph?.edges ?? []).map(e => [edgeKey(e), e]));
  const edgesB = new Map((nextGraph?.edges ?? []).map(e => [edgeKey(e), e]));
  const addedEdges = [];
  const removedEdges = [];

  for (const [k, edge] of edgesB) {
    if (!edgesA.has(k)) {
      addedEdges.push(edge);
    } else if (!deepEqual(edgesA.get(k), edge)) {
      removedEdges.push(edgesA.get(k));
      addedEdges.push(edge);
    }
  }
  for (const [k, edge] of edgesA) {
    if (!edgesB.has(k)) removedEdges.push(edge);
  }

  return {
    version,
    baseVersion,
    revision: 'WORKTREE',
    phase: nextGraph?.phase ?? 'complete',
    updatedAt,
    stats: nextGraph?.stats ?? null,
    unresolvedCount: Array.isArray(nextGraph?.unresolved) ? nextGraph.unresolved.length : 0,
    addedNodes,
    updatedNodes,
    removedNodeIds,
    addedEdges,
    removedEdges,
  };
}

function pushDeltaToRing(ring, delta) {
  ring.push(delta);
  if (ring.length > DELTA_RING_LIMIT) {
    ring.splice(0, ring.length - DELTA_RING_LIMIT);
  }
}

function composeDeltasSince(ring, sinceVersion, currentVersion, latestGraph, updatedAt) {
  if (sinceVersion === currentVersion) {
    return {
      mode: 'delta',
      version: currentVersion,
      baseVersion: currentVersion,
      revision: 'WORKTREE',
      phase: latestGraph?.phase ?? 'complete',
      updatedAt,
      stats: latestGraph?.stats ?? null,
      unresolvedCount: Array.isArray(latestGraph?.unresolved) ? latestGraph.unresolved.length : 0,
      addedNodes: [],
      updatedNodes: [],
      removedNodeIds: [],
      addedEdges: [],
      removedEdges: [],
    };
  }

  if (!ring.length || sinceVersion < 0 || sinceVersion > currentVersion) return null;
  const startIdx = ring.findIndex(d => d.baseVersion === sinceVersion);
  if (startIdx < 0) return null;

  const slice = ring.slice(startIdx);
  if (!slice.length || slice[slice.length - 1].version !== currentVersion) return null;
  for (let i = 1; i < slice.length; i++) {
    if (slice[i].baseVersion !== slice[i - 1].version) return null;
  }

  if (slice.length === 1) {
    return { mode: 'delta', ...slice[0] };
  }

  const addedNodesMap = new Map();
  const updatedNodesMap = new Map();
  const removedNodeIds = new Set();
  const addedEdgesMap = new Map();
  const removedEdgesMap = new Map();

  for (const d of slice) {
    for (const node of d.addedNodes) {
      if (removedNodeIds.has(node.id)) {
        removedNodeIds.delete(node.id);
        updatedNodesMap.set(node.id, node);
      } else {
        addedNodesMap.set(node.id, node);
      }
    }
    for (const node of d.updatedNodes) {
      if (addedNodesMap.has(node.id)) {
        addedNodesMap.set(node.id, node);
      } else {
        updatedNodesMap.set(node.id, node);
      }
    }
    for (const id of d.removedNodeIds) {
      if (addedNodesMap.has(id)) {
        addedNodesMap.delete(id);
      } else {
        updatedNodesMap.delete(id);
        removedNodeIds.add(id);
      }
    }
    for (const edge of d.removedEdges) {
      const k = edgeKey(edge);
      if (addedEdgesMap.has(k)) {
        addedEdgesMap.delete(k);
      } else if (!removedEdgesMap.has(k)) {
        removedEdgesMap.set(k, edge);
      }
    }
    for (const edge of d.addedEdges) {
      const k = edgeKey(edge);
      if (removedEdgesMap.has(k) && deepEqual(removedEdgesMap.get(k), edge)) {
        removedEdgesMap.delete(k);
      } else {
        addedEdgesMap.set(k, edge);
      }
    }
  }

  const last = slice[slice.length - 1];
  return {
    mode: 'delta',
    version: currentVersion,
    baseVersion: sinceVersion,
    revision: 'WORKTREE',
    phase: last.phase,
    updatedAt: last.updatedAt,
    stats: last.stats,
    unresolvedCount: last.unresolvedCount,
    addedNodes: [...addedNodesMap.values()],
    updatedNodes: [...updatedNodesMap.values()],
    removedNodeIds: [...removedNodeIds],
    addedEdges: [...addedEdgesMap.values()],
    removedEdges: [...removedEdgesMap.values()],
  };
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function summarizeNode(node) {
  if (!node) return null;
  return sanitizeValue({
    id: node.id,
    name: node.name,
    type: node.type,
    file: node.file ?? null,
    line: node.line ?? null,
    path: node.path ?? null,
    method: node.method ?? null,
    summary: typeof node.summary === 'string' ? node.summary : null,
  }, 'node');
}

function isTestNode(node) {
  const t = canonicalLabel(node?.type);
  if (t === 'test_suite' || t === 'test_case') return true;
  const f = String(node?.file ?? '');
  return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|^test_.*\.py$/i.test(f);
}

const DATA_NODE_TYPES = new Set(['table', 'collection', 'model', 'database', 'column', 'migration', 'cache']);
const DATA_EDGE_LABELS = new Set([
  'reads_from', 'writes_to', 'deletes_from', 'queries', 'maps_to',
  'references', 'migrates', 'caches', 'invalidates',
]);
const ROUTE_NODE_TYPES = new Set(['route', 'endpoint', 'webhook']);
const PKG_NODE_TYPES = new Set(['external_package', 'internal_package']);
const PKG_EDGE_LABELS = new Set(['requires_package', 'depends_on', 'imports']);

/**
 * Build validated, graph-only tool executors bounded to MAX_TOOL_ITEMS (25).
 * Never reads raw source files from disk.
 */
function createGraphTools(graph, { loadRevision, listRevisions }) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const { byId, outgoing, incoming } = buildAdjacencyIndex({ nodes, edges });

  const resolveNodeId = (input) => {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (byId.has(trimmed)) return trimmed;

    const lower = trimmed.toLowerCase();
    const exactName = nodes.filter(n => String(n.name ?? '') === trimmed);
    if (exactName.length === 1) return exactName[0].id;
    if (exactName.length > 1) {
      const nonFile = exactName.find(n => canonicalLabel(n.type) !== 'file');
      return (nonFile ?? exactName[0]).id;
    }

    const ciName = nodes.filter(n =>
      String(n.name ?? '').toLowerCase() === lower ||
      String(n.path ?? '').toLowerCase() === lower ||
      String(n.file ?? '').toLowerCase() === lower,
    );
    if (ciName.length > 0) {
      const nonFile = ciName.find(n => canonicalLabel(n.type) !== 'file');
      return (nonFile ?? ciName[0]).id;
    }

    let best = null;
    let bestScore = 0;
    for (const n of nodes) {
      const name = String(n.name ?? '').toLowerCase();
      const id = String(n.id ?? '').toLowerCase();
      const file = String(n.file ?? '').toLowerCase();
      const routePath = String(n.path ?? '').toLowerCase();
      let score = 0;
      if (name.includes(lower)) score += 4;
      if (routePath.includes(lower)) score += 3;
      if (file.includes(lower)) score += 2;
      if (id.includes(lower)) score += 1;
      if (score > 0 && canonicalLabel(n.type) !== 'file') score += 0.5;
      if (score > bestScore) {
        bestScore = score;
        best = n.id;
      }
    }
    return best;
  };

  const bfsPath = (startId, endId, maxHops, allowReverse) => {
    const queue = [{ id: startId, depth: 0 }];
    const parent = new Map([[startId, null]]);
    for (let head = 0; head < queue.length; head++) {
      const { id: current, depth } = queue[head];
      if (depth >= maxHops) continue;
      const steps = [];
      for (const e of outgoing.get(current) ?? []) {
        if (byId.has(e.target)) steps.push({ next: e.target, edge: e, direction: 'forward' });
      }
      if (allowReverse) {
        for (const e of incoming.get(current) ?? []) {
          if (byId.has(e.source)) steps.push({ next: e.source, edge: e, direction: 'reverse' });
        }
      }
      steps.sort((a, b) => a.next.localeCompare(b.next) || String(a.edge.label).localeCompare(String(b.edge.label)));
      for (const step of steps) {
        if (parent.has(step.next)) continue;
        parent.set(step.next, { prev: current, edge: step.edge, direction: step.direction });
        if (step.next === endId) {
          const pathIds = [];
          const pathEdges = [];
          let cur = endId;
          while (cur != null) {
            pathIds.push(cur);
            const info = parent.get(cur);
            if (!info) break;
            pathEdges.push({
              source: info.edge.source,
              target: info.edge.target,
              label: info.edge.label,
              provenance: info.edge.provenance,
              direction: info.direction,
            });
            cur = info.prev;
          }
          pathIds.reverse();
          pathEdges.reverse();
          return { pathIds, pathEdges };
        }
        queue.push({ id: step.next, depth: depth + 1 });
      }
    }
    return null;
  };

  const formatNeighbor = (item) => ({
    label: item.edge.label,
    provenance: item.edge.provenance,
    node: summarizeNode(item.node),
  });

  const executors = {
    search_nodes(args = {}) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const type = typeof args.type === 'string' && args.type.trim() ? canonicalLabel(args.type) : '';
      const limit = clampInt(args.limit, 1, MAX_TOOL_ITEMS, 15);
      const qLower = query.toLowerCase();
      const tokens = qLower.split(/[\s,;:()]+/).filter(t => t.length >= 2);
      const effectiveTokens = tokens.length ? tokens : (qLower ? [qLower] : []);

      const scored = [];
      for (const node of nodes) {
        if (type && canonicalLabel(node.type) !== type) continue;
        if (!effectiveTokens.length) {
          scored.push({ node, score: 1 });
          continue;
        }
        const name = String(node.name ?? '').toLowerCase();
        const id = String(node.id ?? '').toLowerCase();
        const file = String(node.file ?? '').toLowerCase();
        const routePath = String(node.path ?? '').toLowerCase();
        const nodeType = String(node.type ?? '').toLowerCase();
        const summary = String(node.summary ?? '').toLowerCase();
        let score = 0;
        if (name === qLower || id === qLower || routePath === qLower) score += 20;
        for (const tok of effectiveTokens) {
          if (name === tok) score += 10;
          else if (name.includes(tok)) score += 5;
          if (routePath.includes(tok)) score += 4;
          if (file.includes(tok)) score += 3;
          if (id.includes(tok)) score += 2;
          if (nodeType.includes(tok) || summary.includes(tok)) score += 1;
        }
        if (score > 0) scored.push({ node, score });
      }

      scored.sort((a, b) => b.score - a.score || String(a.node.id).localeCompare(String(b.node.id)));
      const results = scored.slice(0, limit).map(x => summarizeNode(x.node));
      return sanitizeValue({ total: scored.length, count: results.length, results });
    },

    get_node(args = {}) {
      const id = resolveNodeId(String(args.id ?? ''));
      if (!id) return { found: false, error: `Node "${String(args.id ?? '')}" not found` };
      const node = byId.get(id);
      return sanitizeValue({
        found: true,
        node: {
          ...summarizeNode(node),
          metadata: node.metadata ?? null,
        },
      });
    },

    get_dependencies(args = {}) {
      const id = resolveNodeId(String(args.id ?? ''));
      if (!id) return { found: false, error: `Node "${String(args.id ?? '')}" not found`, dependencies: [] };
      const detail = neighborhood(graph, id);
      const labelFilter = typeof args.label === 'string' && args.label.trim() ? canonicalLabel(args.label) : '';
      const filtered = labelFilter
        ? detail.dependencies.filter(d => canonicalLabel(d.edge.label) === labelFilter)
        : detail.dependencies;
      const sliced = filtered.slice(0, MAX_TOOL_ITEMS);
      return sanitizeValue({
        found: true,
        id,
        node: summarizeNode(detail.node),
        total: filtered.length,
        count: sliced.length,
        dependencies: sliced.map(formatNeighbor),
      });
    },

    get_dependents(args = {}) {
      const id = resolveNodeId(String(args.id ?? ''));
      if (!id) return { found: false, error: `Node "${String(args.id ?? '')}" not found`, dependents: [] };
      const detail = neighborhood(graph, id);
      const labelFilter = typeof args.label === 'string' && args.label.trim() ? canonicalLabel(args.label) : '';
      const filtered = labelFilter
        ? detail.dependents.filter(d => canonicalLabel(d.edge.label) === labelFilter)
        : detail.dependents;
      const sliced = filtered.slice(0, MAX_TOOL_ITEMS);
      return sanitizeValue({
        found: true,
        id,
        node: summarizeNode(detail.node),
        total: filtered.length,
        count: sliced.length,
        dependents: sliced.map(formatNeighbor),
      });
    },

    get_neighborhood(args = {}) {
      const id = resolveNodeId(String(args.id ?? ''));
      if (!id) return { found: false, error: `Node "${String(args.id ?? '')}" not found` };
      const detail = neighborhood(graph, id);
      return sanitizeValue({
        found: true,
        node: summarizeNode(detail.node),
        dependencyCount: detail.dependencies.length,
        dependentCount: detail.dependents.length,
        dependencies: detail.dependencies.slice(0, MAX_TOOL_ITEMS).map(formatNeighbor),
        dependents: detail.dependents.slice(0, MAX_TOOL_ITEMS).map(formatNeighbor),
      });
    },

    trace_path(args = {}) {
      const fromId = resolveNodeId(String(args.fromId ?? ''));
      const toId = resolveNodeId(String(args.toId ?? ''));
      const maxHops = clampInt(args.maxHops, 1, 12, 6);
      if (!fromId || !toId) {
        return { found: false, error: 'Could not resolve source or target node', path: [], nodes: [], edges: [] };
      }
      if (fromId === toId) {
        return sanitizeValue({
          found: true,
          directed: true,
          hops: 0,
          path: [fromId],
          nodes: [summarizeNode(byId.get(fromId))],
          edges: [],
        });
      }
      const directedHit = bfsPath(fromId, toId, maxHops, false);
      const hit = directedHit ?? bfsPath(fromId, toId, maxHops, true);
      if (!hit) {
        return sanitizeValue({
          found: false,
          fromId,
          toId,
          maxHops,
          path: [],
          nodes: [summarizeNode(byId.get(fromId)), summarizeNode(byId.get(toId))].filter(Boolean),
          edges: [],
        });
      }
      return sanitizeValue({
        found: true,
        directed: Boolean(directedHit),
        hops: hit.pathEdges.length,
        path: hit.pathIds.filter(id => byId.has(id)),
        nodes: hit.pathIds.map(id => summarizeNode(byId.get(id))).filter(Boolean),
        edges: hit.pathEdges,
      });
    },

    get_impact(args = {}) {
      const symbolInput = String(args.symbol ?? '').trim();
      const resolvedId = byId.has(symbolInput) ? symbolInput : resolveNodeId(symbolInput);
      if (!resolvedId) {
        return { found: false, error: `Symbol "${symbolInput}" not found`, results: [] };
      }
      let opts;
      try {
        opts = normalizeImpactOptions({
          depth: args.depth ?? 4,
          edges: args.edges,
          tests: args.tests,
          scope: args.scope,
        });
      } catch (err) {
        return { found: false, error: err.message, results: [] };
      }
      try {
        const allResults = impact(graph, resolvedId, opts);
        const sliced = allResults.slice(0, MAX_TOOL_ITEMS);
        // How the blast radius spreads over the applications of the repository.
        const perApplication = new Map();
        for (const result of allResults) {
          if (result.application) perApplication.set(result.application, (perApplication.get(result.application) ?? 0) + 1);
        }
        const applications = [...perApplication]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 12)
          .map(([id, count]) => ({ id, name: byId.get(id)?.name ?? id, count }));
        return sanitizeValue({
          found: true,
          symbol: resolvedId,
          target: summarizeNode(byId.get(resolvedId)),
          scope: opts.scope,
          total: allResults.length,
          count: sliced.length,
          crossService: allResults.some(r => r.crossService),
          applications,
          results: sliced.map(r => ({
            ...summarizeNode(r.node),
            hops: r.hops,
            direct: r.direct,
            confidence: r.confidence,
            isTest: r.isTest,
            context: r.context,
            application: r.application,
            crossService: r.crossService,
            path: r.path.filter(id => byId.has(id)),
          })),
        });
      } catch (err) {
        return { found: false, error: err.message, results: [] };
      }
    },

    find_routes(args = {}) {
      const methodFilter = typeof args.method === 'string' ? args.method.trim().toUpperCase() : '';
      const prefixFilter = typeof args.pathPrefix === 'string' ? args.pathPrefix.trim().toLowerCase() : '';
      const matched = nodes.filter((n) => {
        if (!ROUTE_NODE_TYPES.has(canonicalLabel(n.type))) return false;
        const m = String(n.method ?? '').toUpperCase();
        const nameUpper = String(n.name ?? '').toUpperCase();
        if (methodFilter && m !== methodFilter && !nameUpper.startsWith(`${methodFilter} `)) return false;
        const p = String(n.path ?? n.name ?? '').toLowerCase();
        if (prefixFilter && !p.includes(prefixFilter)) return false;
        return true;
      });
      matched.sort((a, b) => String(a.path ?? a.name ?? a.id).localeCompare(String(b.path ?? b.name ?? b.id)));
      const sliced = matched.slice(0, MAX_TOOL_ITEMS).map((route) => {
        const handlers = (outgoing.get(route.id) ?? [])
          .filter(e => canonicalLabel(e.label) === 'handles' && byId.has(e.target))
          .slice(0, 3)
          .map(e => summarizeNode(byId.get(e.target)));
        const callers = (incoming.get(route.id) ?? [])
          .filter(e => ['fetches', 'submits_to', 'requests'].includes(canonicalLabel(e.label)) && byId.has(e.source))
          .slice(0, 3)
          .map(e => summarizeNode(byId.get(e.source)));
        return { ...summarizeNode(route), handlers, callers };
      });
      return sanitizeValue({ total: matched.length, count: sliced.length, routes: sliced });
    },

    find_database_access(args = {}) {
      const tableFilter = typeof args.table === 'string' ? args.table.trim().toLowerCase() : '';
      const matchedTables = nodes.filter((n) => {
        if (!DATA_NODE_TYPES.has(canonicalLabel(n.type))) return false;
        if (!tableFilter) return true;
        const hay = `${n.name ?? ''} ${n.id ?? ''} ${n.file ?? ''}`.toLowerCase();
        return hay.includes(tableFilter);
      });
      matchedTables.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const matchedIds = new Set(matchedTables.map(n => n.id));

      const accesses = [];
      for (const e of edges) {
        const label = canonicalLabel(e.label);
        if (!DATA_EDGE_LABELS.has(label)) continue;
        if (!byId.has(e.source) || !byId.has(e.target)) continue;
        if (tableFilter && !matchedIds.has(e.target) && !matchedIds.has(e.source)) continue;
        accesses.push({
          label: e.label,
          provenance: e.provenance,
          source: summarizeNode(byId.get(e.source)),
          target: summarizeNode(byId.get(e.target)),
          file: e.file ?? null,
          line: e.line ?? null,
        });
      }
      return sanitizeValue({
        totalTables: matchedTables.length,
        totalAccesses: accesses.length,
        tables: matchedTables.slice(0, MAX_TOOL_ITEMS).map(summarizeNode),
        accesses: accesses.slice(0, MAX_TOOL_ITEMS),
      });
    },

    find_package_usage(args = {}) {
      const pkgFilter = typeof args.packageName === 'string' ? args.packageName.trim().toLowerCase() : '';
      const packages = nodes.filter((n) => {
        if (!PKG_NODE_TYPES.has(canonicalLabel(n.type))) return false;
        if (!pkgFilter) return true;
        return `${n.name ?? ''} ${n.id ?? ''}`.toLowerCase().includes(pkgFilter);
      });
      packages.sort((a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
      const pkgIds = new Set(packages.map(p => p.id));

      const usages = [];
      for (const e of edges) {
        const label = canonicalLabel(e.label);
        if (!PKG_EDGE_LABELS.has(label)) continue;
        if (!byId.has(e.source) || !byId.has(e.target)) continue;
        const tgt = byId.get(e.target);
        const isPkgTarget = pkgIds.has(tgt.id) || (!pkgFilter && PKG_NODE_TYPES.has(canonicalLabel(tgt.type)));
        if (!isPkgTarget) continue;
        usages.push({
          label: e.label,
          package: summarizeNode(tgt),
          usedBy: summarizeNode(byId.get(e.source)),
        });
      }
      return sanitizeValue({
        totalPackages: packages.length,
        totalUsages: usages.length,
        packages: packages.slice(0, MAX_TOOL_ITEMS).map(summarizeNode),
        usages: usages.slice(0, MAX_TOOL_ITEMS),
      });
    },

    find_related_tests(args = {}) {
      const symbolInput = typeof args.symbol === 'string' ? args.symbol.trim() : '';
      if (!symbolInput) {
        const allTests = nodes.filter(isTestNode).sort((a, b) => String(a.id).localeCompare(String(b.id)));
        return sanitizeValue({
          symbol: null,
          total: allTests.length,
          count: Math.min(allTests.length, MAX_TOOL_ITEMS),
          tests: allTests.slice(0, MAX_TOOL_ITEMS).map(summarizeNode),
        });
      }
      const resolvedId = byId.has(symbolInput) ? symbolInput : resolveNodeId(symbolInput);
      const foundMap = new Map();
      if (resolvedId) {
        try {
          for (const hit of impact(graph, resolvedId, { onlyTests: true, maxDepth: 6 })) {
            foundMap.set(hit.node.id, hit.node);
          }
        } catch {}
        for (const e of incoming.get(resolvedId) ?? []) {
          if (['tests', 'mocks', 'uses_fixture'].includes(canonicalLabel(e.label)) && byId.has(e.source)) {
            foundMap.set(e.source, byId.get(e.source));
          }
        }
      }
      const needle = symbolInput.toLowerCase();
      for (const n of nodes) {
        if (!isTestNode(n)) continue;
        const hay = `${n.name ?? ''} ${n.file ?? ''} ${n.id ?? ''}`.toLowerCase();
        if (hay.includes(needle)) foundMap.set(n.id, n);
      }
      const list = [...foundMap.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return sanitizeValue({
        symbol: resolvedId ?? null,
        total: list.length,
        count: Math.min(list.length, MAX_TOOL_ITEMS),
        tests: list.slice(0, MAX_TOOL_ITEMS).map(summarizeNode),
      });
    },

    compare_revisions(args = {}) {
      const toRev = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : 'WORKTREE';
      let fromRev = typeof args.from === 'string' && args.from.trim() ? args.from.trim() : '';
      if (!fromRev) {
        const revs = listRevisions();
        const candidate = revs.find(r => r !== toRev);
        if (candidate) fromRev = candidate;
      }
      if (!fromRev) return { error: 'No baseline revision available for comparison' };
      const before = loadRevision(fromRev);
      const after = loadRevision(toRev);
      if (!before) return { error: `Revision "${fromRev}" not found` };
      if (!after) return { error: `Revision "${toRev}" not found` };
      const diff = diffGraphs(before, after, { limit: MAX_TOOL_ITEMS });
      return sanitizeValue({
        from: fromRev,
        to: toRev,
        summary: diff.summary,
        addedNodes: diff.addedNodes.map(summarizeNode),
        removedNodes: diff.removedNodes.map(summarizeNode),
        changedNodes: diff.changedNodes.map(c => ({
          id: c.id,
          changes: c.changes,
          node: summarizeNode(c.node),
        })),
        renamedNodes: (diff.renamedNodes ?? []).slice(0, MAX_TOOL_ITEMS),
        addedEdges: diff.addedEdges.slice(0, MAX_TOOL_ITEMS),
        removedEdges: diff.removedEdges.slice(0, MAX_TOOL_ITEMS),
      });
    },
  };

  return { executors, byId, resolveNodeId, summarizeNode };
}

const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'search_nodes',
      description: 'Search graph nodes by keyword and optional node type (max 25 results).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          type: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_node',
      description: 'Get metadata for a specific node by exact ID or unique name.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_dependencies',
      description: 'Get outgoing dependencies for a node, optionally filtered by edge label.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, label: { type: 'string' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_dependents',
      description: 'Get incoming dependents for a node, optionally filtered by edge label.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, label: { type: 'string' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_neighborhood',
      description: 'Get direct dependencies and dependents around a node.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trace_path',
      description: 'Find shortest path between two nodes across graph edges via BFS.',
      parameters: {
        type: 'object',
        properties: {
          fromId: { type: 'string' },
          toId: { type: 'string' },
          maxHops: { type: 'integer', minimum: 1, maximum: 12 },
        },
        required: ['fromId', 'toId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_impact',
      description: 'Compute relationship-aware blast radius for a symbol, an endpoint or a whole application. Each result names its owning application and whether the path crosses an application boundary.',
      parameters: {
        type: 'object',
        properties: {
          symbol: { type: 'string' },
          depth: { type: 'integer', minimum: 1, maximum: 10 },
          edges: { type: 'array', items: { type: 'string' } },
          tests: { type: 'boolean' },
          scope: { type: 'string', enum: ['all', 'production'], description: '"production" leaves out test, fixture, mock and script files' },
        },
        required: ['symbol'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_routes',
      description: 'List API/HTTP routes, optionally filtered by HTTP method and path prefix.',
      parameters: {
        type: 'object',
        properties: {
          method: { type: 'string' },
          pathPrefix: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_database_access',
      description: 'Find tables/collections/models and code edges that read, write, query, or migrate them.',
      parameters: {
        type: 'object',
        properties: { table: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_package_usage',
      description: 'Find external or internal package usage across the codebase.',
      parameters: {
        type: 'object',
        properties: { packageName: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_related_tests',
      description: 'Find test suites/cases related to a symbol or list tests in the graph.',
      parameters: {
        type: 'object',
        properties: { symbol: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compare_revisions',
      description: 'Compare two stored graph revisions and summarize architectural changes.',
      parameters: {
        type: 'object',
        properties: { from: { type: 'string' }, to: { type: 'string' } },
      },
    },
  },
];

const VALID_TOOL_NAMES = new Set(TOOL_SCHEMAS.map(t => t.function.name));

function collectFromToolResult(name, result, state) {
  if (!result || typeof result !== 'object') return;
  const pushNode = (n) => {
    if (!n || typeof n.id !== 'string') return;
    if (!state.nodeMap.has(n.id)) state.nodeMap.set(n.id, n);
    state.highlightIds.push(n.id);
  };

  if (result.node) pushNode(result.node);
  if (result.target) pushNode(result.target);
  if (Array.isArray(result.results)) {
    for (const r of result.results) pushNode(r);
  }
  if (Array.isArray(result.dependencies)) {
    for (const d of result.dependencies) pushNode(d.node);
  }
  if (Array.isArray(result.dependents)) {
    for (const d of result.dependents) pushNode(d.node);
  }
  if (Array.isArray(result.routes)) {
    for (const r of result.routes) {
      pushNode(r);
      for (const h of r.handlers ?? []) pushNode(h);
    }
  }
  if (Array.isArray(result.tables)) {
    for (const t of result.tables) pushNode(t);
  }
  if (Array.isArray(result.accesses)) {
    for (const a of result.accesses) {
      pushNode(a.source);
      pushNode(a.target);
    }
  }
  if (Array.isArray(result.packages)) {
    for (const p of result.packages) pushNode(p);
  }
  if (Array.isArray(result.usages)) {
    for (const u of result.usages) {
      pushNode(u.package);
      pushNode(u.usedBy);
    }
  }
  if (Array.isArray(result.tests)) {
    for (const t of result.tests) pushNode(t);
  }
  if (Array.isArray(result.addedNodes)) {
    for (const n of result.addedNodes) pushNode(n);
  }
  if (Array.isArray(result.changedNodes)) {
    for (const c of result.changedNodes) pushNode(c.node);
  }
  if (name === 'trace_path' && Array.isArray(result.path) && result.path.length) {
    state.highlightPath = result.path.slice();
    for (const n of result.nodes ?? []) pushNode(n);
    state.focusNodeId ??= result.path[0];
  }
  if (name === 'get_impact' && Array.isArray(result.results) && result.results[0]?.path?.length && !state.highlightPath.length) {
    state.highlightPath = result.results[0].path.slice();
  }
  if (!state.focusNodeId) {
    if (result.node?.id) state.focusNodeId = result.node.id;
    else if (result.target?.id) state.focusNodeId = result.target.id;
    else if (result.results?.[0]?.id) state.focusNodeId = result.results[0].id;
    else if (result.routes?.[0]?.id) state.focusNodeId = result.routes[0].id;
    else if (result.tables?.[0]?.id) state.focusNodeId = result.tables[0].id;
  }
}

function finalizeAssistantPayload({ configured, mode, answer, toolCalls, state, validIds }) {
  const verifiedNodes = [...state.nodeMap.values()]
    .filter(n => n && typeof n.id === 'string' && validIds.has(n.id))
    .slice(0, MAX_TOOL_ITEMS);
  const verifiedPath = state.highlightPath.filter(id => typeof id === 'string' && validIds.has(id));
  const verifiedHighlightIds = [...new Set([...state.highlightIds, ...verifiedPath])]
    .filter(id => typeof id === 'string' && validIds.has(id))
    .slice(0, MAX_TOOL_ITEMS);
  const verifiedFocusNodeId = (typeof state.focusNodeId === 'string' && validIds.has(state.focusNodeId))
    ? state.focusNodeId
    : (verifiedHighlightIds[0] ?? verifiedNodes[0]?.id ?? null);

  return sanitizeValue({
    configured,
    mode,
    answer: sanitizeString(String(answer ?? '').trim()),
    toolCalls: toolCalls.slice(0, 20),
    nodes: verifiedNodes,
    highlightIds: verifiedHighlightIds,
    highlightPath: verifiedPath,
    focusNodeId: verifiedFocusNodeId,
  });
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'from', 'with', 'by', 'at', 'is', 'are',
  'what', 'which', 'who', 'where', 'how', 'show', 'list', 'find', 'tell', 'me', 'about', 'all', 'does',
  'do', 'can', 'this', 'that', 'between', 'path', 'trace', 'route', 'routes', 'endpoint', 'endpoints',
  'api', 'database', 'db', 'table', 'tables', 'impact', 'blast', 'radius', 'affect', 'affects', 'affected',
  'depend', 'depends', 'dependencies', 'dependent', 'dependents', 'test', 'tests', 'package', 'packages',
  'compare', 'diff', 'changes', 'changed', 'revision', 'revisions', 'node', 'nodes', 'symbol', 'file',
]);

function extractCandidateQuery(question) {
  const cleaned = question
    .replace(/[`'"]/g, ' ')
    .split(/\s+/)
    .map(w => w.replace(/^[^A-Za-z0-9_./:-]+|[^A-Za-z0-9_./:-]+$/g, ''))
    .filter(w => w.length >= 2 && !STOP_WORDS.has(w.toLowerCase()));
  return cleaned.join(' ').trim();
}

function runLocalDeterministicPlanner(question, toolsCtx) {
  const { executors } = toolsCtx;
  const qLower = question.toLowerCase();
  const state = { nodeMap: new Map(), highlightIds: [], highlightPath: [], focusNodeId: null };
  const toolCalls = [];

  const invoke = (name, args) => {
    const result = executors[name](args);
    toolCalls.push({ name, args: sanitizeValue(args), resultCount: result?.count ?? result?.results?.length ?? result?.routes?.length ?? result?.tests?.length ?? result?.tables?.length ?? null });
    collectFromToolResult(name, result, state);
    return result;
  };

  // 1. Path between A and B
  const pathMatch =
    question.match(/(?:path|trace|connect(?:ion)?|flow|route)\s+(?:between|from)\s+`?([^\s`]+)`?\s+(?:and|to)\s+`?([^\s`?]+)`?/i) ||
    question.match(/`?([A-Za-z0-9_./:-]+)`?\s*->\s*`?([A-Za-z0-9_./:-]+)`?/);
  if (pathMatch) {
    const rawA = pathMatch[1].replace(/[.,!?;:]+$/, '');
    const rawB = pathMatch[2].replace(/[.,!?;:]+$/, '');
    const sA = invoke('search_nodes', { query: rawA, limit: 5 });
    const sB = invoke('search_nodes', { query: rawB, limit: 5 });
    const fromId = sA.results?.[0]?.id ?? rawA;
    const toId = sB.results?.[0]?.id ?? rawB;
    const pathRes = invoke('trace_path', { fromId, toId, maxHops: 8 });
    const answer = pathRes.found
      ? `Found a ${pathRes.hops}-hop ${pathRes.directed ? 'directed' : 'undirected'} path: ${pathRes.nodes.map(n => n.name).join(' -> ')}.`
      : `No graph path was found between "${rawA}" and "${rawB}" within 8 hops.`;
    return { answer, toolCalls, state };
  }

  // 2. Revision diff / comparison
  if (/\b(diff|compare|changes?|changed|revision)\b/i.test(qLower)) {
    const diffRes = invoke('compare_revisions', { to: 'WORKTREE' });
    if (diffRes.error) {
      return { answer: diffRes.error, toolCalls, state };
    }
    const s = diffRes.summary;
    const answer = `Comparing ${diffRes.from} -> ${diffRes.to}: +${s.addedNodes}/-${s.removedNodes}/~${s.changedNodes} nodes, +${s.addedEdges}/-${s.removedEdges} edges.`;
    return { answer, toolCalls, state };
  }

  // 3. Impact / blast radius
  if (/\b(impact|blast\s*radius|break|breaks|affects?|affected|dependents?)\b/i.test(qLower)) {
    const candidate = extractCandidateQuery(question);
    const searchRes = candidate ? invoke('search_nodes', { query: candidate, limit: 5 }) : { results: [] };
    const target = searchRes.results?.[0];
    if (target) {
      const impRes = invoke('get_impact', { symbol: target.id, depth: 5 });
      if (impRes.found) {
        const answer = impRes.total
          ? `Changing "${target.name}" (${target.type}) impacts ${impRes.total} graph node(s), including: ${impRes.results.slice(0, 6).map(r => `${r.name} (${r.hops}h)`).join(', ')}.`
          : `No downstream impacted nodes were found for "${target.name}".`;
        return { answer, toolCalls, state };
      }
    }
  }

  // 4. Routes / endpoints
  if (/\b(routes?|endpoints?|apis?|http)\b/i.test(qLower) || /\b(GET|POST|PUT|DELETE|PATCH)\s+\//i.test(question)) {
    const methodHit = question.match(/\b(GET|POST|PUT|DELETE|PATCH)\b/i);
    const prefixHit = question.match(/(\/[A-Za-z0-9_./{}:-]*)/);
    const routeRes = invoke('find_routes', {
      method: methodHit ? methodHit[1].toUpperCase() : undefined,
      pathPrefix: prefixHit ? prefixHit[1] : undefined,
    });
    const answer = routeRes.total
      ? `Found ${routeRes.total} matching route(s): ${routeRes.routes.slice(0, 8).map(r => r.name).join(', ')}.`
      : 'No matching routes were found in the graph.';
    return { answer, toolCalls, state };
  }

  // 5. Database / tables / models
  if (/\b(database|db|tables?|models?|collections?|schemas?|queries|reads?|writes?)\b/i.test(qLower)) {
    const candidate = extractCandidateQuery(question);
    const dbRes = invoke('find_database_access', { table: candidate || undefined });
    const answer = (dbRes.totalTables || dbRes.totalAccesses)
      ? `Found ${dbRes.totalTables} data node(s) and ${dbRes.totalAccesses} database access edge(s)${dbRes.tables.length ? `: ${dbRes.tables.slice(0, 6).map(t => t.name).join(', ')}` : ''}.`
      : 'No database tables or data-access edges matched in the graph.';
    return { answer, toolCalls, state };
  }

  // 6. Related tests
  if (/\b(tests?|specs?|testing)\b/i.test(qLower)) {
    const candidate = extractCandidateQuery(question);
    const testRes = invoke('find_related_tests', { symbol: candidate || undefined });
    const answer = testRes.total
      ? `Found ${testRes.total} related test node(s): ${testRes.tests.slice(0, 6).map(t => t.name).join(', ')}.`
      : 'No matching test suites or test cases were found in the graph.';
    return { answer, toolCalls, state };
  }

  // 7. Packages
  if (/\b(packages?|npm|libraries|library|external)\b/i.test(qLower)) {
    const candidate = extractCandidateQuery(question);
    const pkgRes = invoke('find_package_usage', { packageName: candidate || undefined });
    const answer = pkgRes.totalPackages
      ? `Found ${pkgRes.totalPackages} package(s) with ${pkgRes.totalUsages} usage edge(s): ${pkgRes.packages.slice(0, 6).map(p => p.name).join(', ')}.`
      : 'No matching package dependencies were found in the graph.';
    return { answer, toolCalls, state };
  }

  // 8. Dependencies / neighborhood
  if (/\b(dependenc(?:y|ies)|depends\s+on|neighborhood|neighbors|calls|imports)\b/i.test(qLower)) {
    const candidate = extractCandidateQuery(question);
    const searchRes = candidate ? invoke('search_nodes', { query: candidate, limit: 5 }) : { results: [] };
    if (searchRes.results?.[0]) {
      const nb = invoke('get_neighborhood', { id: searchRes.results[0].id });
      const answer = nb.found
        ? `"${nb.node.name}" (${nb.node.type}) has ${nb.dependencyCount} outgoing dependencies and ${nb.dependentCount} incoming dependents.`
        : `No node matched "${candidate}".`;
      return { answer, toolCalls, state };
    }
  }

  // 9. General symbol/node search fallback
  const searchQuery = extractCandidateQuery(question) || question;
  const searchRes = invoke('search_nodes', { query: searchQuery, limit: 12 });
  if (searchRes.results?.length) {
    const top = searchRes.results[0];
    const nb = invoke('get_neighborhood', { id: top.id });
    const answer = `Found ${searchRes.total} matching graph node(s) for "${question}". Top match: "${top.name}" (${top.type}${top.file ? `, ${top.file}` : ''}) with ${nb.dependencyCount ?? 0} dependencies and ${nb.dependentCount ?? 0} dependents.`;
    return { answer, toolCalls, state };
  }

  return {
    answer: `No graph nodes matched "${question}". Try searching by file name, symbol name, route path, or table name.`,
    toolCalls,
    state,
  };
}

function sanitizeHistory(rawHistory) {
  if (!Array.isArray(rawHistory)) return [];
  const out = [];
  for (const turn of rawHistory) {
    if (!turn || typeof turn !== 'object') continue;
    const role = turn.role === 'assistant' ? 'assistant' : turn.role === 'user' ? 'user' : null;
    if (!role || typeof turn.content !== 'string') continue;
    const content = sanitizeString(turn.content.trim()).slice(0, 2000);
    if (content) out.push({ role, content });
  }
  return out.slice(-MAX_HISTORY_TURNS);
}

function openUrlInBrowser(url) {
  const cmd = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'cmd'
      : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Browser opening is best-effort only.
  }
}

function fallbackHtml(url) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Weavex Explorer</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 48px; background: #0d1117; color: #e6edf3; }
    code { background: #161b22; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Weavex Explorer</h1>
  <p>The API server is running at <code>${url}</code>, but the prebuilt frontend assets were not found in <code>explorer/dist</code>.</p>
  <p>Run <code>npm run build:explorer</code> inside the Weavex package directory to build the Explorer UI.</p>
</body>
</html>`;
}

/**
 * Start the embedded Weavex Explorer HTTP + SSE server bound to loopback (127.0.0.1).
 * Automatically watches the worktree for live updates unless `enableWatch` is false.
 */
export async function startServer({
  root,
  store,
  port = 0,
  host = '127.0.0.1',
  openBrowser = true,
  enableWatch = true,
  staticDir = EXPLORER_DIST,
} = {}) {
  const absRoot = resolve(root);
  const clients = new Set();
  const graphCache = new Map();

  const loadRevision = (revision = 'WORKTREE') => {
    if (revision !== 'WORKTREE' && graphCache.has(revision)) return graphCache.get(revision);
    const graph = store.load(revision);
    if (graph && revision !== 'WORKTREE') graphCache.set(revision, graph);
    return graph;
  };

  const listRevisions = () => (store.listMeta ? store.listMeta().map(r => r.revision) : store.list());

  const initialWorktree = loadRevision('WORKTREE');
  let graphVersion = initialWorktree ? 1 : 0;
  let lastCompleteGraph = initialWorktree ? snapshotGraph(initialWorktree) : null;
  const deltaRing = [];

  let syncStatus = {
    state: initialWorktree ? 'synced' : 'idle',
    updatedAt: new Date().toISOString(),
    phase: 'complete',
    version: graphVersion,
    nodeCount: initialWorktree?.nodes?.length ?? 0,
    edgeCount: initialWorktree?.edges?.length ?? 0,
  };

  const broadcast = (event, payload) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) {
      try { res.write(data); } catch { clients.delete(res); }
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);
      const pathname = reqUrl.pathname;

      // API routes
      if (pathname === '/api/health') {
        const revisions = store.listMeta ? store.listMeta() : store.list().map(r => ({ revision: r }));
        sendJson(res, 200, {
          ok: true,
          root: absRoot,
          version: graphVersion,
          sync: syncStatus,
          revisionCount: revisions.length,
          aiConfigured: Boolean(process.env.WEAVEX_AI_URL && process.env.WEAVEX_AI_MODEL),
        });
        return;
      }

      if (pathname === '/api/schema') {
        sendJson(res, 200, { nodeTypes: NODE_TYPES, edgeTypes: EDGE_TYPES });
        return;
      }

      if (pathname === '/api/revisions') {
        const revisions = store.listMeta ? store.listMeta() : store.list().map(r => ({ revision: r }));
        sendJson(res, 200, { revisions });
        return;
      }

      if (pathname === '/api/graph') {
        const revision = reqUrl.searchParams.get('revision') || 'WORKTREE';
        const graph = loadRevision(revision);
        if (!graph) {
          sendJson(res, 404, { error: `No graph found for revision "${revision}"` });
          return;
        }
        const sinceParam = reqUrl.searchParams.get('sinceVersion');
        if (sinceParam !== null) {
          const sinceVersion = Number(sinceParam);
          if (revision === 'WORKTREE' && Number.isInteger(sinceVersion)) {
            const deltaPayload = composeDeltasSince(deltaRing, sinceVersion, graphVersion, graph, syncStatus.updatedAt);
            if (deltaPayload) {
              sendJson(res, 200, deltaPayload);
              return;
            }
          }
          sendJson(res, 200, {
            mode: 'full',
            ...compactGraph(graph, revision, revision === 'WORKTREE' ? graphVersion : null),
          });
          return;
        }
        sendJson(res, 200, compactGraph(graph, revision, revision === 'WORKTREE' ? graphVersion : null));
        return;
      }

      if (pathname === '/api/node') {
        const id = reqUrl.searchParams.get('id');
        const revision = reqUrl.searchParams.get('revision') || 'WORKTREE';
        if (!id) { sendJson(res, 400, { error: 'Missing id parameter' }); return; }
        const graph = loadRevision(revision);
        if (!graph) { sendJson(res, 404, { error: `No graph found for revision "${revision}"` }); return; }
        const detail = neighborhood(graph, id);
        if (!detail) { sendJson(res, 404, { error: `Node "${id}" not found` }); return; }
        sendJson(res, 200, {
          ...detail,
          nodeMeta: nodeMeta(detail.node.type),
          dependencies: detail.dependencies.map(d => ({ ...d, edgeMeta: edgeMeta(d.edge.label) })),
          dependents: detail.dependents.map(d => ({ ...d, edgeMeta: edgeMeta(d.edge.label) })),
        });
        return;
      }

      if (pathname === '/api/search') {
        const q = (reqUrl.searchParams.get('q') ?? '').trim().toLowerCase();
        const revision = reqUrl.searchParams.get('revision') || 'WORKTREE';
        const limit = clampInt(reqUrl.searchParams.get('limit'), 1, 200, 40);
        const typeFilter = reqUrl.searchParams.get('type');
        const graph = loadRevision(revision);
        if (!graph) { sendJson(res, 404, { error: `No graph found for revision "${revision}"` }); return; }
        const results = [];
        for (const node of graph.nodes ?? []) {
          if (typeFilter && canonicalLabel(node.type) !== canonicalLabel(typeFilter)) continue;
          if (!q) {
            results.push(node);
          } else {
            const hay = `${node.name ?? ''} ${node.id ?? ''} ${node.file ?? ''} ${node.path ?? ''} ${node.type ?? ''}`.toLowerCase();
            if (hay.includes(q)) results.push(node);
          }
          if (results.length >= limit) break;
        }
        sendJson(res, 200, { query: q, count: results.length, results });
        return;
      }

      if (pathname === '/api/impact') {
        const symbol = reqUrl.searchParams.get('symbol');
        const revision = reqUrl.searchParams.get('revision') || 'WORKTREE';
        if (!symbol) { sendJson(res, 400, { error: 'Missing symbol parameter' }); return; }
        let opts;
        try {
          opts = normalizeImpactOptions({
            depth: reqUrl.searchParams.get('depth'),
            edges: reqUrl.searchParams.get('edges'),
            tests: reqUrl.searchParams.get('tests'),
            scope: reqUrl.searchParams.get('scope'),
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        const graph = loadRevision(revision);
        if (!graph) { sendJson(res, 404, { error: `No graph found for revision "${revision}"` }); return; }
        try {
          const results = impact(graph, symbol, opts);
          sendJson(res, 200, {
            symbol,
            revision,
            scope: opts.scope,
            count: results.length,
            results: results.map(r => ({
              id: r.node.id,
              name: r.node.name,
              type: r.node.type,
              file: r.node.file ?? null,
              line: r.node.line ?? null,
              hops: r.hops,
              direct: r.direct,
              confidence: r.confidence,
              isTest: r.isTest,
              context: r.context,
              application: r.application,
              crossService: r.crossService,
              path: r.path,
              relations: r.relations,
            })),
          });
        } catch (err) {
          sendJson(res, 404, { error: err.message });
        }
        return;
      }

      if (pathname === '/api/diff') {
        const fromRev = reqUrl.searchParams.get('from');
        const toRev = reqUrl.searchParams.get('to') || 'WORKTREE';
        if (!fromRev) { sendJson(res, 400, { error: 'Missing from parameter' }); return; }
        const rawLimit = reqUrl.searchParams.get('limit');
        const limit = rawLimit !== null && rawLimit !== '' ? clampInt(rawLimit, 1, 5000, 500) : Infinity;
        const offset = clampInt(reqUrl.searchParams.get('offset'), 0, 100000, 0);
        const before = loadRevision(fromRev);
        const after = loadRevision(toRev);
        if (!before) { sendJson(res, 404, { error: `Revision "${fromRev}" not found` }); return; }
        if (!after) { sendJson(res, 404, { error: `Revision "${toRev}" not found` }); return; }
        const diff = diffGraphs(before, after, { limit, offset });
        sendJson(res, 200, {
          from: fromRev,
          to: toRev,
          limit: Number.isFinite(limit) ? limit : null,
          offset,
          ...diff,
        });
        return;
      }

      if (pathname === '/api/assistant' && req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        const question = sanitizeString(String(body?.question ?? '').trim());
        const revision = String(body?.revision ?? 'WORKTREE');
        const history = sanitizeHistory(body?.history);
        const graph = loadRevision(revision);
        if (!graph) { sendJson(res, 404, { error: 'No graph loaded' }); return; }
        if (!question) { sendJson(res, 400, { error: 'Missing question' }); return; }

        const validIds = new Set((graph.nodes ?? []).map(n => n.id));
        const toolsCtx = createGraphTools(graph, { loadRevision, listRevisions });

        const aiUrl = process.env.WEAVEX_AI_URL;
        const aiModel = process.env.WEAVEX_AI_MODEL;
        const aiConfigured = Boolean(aiUrl && aiModel && URL.canParse(aiUrl));

        if (!aiConfigured) {
          const planned = runLocalDeterministicPlanner(question, toolsCtx);
          sendJson(res, 200, finalizeAssistantPayload({
            configured: false,
            mode: 'local-search',
            answer: planned.answer,
            toolCalls: planned.toolCalls,
            state: planned.state,
            validIds,
          }));
          return;
        }

        const headers = { 'content-type': 'application/json' };
        if (process.env.WEAVEX_AI_KEY) headers.authorization = `Bearer ${process.env.WEAVEX_AI_KEY}`;

        const messages = [
          {
            role: 'system',
            content: [
              'You are Weavex, a graph-grounded codebase architecture assistant.',
              'Answer concisely using ONLY the graph tools and metadata returned by those tools.',
              'Never read or ask for raw source code, and never fabricate symbols, routes, tables, or dependencies.',
              `Graph overview: ${JSON.stringify(sanitizeValue(graph.stats ?? {}))}`,
            ].join(' '),
          },
          ...history,
          { role: 'user', content: question },
        ];

        const state = { nodeMap: new Map(), highlightIds: [], highlightPath: [], focusNodeId: null };
        const toolCalls = [];
        let aiAnswer = null;
        let aiFailed = false;

        try {
          for (let round = 0; round < MAX_ASSISTANT_ROUNDS; round++) {
            const aiResp = await fetch(aiUrl, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                model: aiModel,
                temperature: 0.2,
                max_tokens: 700,
                messages,
                tools: TOOL_SCHEMAS,
                tool_choice: 'auto',
              }),
            });
            if (!aiResp.ok) {
              aiFailed = true;
              break;
            }
            const aiData = await aiResp.json();
            const message = aiData?.choices?.[0]?.message;
            if (!message) {
              aiFailed = true;
              break;
            }

            const calls = Array.isArray(message.tool_calls) ? message.tool_calls.slice(0, 8) : [];
            if (!calls.length) {
              aiAnswer = typeof message.content === 'string' ? message.content.trim() : '';
              break;
            }

            messages.push({
              role: 'assistant',
              content: message.content ?? null,
              tool_calls: calls,
            });

            for (let i = 0; i < calls.length; i++) {
              const tc = calls[i];
              const name = tc?.function?.name;
              const callId = tc?.id || `call_${round}_${i}`;
              if (!VALID_TOOL_NAMES.has(name)) {
                const errPayload = { error: `Unknown tool "${String(name ?? '')}"` };
                toolCalls.push({ name: String(name ?? ''), args: {}, error: errPayload.error });
                messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(errPayload) });
                continue;
              }
              let parsedArgs = {};
              const rawArgs = tc?.function?.arguments;
              if (typeof rawArgs === 'string' && rawArgs.trim()) {
                try {
                  parsedArgs = JSON.parse(rawArgs);
                } catch {
                  const errPayload = { error: 'Invalid JSON tool arguments' };
                  toolCalls.push({ name, args: {}, error: errPayload.error });
                  messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(errPayload) });
                  continue;
                }
              } else if (rawArgs && typeof rawArgs === 'object') {
                parsedArgs = rawArgs;
              }
              if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
                parsedArgs = {};
              }

              const result = toolsCtx.executors[name](parsedArgs);
              toolCalls.push({
                name,
                args: sanitizeValue(parsedArgs),
                resultCount: result?.count ?? result?.results?.length ?? result?.routes?.length ?? result?.tests?.length ?? result?.tables?.length ?? null,
              });
              collectFromToolResult(name, result, state);
              messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(result) });
            }
          }

          // If all rounds spent on tool calls without a final assistant answer, request final synthesis without tools
          if (!aiFailed && aiAnswer === null && toolCalls.length > 0) {
            const finalResp = await fetch(aiUrl, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                model: aiModel,
                temperature: 0.2,
                max_tokens: 700,
                messages,
              }),
            });
            if (finalResp.ok) {
              const finalData = await finalResp.json();
              aiAnswer = typeof finalData?.choices?.[0]?.message?.content === 'string'
                ? finalData.choices[0].message.content.trim()
                : null;
            }
          }
        } catch {
          aiFailed = true;
        }

        if (aiFailed || !aiAnswer) {
          const planned = runLocalDeterministicPlanner(question, toolsCtx);
          sendJson(res, 200, finalizeAssistantPayload({
            configured: true,
            mode: 'local-search',
            answer: planned.answer,
            toolCalls: toolCalls.length ? toolCalls : planned.toolCalls,
            state: state.nodeMap.size ? state : planned.state,
            validIds,
          }));
          return;
        }

        // If AI answered directly without invoking tools, populate verified highlights from local planner
        if (!toolCalls.length) {
          const planned = runLocalDeterministicPlanner(question, toolsCtx);
          sendJson(res, 200, finalizeAssistantPayload({
            configured: true,
            mode: 'ai',
            answer: aiAnswer,
            toolCalls: planned.toolCalls,
            state: planned.state,
            validIds,
          }));
          return;
        }

        sendJson(res, 200, finalizeAssistantPayload({
          configured: true,
          mode: 'ai',
          answer: aiAnswer,
          toolCalls,
          state,
          validIds,
        }));
        return;
      }

      if (pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ root: absRoot, version: graphVersion, sync: syncStatus })}\n\n`);
        clients.add(res);
        res.once('close', () => clients.delete(res));
        return;
      }

      // Static Explorer assets
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Unknown API endpoint' });
        return;
      }

      if (existsSync(staticDir)) {
        const cleanReq = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
        const target = resolve(staticDir, '.' + cleanReq);
        if (target.startsWith(staticDir) && existsSync(target) && statSync(target).isFile()) {
          const ext = extname(target).toLowerCase();
          res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
          res.end(readFileSync(target));
          return;
        }
        // SPA fallback
        const indexHtml = join(staticDir, 'index.html');
        if (existsSync(indexHtml)) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(readFileSync(indexHtml));
          return;
        }
      }

      const url = `http://${host}:${server.address().port}`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fallbackHtml(url));
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: error.message });
      }
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;
  console.log(`Weavex Explorer running at ${url}`);
  console.log(`Repository: ${absRoot}`);
  console.log('Press Ctrl+C to stop.');

  if (openBrowser) openUrlInBrowser(url);

  // Start live filesystem/git watcher using the shared summary-preserving worktree analyzer
  let stopWatcher;
  if (enableWatch) {
    try {
      const analyzeWorktree = createWorktreeAnalyzer({ store, enableEnrich: false });
      stopWatcher = await watch(absRoot, store, analyzeWorktree, (graph) => {
        const phase = graph?.phase ?? 'complete';
        const updatedAt = new Date().toISOString();

        if (phase === 'structural') {
          syncStatus = {
            ...syncStatus,
            state: 'updating',
            phase: 'structural',
            version: graphVersion,
            updatedAt,
            previewNodeCount: graph?.nodes?.length ?? 0,
            previewEdgeCount: graph?.edges?.length ?? 0,
          };
          broadcast('graph-status', {
            revision: 'WORKTREE',
            phase: 'structural',
            state: 'updating',
            version: graphVersion,
            updatedAt,
            nodeCount: graph?.nodes?.length ?? 0,
            edgeCount: graph?.edges?.length ?? 0,
          });
          broadcast('graph-update', {
            revision: 'WORKTREE',
            phase: 'structural',
            version: graphVersion,
            updatedAt,
            nodeCount: graph?.nodes?.length ?? 0,
            edgeCount: graph?.edges?.length ?? 0,
          });
          return;
        }

        if (!lastCompleteGraph) {
          graphVersion = 1;
          lastCompleteGraph = snapshotGraph(graph);
          const initialDelta = computeGraphDelta({ nodes: [], edges: [] }, graph, {
            version: graphVersion,
            baseVersion: 0,
            updatedAt,
          });
          pushDeltaToRing(deltaRing, initialDelta);
          syncStatus = {
            state: 'synced',
            phase: 'complete',
            version: graphVersion,
            updatedAt,
            nodeCount: graph?.nodes?.length ?? 0,
            edgeCount: graph?.edges?.length ?? 0,
          };
          broadcast('graph-delta', initialDelta);
          broadcast('graph-status', {
            revision: 'WORKTREE',
            phase: 'complete',
            state: 'synced',
            version: graphVersion,
            updatedAt,
            nodeCount: syncStatus.nodeCount,
            edgeCount: syncStatus.edgeCount,
          });
          broadcast('graph-update', {
            revision: 'WORKTREE',
            phase: 'complete',
            version: graphVersion,
            updatedAt,
            nodeCount: syncStatus.nodeCount,
            edgeCount: syncStatus.edgeCount,
          });
          return;
        }

        const nextVersion = graphVersion + 1;
        const delta = computeGraphDelta(lastCompleteGraph, graph, {
          version: nextVersion,
          baseVersion: graphVersion,
          updatedAt,
        });
        const hasStructuralDelta =
          delta.addedNodes.length > 0 ||
          delta.updatedNodes.length > 0 ||
          delta.removedNodeIds.length > 0 ||
          delta.addedEdges.length > 0 ||
          delta.removedEdges.length > 0;
        const keyChanged = Boolean(
          graph?.worktreeKey &&
          lastCompleteGraph?.worktreeKey &&
          graph.worktreeKey !== lastCompleteGraph.worktreeKey,
        );

        if (!hasStructuralDelta && !keyChanged) {
          syncStatus = {
            state: 'synced',
            phase: 'complete',
            version: graphVersion,
            updatedAt,
            nodeCount: graph?.nodes?.length ?? 0,
            edgeCount: graph?.edges?.length ?? 0,
          };
          broadcast('graph-status', {
            revision: 'WORKTREE',
            phase: 'complete',
            state: 'synced',
            version: graphVersion,
            updatedAt,
            nodeCount: syncStatus.nodeCount,
            edgeCount: syncStatus.edgeCount,
          });
          return;
        }

        graphVersion = nextVersion;
        lastCompleteGraph = snapshotGraph(graph);
        pushDeltaToRing(deltaRing, delta);
        syncStatus = {
          state: 'synced',
          phase: 'complete',
          version: graphVersion,
          updatedAt,
          nodeCount: graph?.nodes?.length ?? 0,
          edgeCount: graph?.edges?.length ?? 0,
        };
        broadcast('graph-delta', delta);
        broadcast('graph-status', {
          revision: 'WORKTREE',
          phase: 'complete',
          state: 'synced',
          version: graphVersion,
          updatedAt,
          nodeCount: syncStatus.nodeCount,
          edgeCount: syncStatus.edgeCount,
        });
        broadcast('graph-update', {
          revision: 'WORKTREE',
          phase: 'complete',
          version: graphVersion,
          updatedAt,
          nodeCount: syncStatus.nodeCount,
          edgeCount: syncStatus.edgeCount,
        });
      });
    } catch (err) {
      syncStatus = { ...syncStatus, state: 'error', message: err.message, updatedAt: new Date().toISOString() };
      console.error(`weavex: live watch unavailable: ${err.message}`);
    }
  }

  return {
    url,
    port: actualPort,
    host,
    async close() {
      for (const res of clients) {
        try { res.end(); } catch {}
      }
      clients.clear();
      await stopWatcher?.();
      await new Promise((res) => server.close(res));
    },
  };
}
