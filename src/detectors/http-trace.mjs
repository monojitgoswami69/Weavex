import path from 'node:path';
import ts from 'typescript';
import { programFor } from '../typescript.mjs';
import { normalizeRoutePath, joinRoutePaths } from './backend.mjs';

const clean = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const AXIOS_METHODS = new Map([
  ['get', 'GET'], ['post', 'POST'], ['put', 'PUT'],
  ['patch', 'PATCH'], ['delete', 'DELETE'], ['head', 'HEAD'], ['options', 'OPTIONS'],
]);

/** Convert a normalized path pattern with params (`:id`, `[id]`, `{id}`, `${expr}`) to regex segments. */
function pathSegments(p) {
  return normalizeRoutePath(p).split('/').filter(Boolean);
}

function isParamSegment(seg) {
  return (
    seg.startsWith(':') ||
    seg === '*' ||
    seg === '${}' ||
    /^\[.*\]$/.test(seg) ||
    /^\{.*\}$/.test(seg) ||
    /^<.*>$/.test(seg) ||
    seg.includes('${')
  );
}

/**
 * Match a client request path (may contain `${}` placeholders) against a server route pattern.
 * Returns { score, exact } or null if no match.
 */
function matchRoutePath(clientPath, serverPath) {
  const cSegs = pathSegments(clientPath);
  const sSegs = pathSegments(serverPath);
  // Catch-all route support
  if (sSegs.length && /^\[\.\.\.[^\]]+\]$/.test(sSegs.at(-1))) {
    const fixed = sSegs.slice(0, -1);
    if (cSegs.length < fixed.length) return null;
    for (let i = 0; i < fixed.length; i++) {
      if (!isParamSegment(fixed[i]) && !isParamSegment(cSegs[i]) && fixed[i] !== cSegs[i]) return null;
    }
    return { score: fixed.length, exact: false };
  }
  if (cSegs.length !== sSegs.length) return null;
  let score = 0;
  let exact = true;
  for (let i = 0; i < sSegs.length; i++) {
    const c = cSegs[i];
    const s = sSegs[i];
    if (c === s && !isParamSegment(s)) {
      score += 2;
    } else if (isParamSegment(s) || isParamSegment(c)) {
      exact = false;
      score += 1;
    } else {
      return null;
    }
  }
  return { score, exact };
}

function extractTemplatePath(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      out += '${}' + span.literal.text;
    }
    return out;
  }
  return null;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Cross-file frontend-to-backend request tracing.
 * Detects `fetch()`, `axios.*()`, configured axios instances, template literals,
 * dynamic path params, and Python `requests.*` / `httpx.*` calls.
 * Links confidently matched requests to backend `route` nodes; leaves ambiguous
 * or unmatched internal requests in `graph.unresolved` rather than guessing.
 */
export function detectHttpTraces(files, graph, builder) {
  const counts = { matched: 0, external: 0, ambiguous: 0, unmatched: 0 };
  const input = Object.create(null);
  for (const [f, src] of Object.entries(files ?? {})) input[clean(f)] = String(src);

  // Build index of all backend route nodes (including Express mounted fullPaths!)
  const routeEntries = [];
  for (const node of builder.nodes.values()) {
    if (node.type !== 'route' || !node.path) continue;
    const method = (node.method ?? 'ALL').toUpperCase();
    const paths = [node.path, ...(node.metadata?.fullPaths ?? [])];
    for (const p of paths) {
      routeEntries.push({ node, method, path: normalizeRoutePath(p) });
    }
  }

  // Also collect rewrite rules for indirect matching
  const rewrites = [];
  for (const node of builder.nodes.values()) {
    if (node.type === 'rewrite_rule' && node.metadata?.source && node.metadata?.destination) {
      rewrites.push({
        source: normalizeRoutePath(node.metadata.source),
        destination: node.metadata.destination,
        node,
      });
    }
  }

  const findMatchingRoutes = (method, rawUrl) => {
    let urlPath = rawUrl;
    if (/^https?:\/\//i.test(rawUrl)) {
      try {
        const u = new URL(rawUrl);
        urlPath = u.pathname;
      } catch {
        return { external: true, matches: [] };
      }
    } else if (!rawUrl.startsWith('/') && !rawUrl.startsWith('${}/')) {
      return { external: false, matches: [] };
    }

    const norm = normalizeRoutePath(urlPath);
    const reqMethod = (method || 'GET').toUpperCase();
    const scored = [];
    for (const entry of routeEntries) {
      if (entry.method !== 'ALL' && entry.method !== reqMethod) continue;
      const m = matchRoutePath(norm, entry.path);
      if (m) scored.push({ node: entry.node, ...m, routeMethod: entry.method });
    }
    if (!scored.length) return { external: /^https?:\/\//i.test(rawUrl), matches: [] };
    scored.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || b.score - a.score);
    const bestScore = scored[0].score;
    const bestExact = scored[0].exact;
    const top = scored.filter(s => s.score === bestScore && s.exact === bestExact);
    const uniqueNodes = [...new Map(top.map(t => [t.node.id, t.node])).values()];
    return { external: false, matches: uniqueNodes };
  };

  // Enclosing function lookup for attributing HTTP calls to the right symbol
  const findOwner = (file, line) => {
    const fns = builder.nodesInFile(file).filter(n => n.type === 'function' && n.line <= line && (n.endLine ?? n.line) >= line);
    if (!fns.length) return `file:${file}`;
    fns.sort((a, b) => ((a.endLine ?? a.line) - a.line) - ((b.endLine ?? b.line) - b.line));
    return fns[0].id;
  };

  const emitRequest = (file, line, method, rawUrl, clientKind, isFrontend) => {
    const owner = findOwner(file, line);
    const { external, matches } = findMatchingRoutes(method, rawUrl);

    if (matches.length === 1) {
      const target = matches[0];
      const edgeLabel = isFrontend ? (method === 'POST' || method === 'PUT' || method === 'PATCH' ? 'submits_to' : 'fetches') : 'requests';
      builder.addEdge({
        source: owner,
        target: target.id,
        label: edgeLabel,
        provenance: rawUrl.includes('${}') ? 'INFERRED' : 'RESOLVED',
        detector: 'http-trace',
        file,
        line,
        metadata: { method, url: rawUrl, client: clientKind },
      });
      counts.matched++;
      return;
    }

    if (matches.length > 1) {
      // Ambiguous: preserve candidate evidence in unresolved instead of guessing!
      builder.addUnresolved({
        kind: 'http-request',
        file,
        line,
        source: owner,
        method,
        url: rawUrl,
        reason: 'ambiguous-route-match',
        candidates: matches.map(m => m.id),
      });
      counts.ambiguous++;
      return;
    }

    if (external) {
      try {
        const origin = new URL(rawUrl.replace(/\$\{\}/g, 'param')).origin;
        if (!/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(origin)) {
          const extId = `external_api:${origin}`;
          builder.addNode({ id: extId, name: origin, type: 'external_api', metadata: { origin } });
          builder.addEdge({
            source: owner,
            target: extId,
            label: 'requests',
            provenance: 'EXTRACTED',
            detector: 'http-trace',
            file,
            line,
            metadata: { method, url: rawUrl, client: clientKind },
          });
          counts.external++;
          return;
        }
      } catch { /* ignore invalid dynamic URL */ }
    }

    if (rawUrl.startsWith('/api/')) {
      builder.addUnresolved({
        kind: 'http-request',
        file,
        line,
        source: owner,
        method,
        url: rawUrl,
        reason: 'no-matching-route',
      });
      counts.unmatched++;
    }
  };

  // 1. JS / TS via shared TypeScript Program
  const cwd = process.cwd();
  const program = programFor(graph);
  if (program) {
    for (const file of Object.keys(input)) {
      if (!JS_EXTS.has(path.posix.extname(file).toLowerCase())) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (!sf) continue;
      const isFrontend = /\.(tsx|jsx)$/.test(file) || /(?:^|\/)(app|pages|components|hooks|client|frontend|src\/app|src\/components)\//i.test(file);

      // Track local axios instances with baseURL: `const api = axios.create({ baseURL: '/api' })`
      const axiosInstances = new Map();
      const collectAxios = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
            ts.isCallExpression(node.initializer) && ts.isPropertyAccessExpression(node.initializer.expression) &&
            node.initializer.expression.name.text === 'create') {
          const receiver = node.initializer.expression.expression.getText(sf);
          if (/axios/i.test(receiver)) {
            let baseUrl = '';
            const arg0 = node.initializer.arguments[0];
            if (arg0 && ts.isObjectLiteralExpression(arg0)) {
              for (const prop of arg0.properties) {
                if (ts.isPropertyAssignment(prop) && prop.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'baseURL') {
                  baseUrl = extractTemplatePath(prop.initializer) ?? '';
                }
              }
            }
            axiosInstances.set(node.name.text, baseUrl);
          }
        }
        ts.forEachChild(node, collectAxios);
      };
      collectAxios(sf);

      const visit = (node) => {
        if (ts.isCallExpression(node)) {
          // fetch(url, { method })
          if (ts.isIdentifier(node.expression) && node.expression.text === 'fetch' && node.arguments.length >= 1) {
            const rawUrl = extractTemplatePath(node.arguments[0]);
            if (rawUrl) {
              let method = 'GET';
              const opts = node.arguments[1];
              if (opts && ts.isObjectLiteralExpression(opts)) {
                for (const prop of opts.properties) {
                  if (ts.isPropertyAssignment(prop) && prop.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'method') {
                    const m = extractTemplatePath(prop.initializer);
                    if (m) method = m.toUpperCase();
                  }
                }
              }
              emitRequest(file, lineOf(sf, node), method, rawUrl, 'fetch', isFrontend);
            }
          }
          // axios.get/post/... or instance.get/post/...
          else if (ts.isPropertyAccessExpression(node.expression) && node.arguments.length >= 1) {
            const mName = node.expression.name.text.toLowerCase();
            const method = AXIOS_METHODS.get(mName);
            const recv = node.expression.expression.getText(sf);
            if (method && (recv === 'axios' || axiosInstances.has(recv))) {
              const rawUrl = extractTemplatePath(node.arguments[0]);
              if (rawUrl) {
                const base = axiosInstances.get(recv) ?? '';
                const combined = base && !/^https?:\/\//i.test(rawUrl)
                  ? joinRoutePaths(base, rawUrl)
                  : rawUrl;
                emitRequest(file, lineOf(sf, node), method, combined, 'axios', isFrontend);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  }

  // 2. Python `requests.*` / `httpx.*` calls (service-to-service / external API)
  for (const [file, source] of Object.entries(input)) {
    if (!file.endsWith('.py')) continue;
    if (!/\b(requests|httpx)\b/.test(source)) continue;
    for (const m of source.matchAll(/\b(?:requests|httpx)\.(get|post|put|patch|delete|head|options)\s*\(\s*f?['"]([^'"]+)['"]/g)) {
      const method = m[1].toUpperCase();
      const rawUrl = m[2].replace(/\{[^}]+\}/g, '${}');
      const line = source.slice(0, m.index).split('\n').length;
      emitRequest(file, line, method, rawUrl, 'python-http', false);
    }
  }

  return counts;
}
