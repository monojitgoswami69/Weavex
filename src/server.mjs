import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHeadReader, watch, treeFiles, headRevision } from './sync.mjs';
import { impact, neighborhood, normalizeImpactOptions } from './impact.mjs';
import { diffGraphs } from './diff.mjs';
import { buildChangeReport, analyzeChangeReport } from './change-intelligence.mjs';
import { detectGitRenames, readCommitMetadata } from './git-guard.mjs';
import { selectAffectedTests } from './test-selector.mjs';
import { readEligibleWorktreeFiles } from './intake.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';
import { sanitizeValue, sanitizeFileFacts, sanitizeSpecifier } from './sanitize.mjs';
import { canonicalLabel, nodeMeta, edgeMeta, NODE_TYPES, EDGE_TYPES } from './schema.mjs';
import { createFormatter } from './term.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const EXPLORER_DIST = resolve(HERE, '../explorer/dist');

// SEC-01: the server binds loopback, but a DNS-rebinding attacker domain can
// resolve to 127.0.0.1 and become same-origin with it. Validate Host (and Origin
// when present) against loopback names so private code intelligence is not
// readable cross-origin. Any port is accepted; only the hostname is constrained.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
function hostnameWithoutPort(value) {
  if (!value) return '';
  const v = String(value).trim().toLowerCase();
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    return end >= 0 ? v.slice(0, end + 1) : v;
  }
  return v.split(':')[0];
}
export function isLoopbackHostHeader(header, extraHost) {
  const h = hostnameWithoutPort(header);
  if (!h) return false;
  return LOOPBACK_HOSTS.has(h) || (extraHost ? h === hostnameWithoutPort(extraHost) : false);
}
export function isLoopbackOriginHeader(origin) {
  if (!origin) return true; // absent Origin (same-origin GET / non-browser client) is fine
  try {
    const u = new URL(origin);
    return LOOPBACK_HOSTS.has(hostnameWithoutPort(u.host));
  } catch {
    return false;
  }
}
const DELTA_RING_LIMIT = 10;
// ST-12: commit-revision graphs are immutable; a small LRU bounds memory.
const GRAPH_CACHE_LIMIT = 8;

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
    analysis: graph.analysis ?? null,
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
  const snapshot = {
    phase: graph.phase ?? 'complete',
    worktreeKey: graph.worktreeKey ?? null,
    analysis: graph.analysis ? structuredClone(graph.analysis) : null,
    stats: graph.stats ? structuredClone(graph.stats) : null,
    unresolvedCount: Array.isArray(graph.unresolved) ? graph.unresolved.length : 0,
    files: graph.files ? structuredClone(graph.files) : {},
    nodes: Array.isArray(graph.nodes) ? graph.nodes.map(n => structuredClone(n)) : [],
    edges: Array.isArray(graph.edges) ? graph.edges.map(e => structuredClone(e)) : [],
  };
  // L-4: carry the structural facts the Python change detectors require. snapshotGraph feeds
  // every live-served report (watch publish, /api/changes cache-miss, SSE). Without these facts
  // the Python detectors silently skip: K-2 un-migrated rename consumers, K-4 deleted-module
  // importers (reads `_pythonMeta` specifically), Python signature diffs and response_model
  // contracts. JS/TS reports are source/edge-based and unaffected. Only ADD sanitized facts;
  // the existing stats/files/nodes/edges shape is unchanged.
  if (graph._fileFacts && typeof graph._fileFacts === 'object') {
    const facts = structuredClone(graph._fileFacts);
    // J-1 targeted walker: redacts only imports[].specifier / js.*.source / py.imports[].module
    // credentials; never id/file/name. In-place + idempotent, so legit specifiers stay identical.
    sanitizeFileFacts(facts);
    snapshot._fileFacts = facts;
  }
  if (graph._pythonMeta && typeof graph._pythonMeta === 'object') {
    const meta = structuredClone(graph._pythonMeta);
    // `_pythonMeta` is non-enumerable (never persisted) and is NOT covered by sanitizeGraph.
    // Its imports[].module entries carry raw module specifiers, so redact them the same way.
    sanitizePythonMetaSpecifiers(meta);
    snapshot._pythonMeta = meta;
  }
  return snapshot;
}

// L-4: targeted specifier redaction for `_pythonMeta` (mirrors sanitizeFileFacts' J-1 contract
// for py.imports[].module). Only module specifiers are sensitive; structural names/params/returns
// must stay byte-identical so the Python detectors keep working. Idempotent, in-place on the clone.
function sanitizePythonMetaSpecifiers(meta) {
  for (const file of Object.keys(meta)) {
    const entry = meta[file];
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.imports)) {
      for (const imp of entry.imports) {
        if (imp && typeof imp.module === 'string') imp.module = sanitizeSpecifier(imp.module);
      }
    }
  }
  return meta;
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
  analysisMode = undefined,
  staticDir = EXPLORER_DIST,
  fmt = undefined,
} = {}) {
  const absRoot = resolve(root);
  const clients = new Set();
  const graphCache = new Map();

  // ST-02: the WORKTREE graph is re-read/parsed/sanitized only when the store
  // stamp actually changes; unchanged requests reuse the parsed object.
  let worktreeCache = { stamp: undefined, graph: null, loaded: false };
  const loadRevision = (revision = 'WORKTREE') => {
    if (revision === 'WORKTREE') {
      const stamp = store.changeStamp?.();
      if (stamp !== undefined && worktreeCache.loaded && worktreeCache.stamp === stamp) {
        return worktreeCache.graph;
      }
      const graph = store.load(revision);
      worktreeCache = { stamp, graph, loaded: true };
      return graph;
    }
    if (graphCache.has(revision)) {
      const graph = graphCache.get(revision);
      graphCache.delete(revision);
      graphCache.set(revision, graph); // LRU touch
      return graph;
    }
    const graph = store.load(revision);
    if (graph) {
      graphCache.set(revision, graph);
      if (graphCache.size > GRAPH_CACHE_LIMIT) {
        graphCache.delete(graphCache.keys().next().value);
      }
    }
    return graph;
  };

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

  const readHead = createHeadReader(absRoot, store);
  let serverClosed = false;
  let headFilesCache = { revision: null, files: null };
  let lastChangeReport = null;
  let changeReportVersion = 0;
  let changeReportSeq = 0;
  let pendingChangeReport = null;

  const getHeadFiles = () => {
    try {
      const head = headRevision(absRoot);
      if (!head || head === 'UNBORN') return {};
      if (headFilesCache.revision === head && headFilesCache.files) return headFilesCache.files;
      const files = treeFiles(absRoot, head);
      headFilesCache = { revision: head, files };
      return files;
    } catch {
      return {};
    }
  };

  const getWorktreeFilesSafe = () => {
    try {
      return readEligibleWorktreeFiles(absRoot);
    } catch {
      return {};
    }
  };

  const getCommitFilesSafe = (rev) => {
    if (!rev) return {};
    if (rev === 'WORKTREE') return getWorktreeFilesSafe();
    if (rev === 'HEAD') return getHeadFiles();
    try {
      return treeFiles(absRoot, rev);
    } catch {
      return {};
    }
  };

  async function computeHeadWorktreeReport(worktreeGraph) {
    if (!worktreeGraph) return null;
    let head = 'UNBORN';
    try {
      head = headRevision(absRoot);
    } catch {
      head = 'UNBORN';
    }
    const beforeGraph = head === 'UNBORN'
      ? { nodes: [], edges: [], files: {}, unresolved: [], diagnostics: [] }
      : (await readHead()) ?? { nodes: [], edges: [], files: {}, unresolved: [], diagnostics: [] };
    const beforeFiles = head === 'UNBORN' ? {} : getHeadFiles();
    const afterFiles = getWorktreeFilesSafe();
    const renames = head === 'UNBORN' ? [] : detectGitRenames(absRoot, head, 'WORKTREE');
    const report = buildChangeReport({
      beforeGraph,
      afterGraph: worktreeGraph,
      beforeFiles,
      afterFiles,
      base: head === 'UNBORN' ? 'UNBORN' : 'HEAD',
      target: 'WORKTREE',
      renames,
    });
    return {
      ...report,
      _headRev: head,
      _worktreeKey: worktreeGraph.worktreeKey ?? null,
    };
  }

  function refreshChangeReport(worktreeGraph) {
    if (!worktreeGraph) return Promise.resolve(null);
    const seq = ++changeReportSeq;
    const expectedKey = worktreeGraph.worktreeKey ?? null;
    pendingChangeReport = computeHeadWorktreeReport(worktreeGraph).then((report) => {
      if (seq === changeReportSeq && report && (!lastCompleteGraph || (lastCompleteGraph.worktreeKey ?? null) === expectedKey)) {
        lastChangeReport = report;
      }
      return seq === changeReportSeq ? report : lastChangeReport;
    });
    return pendingChangeReport;
  }

  if (initialWorktree) {
    refreshChangeReport(initialWorktree).catch(() => {});
  }

  const server = http.createServer(async (req, res) => {
    try {
      // SEC-01: reject DNS-rebinding / cross-origin requests before any data access.
      if (!isLoopbackHostHeader(req.headers.host, host) || !isLoopbackOriginHeader(req.headers.origin)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: Weavex serves loopback only (invalid Host/Origin).');
        return;
      }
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
          analysis: lastCompleteGraph?.analysis ?? null,
          revisionCount: revisions.length,
        });
        return;
      }

      if (pathname === '/api/schema') {
        sendJson(res, 200, { nodeTypes: NODE_TYPES, edgeTypes: EDGE_TYPES });
        return;
      }

      if (pathname === '/api/revisions') {
        const raw = store.listMeta ? store.listMeta() : store.list().map(r => ({ revision: r }));
        const commitShas = raw.map(r => r.revision).filter(r => r && r !== 'WORKTREE');
        const commitMeta = readCommitMetadata(absRoot, commitShas);
        const revisions = raw.map((r) => {
          if (r.revision === 'WORKTREE') return r;
          const meta = commitMeta[r.revision];
          return meta ? { ...r, ...meta } : r;
        });
        sendJson(res, 200, { revisions });
        return;
      }

      if (pathname === '/api/changes') {
        const incomingParam = reqUrl.searchParams.get('incoming') === '1' || reqUrl.searchParams.get('incoming') === 'true';
        if (incomingParam) {
          const transition = store.getMeta?.('last_head_transition') ?? null;
          if (!transition?.previousHead || !transition?.currentHead) {
            sendJson(res, 200, { version: 1, hasTransition: false, transition: null });
            return;
          }
          try {
            const rep = await analyzeChangeReport({
              root: absRoot,
              store,
              base: transition.previousHead,
              target: transition.currentHead,
              analysisMode,
            });
            rep.transition = transition;
            sendJson(res, 200, sanitizeValue(rep));
          } catch (err) {
            sendJson(res, 404, { error: err.message });
          }
          return;
        }
        const baseParam = reqUrl.searchParams.get('base') || 'HEAD';
        const targetParam = reqUrl.searchParams.get('target') || 'WORKTREE';
        if (targetParam === 'INDEX') {
          try {
            const report = await analyzeChangeReport({
              root: absRoot,
              store,
              base: baseParam,
              target: 'INDEX',
              analysisMode,
            });
            sendJson(res, 200, sanitizeValue(report));
          } catch (err) {
            sendJson(res, 400, { error: err.message });
          }
          return;
        }
        if (baseParam === 'HEAD' && targetParam === 'WORKTREE') {
          const current = lastCompleteGraph ?? loadRevision('WORKTREE');
          if (!current) {
            sendJson(res, 404, { error: 'No WORKTREE graph found' });
            return;
          }
          let headNow = 'UNBORN';
          try { headNow = headRevision(absRoot); } catch {}
          const matchesCache = Boolean(
            lastChangeReport &&
            lastChangeReport._headRev === headNow &&
            lastChangeReport._worktreeKey === (current.worktreeKey ?? null),
          );
          const report = matchesCache ? lastChangeReport : (await refreshChangeReport(current));
          const { _worktreeKey, _headRev, ...publicReport } = report ?? {};
          sendJson(res, 200, sanitizeValue(publicReport));
          return;
        }
        const before = baseParam === 'HEAD' ? await readHead() : loadRevision(baseParam);
        const after = targetParam === 'WORKTREE'
          ? (lastCompleteGraph ?? loadRevision('WORKTREE'))
          : loadRevision(targetParam);
        if (before && after) {
          const beforeFiles = getCommitFilesSafe(baseParam);
          const afterFiles = getCommitFilesSafe(targetParam);
          const renames = detectGitRenames(
            absRoot,
            baseParam === 'HEAD' ? headRevision(absRoot) : baseParam,
            targetParam,
          );
          const report = buildChangeReport({
            beforeGraph: before,
            afterGraph: after,
            beforeFiles,
            afterFiles,
            base: baseParam,
            target: targetParam,
            renames,
          });
          sendJson(res, 200, sanitizeValue(report));
          return;
        }
        try {
          const report = await analyzeChangeReport({
            root: absRoot,
            store,
            base: baseParam,
            target: targetParam,
            analysisMode,
          });
          sendJson(res, 200, sanitizeValue(report));
        } catch (err) {
          sendJson(res, 404, { error: err.message });
        }
        return;
      }

      if (pathname === '/api/tests/affected') {
        const baseParam = reqUrl.searchParams.get('base') || 'HEAD';
        const targetParam = reqUrl.searchParams.get('target') || 'WORKTREE';
        const symbolParam = reqUrl.searchParams.get('symbol')?.trim() || '';
        const current = lastCompleteGraph ?? loadRevision('WORKTREE');
        if (symbolParam && current) {
          const sel = selectAffectedTests({
            beforeGraph: baseParam === 'HEAD' ? await readHead() : loadRevision(baseParam),
            afterGraph: current,
            changedNodeIds: [symbolParam],
            changedFiles: [],
            files: getWorktreeFilesSafe(),
          });
          sendJson(res, 200, sanitizeValue({ base: baseParam, target: targetParam, symbol: symbolParam, ...sel }));
          return;
        }
        if (baseParam === 'HEAD' && targetParam === 'WORKTREE' && current) {
          const report = (lastChangeReport && lastChangeReport._worktreeKey === (current.worktreeKey ?? null))
            ? lastChangeReport
            : (await refreshChangeReport(current));
          sendJson(res, 200, sanitizeValue({ base: report?.base ?? 'HEAD', target: 'WORKTREE', ...(report?.affectedTests ?? {}) }));
          return;
        }
        try {
          const report = await analyzeChangeReport({
            root: absRoot,
            store,
            base: baseParam,
            target: targetParam,
            analysisMode,
          });
          sendJson(res, 200, sanitizeValue({ base: report.base, target: report.target, ...(report.affectedTests ?? {}) }));
        } catch (err) {
          sendJson(res, 404, { error: err.message });
        }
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
          if (revision === 'WORKTREE' && Number.isInteger(sinceVersion) && lastCompleteGraph) {
            // ST-13: deltas must describe THIS server's published state. When the
            // DB has moved ahead (another process published a newer worktree),
            // force a full snapshot instead of mixing newer stats into old deltas.
            const dbAhead = Boolean(
              graph.worktreeKey && lastCompleteGraph.worktreeKey &&
              graph.worktreeKey !== lastCompleteGraph.worktreeKey,
            );
            if (!dbAhead) {
              const deltaPayload = composeDeltasSince(deltaRing, sinceVersion, graphVersion, lastCompleteGraph, syncStatus.updatedAt);
              if (deltaPayload) {
                sendJson(res, 200, deltaPayload);
                return;
              }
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

      if (pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        // C-SEC-02: the connected payload must be sanitized like every other report
        // egress (broadcasts, /api/changes, /api/tests). Contract diffs can carry raw
        // RHS source text (e.g. a secret literal) that bypasses store save/load redaction.
        const cleanReport = lastChangeReport ? sanitizeValue((({ _worktreeKey, _headRev, ...r }) => r)(lastChangeReport)) : null;
        res.write(`event: connected\ndata: ${JSON.stringify({ root: absRoot, version: graphVersion, sync: syncStatus, reportVersion: changeReportVersion, changeReport: cleanReport })}\n\n`);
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
        // CW-20: tolerate malformed percent-encoding (fall back to the SPA shell
        // instead of throwing) and require a path separator so a sibling directory
        // whose name merely shares the static-dir prefix cannot be served.
        let cleanReq;
        try {
          cleanReq = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
        } catch {
          cleanReq = '/index.html';
        }
        const target = resolve(staticDir, '.' + cleanReq);
        if (target.startsWith(staticDir + sep) && existsSync(target) && statSync(target).isFile()) {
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
  const out = fmt ?? createFormatter();
  out.print([
    `${out.okBold(`${out.sym.ok} Weavex Explorer ready`)}`,
    '',
    ...out.kv([
      ['URL', out.heading(url)],
      ['Repository', absRoot],
      ['Stop', out.dim('Press Ctrl+C to exit.')],
    ], { indent: 2, minWidth: 11 }),
  ]);

  if (openBrowser) openUrlInBrowser(url);

  function publishGraph(graph) {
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
      const initKey = graph?.worktreeKey ?? null;
      refreshChangeReport(snapshotGraph(graph)).then((report) => {
        if (!report || serverClosed) return;
        if ((lastCompleteGraph?.worktreeKey ?? null) !== initKey) return;
        changeReportVersion += 1;
        const { _worktreeKey, _headRev, ...publicReport } = report;
        broadcast('change-report', {
          revision: 'WORKTREE',
          version: graphVersion,
          reportVersion: changeReportVersion,
          report: sanitizeValue(publicReport),
        });
      }).catch(() => {});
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

    const triggerChangeReportBroadcast = () => {
      const publishedGraphVersion = graphVersion;
      const publishedKey = graph?.worktreeKey ?? null;
      refreshChangeReport(snapshotGraph(graph)).then((report) => {
        if (!report || serverClosed) return;
        if ((lastCompleteGraph?.worktreeKey ?? null) !== publishedKey) return;
        if (publishedKey && report._worktreeKey && report._worktreeKey !== publishedKey) return;
        changeReportVersion += 1;
        const { _worktreeKey, _headRev, ...publicReport } = report;
        broadcast('change-report', {
          revision: 'WORKTREE',
          version: publishedGraphVersion,
          reportVersion: changeReportVersion,
          report: sanitizeValue(publicReport),
        });
      }).catch(() => {});
    };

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
      triggerChangeReportBroadcast();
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
    triggerChangeReportBroadcast();
  }

  // The watcher runs static/semantic structural analysis with zero automatic inference.
  let stopWatcher;
  if (enableWatch) {
    try {
      const analyzeWorktree = createWorktreeAnalyzer({ store, analysisMode });
      stopWatcher = await watch(absRoot, store, analyzeWorktree, publishGraph);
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
      serverClosed = true;
      for (const res of clients) {
        try { res.end(); } catch {}
      }
      clients.clear();
      await stopWatcher?.();
      await new Promise((res) => server.close(res));
    },
  };
}
