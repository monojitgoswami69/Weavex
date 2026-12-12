import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze } from './analyze.mjs';
import { watch } from './sync.mjs';
import { impact, neighborhood, normalizeImpactOptions } from './impact.mjs';
import { diffGraphs } from './diff.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';
import { sanitizeGraph } from './sanitize.mjs';
import { canonicalLabel, nodeMeta, edgeMeta, NODE_TYPES, EDGE_TYPES } from './schema.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const EXPLORER_DIST = resolve(HERE, '../explorer/dist');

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
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function compactGraph(graph, revision) {
  if (!graph) return null;
  return {
    revision,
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
  let syncStatus = { state: 'idle', updatedAt: new Date().toISOString(), phase: 'complete' };

  const loadRevision = (revision = 'WORKTREE') => {
    if (revision !== 'WORKTREE' && graphCache.has(revision)) return graphCache.get(revision);
    const graph = store.load(revision);
    if (graph && revision !== 'WORKTREE') graphCache.set(revision, graph);
    return graph;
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
        sendJson(res, 200, compactGraph(graph, revision));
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
        const limit = Math.min(200, Math.max(1, Number(reqUrl.searchParams.get('limit') ?? 40)));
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
        const before = loadRevision(fromRev);
        const after = loadRevision(toRev);
        if (!before) { sendJson(res, 404, { error: `Revision "${fromRev}" not found` }); return; }
        if (!after) { sendJson(res, 404, { error: `Revision "${toRev}" not found` }); return; }
        sendJson(res, 200, { from: fromRev, to: toRev, ...diffGraphs(before, after) });
        return;
      }

      if (pathname === '/api/assistant' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const question = String(body.question ?? '').trim();
        const revision = String(body.revision ?? 'WORKTREE');
        const graph = loadRevision(revision);
        if (!graph) { sendJson(res, 404, { error: 'No graph loaded' }); return; }
        if (!question) { sendJson(res, 400, { error: 'Missing question' }); return; }

        // Graph-grounded context retrieval (never sends source code!)
        const tokens = question.toLowerCase().split(/\W+/).filter(t => t.length >= 2);
        const matchedNodes = (graph.nodes ?? [])
          .map(node => {
            const hay = `${node.name ?? ''} ${node.id ?? ''} ${node.file ?? ''} ${node.type ?? ''} ${node.path ?? ''}`.toLowerCase();
            const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
            return { node, score };
          })
          .filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 12)
          .map(x => x.node);

        const aiUrl = process.env.WEAVEX_AI_URL;
        const aiModel = process.env.WEAVEX_AI_MODEL;
        if (!aiUrl || !aiModel || !URL.canParse(aiUrl)) {
          sendJson(res, 200, {
            configured: false,
            mode: 'local-search',
            answer: matchedNodes.length
              ? `Found ${matchedNodes.length} matching graph nodes for "${question}". Configure WEAVEX_AI_URL and WEAVEX_AI_MODEL to enable conversational explanations.`
              : `No graph nodes matched "${question}". Try searching by file name, symbol name, route path, or table name.`,
            nodes: matchedNodes.map(n => ({ id: n.id, name: n.name, type: n.type, file: n.file ?? null })),
          });
          return;
        }

        const contextSummary = matchedNodes.map(n => ({
          id: n.id,
          name: n.name,
          type: n.type,
          file: n.file ?? null,
          line: n.line ?? null,
          summary: n.summary ?? null,
          path: n.path ?? null,
        }));
        const headers = { 'content-type': 'application/json' };
        if (process.env.WEAVEX_AI_KEY) headers.authorization = `Bearer ${process.env.WEAVEX_AI_KEY}`;
        const aiResp = await fetch(aiUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: aiModel,
            temperature: 0.2,
            max_tokens: 400,
            messages: [
              { role: 'system', content: 'You are Weavex, a graph-grounded codebase architecture assistant. Answer concisely using ONLY the supplied graph metadata. Do not fabricate symbols or dependencies.' },
              { role: 'user', content: JSON.stringify({ question, stats: graph.stats, matchedNodes: contextSummary }) },
            ],
          }),
        });
        if (!aiResp.ok) {
          sendJson(res, 502, { error: `AI endpoint returned ${aiResp.status}` });
          return;
        }
        const aiData = await aiResp.json();
        const answer = aiData?.choices?.[0]?.message?.content ?? 'No response from AI model.';
        sendJson(res, 200, {
          configured: true,
          mode: 'ai',
          answer: String(answer).trim(),
          nodes: matchedNodes.map(n => ({ id: n.id, name: n.name, type: n.type, file: n.file ?? null })),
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
        res.write(`event: connected\ndata: ${JSON.stringify({ root: absRoot, sync: syncStatus })}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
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
        syncStatus = {
          state: graph.phase === 'structural' ? 'updating' : 'synced',
          phase: graph.phase ?? 'complete',
          updatedAt: new Date().toISOString(),
          nodeCount: graph.nodes?.length ?? 0,
          edgeCount: graph.edges?.length ?? 0,
        };
        broadcast('graph-update', {
          revision: 'WORKTREE',
          phase: graph.phase ?? 'complete',
          updatedAt: syncStatus.updatedAt,
          nodeCount: syncStatus.nodeCount,
          edgeCount: syncStatus.edgeCount,
        });
      });
    } catch (err) {
      syncStatus = { state: 'error', message: err.message, updatedAt: new Date().toISOString() };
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
