import path from 'node:path';
import ts from 'typescript';
import { programFor } from '../typescript.mjs';
import { sanitizeUrl } from '../sanitize.mjs';

const clean = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const HTTP_METHODS = new Map([
  ['get', 'GET'], ['head', 'HEAD'], ['post', 'POST'], ['put', 'PUT'],
  ['patch', 'PATCH'], ['delete', 'DELETE'], ['options', 'OPTIONS'], ['all', 'ALL'],
]);

/** Normalize an HTTP path: collapse duplicate slashes, ensure leading `/`, strip trailing slash (except `/`). */
export function normalizeRoutePath(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  let p = raw.trim().split(/[?#]/)[0];
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

/** Join route prefix and suffix cleanly. */
export function joinRoutePaths(prefix, suffix) {
  const a = String(prefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  const b = String(suffix ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!a && !b) return '/';
  return normalizeRoutePath('/' + [a, b].filter(Boolean).join('/'));
}

function literalString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function extractRouteParams(routePath) {
  const params = [];
  for (const m of routePath.matchAll(/:([A-Za-z_][\w]*)/g)) params.push(m[1]);
  for (const m of routePath.matchAll(/\[(?:\.\.\.)?([A-Za-z_][\w]*)\]/g)) params.push(m[1]);
  for (const m of routePath.matchAll(/<(?:[a-z]+:)?([A-Za-z_][\w]*)>/g)) params.push(m[1]);
  for (const m of routePath.matchAll(/\{([A-Za-z_][\w]*)(?::[^}]+)?\}/g)) params.push(m[1]);
  return [...new Set(params)];
}

function safeOrigin(url) {
  try { return new URL(url).origin; } catch { return null; }
}

/**
 * Match a route/page path against Next.js `middleware.ts` / `proxy.ts` matchers.
 * Handles `/prefix/:path*`, `/prefix/*`, exact paths, negative lookaheads,
 * and ensures unmatched paths like `/api/send-email-v2` are NOT linked.
 */
export function matchesNextMiddleware(routePath, matchers) {
  const cleanPath = normalizeRoutePath(routePath);
  if (!matchers || !matchers.length) return true;
  for (const matcher of matchers) {
    if (typeof matcher !== 'string' || !matcher.trim()) continue;
    // Handle negative lookahead exclusions like '/((?!api|_next/static|_next/image|favicon.ico).*)'
    const negMatch = matcher.match(/^\/?\(\(\?!([^)]+)\)/) ?? matcher.match(/^\(\?!([^)]+)\)/);
    if (negMatch) {
      const excluded = negMatch[1].split('|').map(s => s.trim()).filter(Boolean);
      const stripped = cleanPath.replace(/^\//, '');
      if (excluded.some(prefix => stripped === prefix || stripped.startsWith(prefix + '/') || stripped.startsWith(prefix))) {
        return false;
      }
      return true;
    }

    // Strip regex/Next path-to-regexp suffix (:path*, :slug+, *, (.*))
    const base = matcher
      .replace(/\/:\w+\*?\??$/, '')
      .replace(/\/\*$/, '')
      .replace(/\(\.\*\)$/, '');
    const normBase = normalizeRoutePath(base);
    if (normBase === '/') return true;
    if (cleanPath === normBase || cleanPath.startsWith(normBase + '/')) return true;
  }
  return false;
}

/**
 * Detect backend architecture: Express, Node HTTP, Next.js (App/Pages/middleware/proxy/rewrites),
 * NestJS, FastAPI, Flask, Django/DRF, WebSockets, GraphQL, and webhooks.
 */
export function detectBackend(files, graph, builder) {
  const counts = {
    routers: 0,
    controllers: 0,
    endpoints: 0,
    middleware: 0,
    guards: 0,
    proxies: 0,
    rewrites: 0,
    providers: 0,
    websocketEvents: 0,
    graphqlOperations: 0,
    webhooks: 0,
  };

  const input = Object.create(null);
  for (const [f, src] of Object.entries(files ?? {})) input[clean(f)] = String(src);

  const cwd = process.cwd();
  const program = programFor(graph);
  const checker = program?.getTypeChecker?.();

  const declIndex = new Map();
  for (const node of builder.nodes.values()) {
    if (node.file && node.line != null && (node.type === 'function' || node.type === 'class')) {
      const key = `${clean(node.file)}\0${node.line}\0${node.name}`;
      const list = declIndex.get(key) ?? [];
      list.push(node);
      declIndex.set(key, list);
    }
  }

  const graphNodeForDecl = (decl) => {
    if (!decl?.getSourceFile) return null;
    const sf = decl.getSourceFile();
    const file = clean(path.relative(cwd, sf.fileName));
    if (!Object.hasOwn(input, file)) return null;
    let name = decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name)) ? decl.name.text : null;
    let startNode = decl;
    if ((ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) && ts.isVariableDeclaration(decl.parent)) {
      startNode = decl.parent;
      if (ts.isIdentifier(decl.parent.name)) name = decl.parent.name.text;
    }
    if (ts.isMethodDeclaration(decl) && decl.name) startNode = decl.name;
    if (!name) return null;
    const line = lineOf(sf, startNode);
    return declIndex.get(`${file}\0${line}\0${name}`)?.[0] ?? null;
  };

  const resolveSymbolNode = (expr) => {
    if (!expr || !checker) return null;
    let sym = checker.getSymbolAtLocation(expr);
    if (!sym) return null;
    if (sym.flags & ts.SymbolFlags.Alias) {
      try { sym = checker.getAliasedSymbol(sym); } catch { return null; }
    }
    const decl = sym.valueDeclaration ?? sym.declarations?.find(d =>
      ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) ||
      ts.isArrowFunction(d) || ts.isFunctionExpression(d) || ts.isClassDeclaration(d));
    return graphNodeForDecl(decl);
  };

  // Enrich existing route nodes emitted by frameworks.mjs with normalized path & params
  for (const node of [...builder.nodes.values()]) {
    if (node.type === 'route' && node.path) {
      node.path = normalizeRoutePath(node.path);
      const params = extractRouteParams(node.path);
      node.metadata = { ...(node.metadata ?? {}), ...(params.length ? { params } : {}) };
      if (/webhook/i.test(node.path)) {
        node.tags = [...new Set([...(node.tags ?? []), 'webhook'])];
        counts.webhooks++;
      }
    }
  }

  const mountedPrefixesByFile = new Map();
  let nextBasePath = '';
  const globalPrefixes = [];
  const nextMiddlewareNodes = [];

  if (program) {
    // Pass 1: discover global prefixes (`next.config.*` basePath, Nest `setGlobalPrefix`)
    for (const file of Object.keys(input)) {
      if (!JS_EXTS.has(path.posix.extname(file).toLowerCase())) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (!sf) continue;
      const base = path.posix.basename(file);
      if (/^next\.config\.[cm]?[jt]s$/i.test(base)) {
        const bp = extractNextBasePath(sf);
        if (bp) nextBasePath = bp;
        detectNextConfigRules(sf, file, builder, counts);
      }
      if (/^(?:src\/)?main\.[cm]?[jt]s$/i.test(file)) {
        const gp = extractNestGlobalPrefix(sf);
        if (gp) globalPrefixes.push(gp);
      }
    }

    // Apply Next.js basePath if configured
    if (nextBasePath) {
      for (const node of builder.nodes.values()) {
        if ((node.type === 'route' || node.type === 'page') && node.file && /(?:^|\/)(?:app|pages)\//.test(node.file)) {
          const raw = node.type === 'route' ? node.path : (node.metadata?.routePath ?? node.name);
          if (raw && !raw.startsWith(nextBasePath)) {
            const full = joinRoutePaths(nextBasePath, raw);
            node.metadata = { ...(node.metadata ?? {}), basePath: nextBasePath, fullPaths: [...new Set([...(node.metadata?.fullPaths ?? []), full])] };
          }
        }
      }
    }

    // Pass 2: Express, Node HTTP, NestJS, Next.js middleware/proxy, WS, GraphQL
    for (const file of Object.keys(input)) {
      if (!JS_EXTS.has(path.posix.extname(file).toLowerCase())) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (!sf) continue;
      const base = path.posix.basename(file);

      if (/^(middleware|proxy)\.[cm]?[jt]sx?$/i.test(base) &&
          /(?:^|\/)(?:src\/)?(?:middleware|proxy)\.[cm]?[jt]sx?$/i.test(file)) {
        const isProxy = /^proxy\./i.test(base);
        const id = `${isProxy ? 'proxy' : 'middleware'}:${file}`;
        const matchers = extractNextMatchers(sf);
        builder.addNode({
          id,
          name: isProxy ? 'Next.js Proxy' : 'Next.js Middleware',
          type: isProxy ? 'proxy' : 'middleware',
          file,
          line: 1,
          endLine: Math.max(1, input[file].split('\n').length),
          metadata: { framework: 'nextjs', matchers },
        });
        builder.addEdge({
          source: `file:${file}`,
          target: id,
          label: 'routes',
          provenance: 'EXTRACTED',
          detector: 'backend',
          file,
          line: 1,
        });
        if (isProxy) counts.proxies++;
        else counts.middleware++;
        nextMiddlewareNodes.push({ id, file, matchers });
      }

      detectNodeHttpServer(sf, file, builder, counts, resolveSymbolNode);
      detectExpressArchitecture(sf, file, input, builder, counts, mountedPrefixesByFile, resolveSymbolNode);
      detectNestArchitecture(sf, file, builder, counts, graphNodeForDecl, resolveSymbolNode, globalPrefixes);
      detectWebSockets(sf, file, builder, counts);
      detectGraphQL(sf, file, builder, counts);
    }

    // Reconcile Next.js middleware/proxy interceptions across BOTH routes AND pages!
    for (const mw of nextMiddlewareNodes) {
      for (const node of builder.nodes.values()) {
        let nodePath = null;
        if (node.type === 'route' && node.path) nodePath = node.path;
        else if (node.type === 'page') nodePath = String(node.metadata?.routePath ?? node.name ?? '');
        if (!nodePath) continue;

        if (matchesNextMiddleware(nodePath, mw.matchers)) {
          builder.addEdge({
            source: mw.id,
            target: node.id,
            label: 'intercepts',
            provenance: mw.matchers.length ? 'RESOLVED' : 'INFERRED',
            detector: 'backend',
            file: mw.file,
            line: 1,
            metadata: { scope: mw.matchers.length ? mw.matchers : ['/*'], matchedPath: nodePath },
          });
        }
      }
    }

    // Reconcile Express mounted router prefixes
    for (const [targetFile, prefixes] of mountedPrefixesByFile.entries()) {
      const fileRoutes = builder.nodesInFile(targetFile).filter(n => n.type === 'route' && n.path);
      for (const prefix of prefixes) {
        if (!prefix || prefix === '/') continue;
        for (const route of fileRoutes) {
          if (route.path.startsWith(prefix)) continue;
          const fullPath = joinRoutePaths(prefix, route.path);
          route.metadata = {
            ...(route.metadata ?? {}),
            mountPrefixes: [...new Set([...(route.metadata?.mountPrefixes ?? []), prefix])],
            fullPaths: [...new Set([...(route.metadata?.fullPaths ?? []), fullPath])],
            params: extractRouteParams(fullPath),
          };
        }
      }
    }
  }

  // 8. Python backend endpoints via AST-extracted metadata: FastAPI, Flask, Django, DRF
  detectPythonBackend(input, graph, builder, counts);

  return counts;
}

function extractNextMatchers(sf) {
  const matchers = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'config' &&
        node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'matcher') {
          const single = literalString(prop.initializer);
          if (single) matchers.push(single);
          else if (ts.isArrayLiteralExpression(prop.initializer)) {
            for (const el of prop.initializer.elements) {
              const s = literalString(el);
              if (s) matchers.push(s);
              else if (ts.isObjectLiteralExpression(el)) {
                for (const sub of el.properties) {
                  if (ts.isPropertyAssignment(sub) && sub.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'source') {
                    const srcStr = literalString(sub.initializer);
                    if (srcStr) matchers.push(srcStr);
                  }
                }
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return matchers;
}

function extractNextBasePath(sf) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isPropertyAssignment(node) && node.name.getText(sf).replace(/^['"]|['"]$/g, '') === 'basePath') {
      const val = literalString(node.initializer);
      if (val) found = normalizeRoutePath(val);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function extractNestGlobalPrefix(sf) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'setGlobalPrefix' && node.arguments.length >= 1) {
      const val = literalString(node.arguments[0]);
      if (val) found = normalizeRoutePath(val);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function detectNextConfigRules(sf, file, builder, counts) {
  const visit = (node) => {
    if ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node)) && node.name) {
      const name = node.name.getText(sf).replace(/^['"]|['"]$/g, '');
      if (name === 'rewrites' || name === 'redirects') {
        const edgeLabel = name === 'rewrites' ? 'rewrites_to' : 'redirects_to';
        const scanReturns = (inner) => {
          if (ts.isObjectLiteralExpression(inner)) {
            let source = null;
            let destination = null;
            for (const prop of inner.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
              if (key === 'source') source = literalString(prop.initializer);
              if (key === 'destination') destination = literalString(prop.initializer);
            }
            if (source && destination) {
              const line = lineOf(sf, inner);
              const safeDest = sanitizeUrl(destination);
              const id = `rewrite:${file}:${name}:${encodeURIComponent(source)}`;
              builder.addNode({
                id,
                name: `${name === 'rewrites' ? 'REWRITE' : 'REDIRECT'} ${source} -> ${safeDest}`,
                type: 'rewrite_rule',
                file,
                line,
                endLine: line,
                metadata: { kind: name, source, destination: safeDest, framework: 'nextjs' },
              });
              builder.addEdge({
                source: `file:${file}`,
                target: id,
                label: 'routes',
                provenance: 'EXTRACTED',
                detector: 'backend',
                file,
                line,
              });
              if (/^https?:\/\//i.test(destination)) {
                const origin = safeOrigin(destination);
                if (origin) {
                  const extId = `external_api:${origin}`;
                  builder.addNode({ id: extId, name: origin, type: 'external_api', metadata: { origin } });
                  builder.addEdge({
                    source: id,
                    target: extId,
                    label: edgeLabel,
                    provenance: 'EXTRACTED',
                    detector: 'backend',
                    file,
                    line,
                  });
                }
              }
              counts.rewrites++;
            }
          }
          ts.forEachChild(inner, scanReturns);
        };
        scanReturns(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function detectNodeHttpServer(sf, file, builder, counts, resolveSymbolNode) {
  const importsHttp = sf.statements.some(st =>
    ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) &&
    ['http', 'https', 'node:http', 'node:https'].includes(st.moduleSpecifier.text)) ||
    /require\(['"](?:node:)?https?['"]\)/.test(sf.text);
  if (!importsHttp) return;

  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'createServer' && node.arguments.length >= 1) {
      const line = lineOf(sf, node);
      const id = `router:${file}:httpServer:${line}`;
      builder.addNode({
        id,
        name: 'HTTP Server',
        type: 'router',
        file,
        line,
        endLine: line,
        metadata: { framework: 'node:http' },
      });
      builder.addEdge({
        source: `file:${file}`,
        target: id,
        label: 'exposes',
        provenance: 'EXTRACTED',
        detector: 'backend',
        file,
        line,
      });
      counts.routers++;
      const handler = node.arguments[0];
      const target = ts.isIdentifier(handler) ? resolveSymbolNode(handler) : null;
      if (target) {
        builder.addEdge({
          source: id,
          target: target.id,
          label: 'handles',
          provenance: 'RESOLVED',
          detector: 'backend',
          file,
          line,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function detectExpressArchitecture(sf, file, input, builder, counts, mountedPrefixesByFile, resolveSymbolNode) {
  let hasExpress = false;
  const expressNames = new Set();
  const routerFactoryNames = new Set();
  const localImports = new Map();

  const isExpressModuleFile = (targetFile, seen = new Set()) => {
    if (!targetFile || seen.has(targetFile)) return false;
    seen.add(targetFile);
    const src = input[targetFile];
    if (!src) return false;
    if (/\bcreateApplication\b/.test(src) && /\bRouter\b/.test(src)) return true;
    const reexp = src.match(/module\.exports\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/);
    if (reexp && reexp[1].startsWith('.')) {
      return isExpressModuleFile(resolveLocalJsFile(targetFile, reexp[1], input), seen);
    }
    return false;
  };

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const mod = st.moduleSpecifier.text;
      const resolvedLocal = mod.startsWith('.') ? resolveLocalJsFile(file, mod, input) : null;
      if (mod === 'express' || /(?:^|\/)express$/.test(mod) || isExpressModuleFile(resolvedLocal)) {
        hasExpress = true;
        if (st.importClause?.name) expressNames.add(st.importClause.name.text);
        const nb = st.importClause?.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) expressNames.add(nb.name.text);
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if ((el.propertyName ?? el.name).text === 'Router') routerFactoryNames.add(el.name.text);
          }
        }
      } else if (resolvedLocal) {
        if (st.importClause?.name) localImports.set(st.importClause.name.text, resolvedLocal);
        const nb = st.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) localImports.set(el.name.text, resolvedLocal);
        }
      }
    }
    if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) {
        if (!decl.initializer) continue;
        if (ts.isCallExpression(decl.initializer) && ts.isIdentifier(decl.initializer.expression) &&
            decl.initializer.expression.text === 'require' && decl.initializer.arguments.length === 1 &&
            ts.isStringLiteral(decl.initializer.arguments[0])) {
          const mod = decl.initializer.arguments[0].text;
          const resolvedLocal = mod.startsWith('.') ? resolveLocalJsFile(file, mod, input) : null;
          if (mod === 'express' || /(?:^|\/)express(?:\.js)?$/.test(mod) || isExpressModuleFile(resolvedLocal)) {
            hasExpress = true;
            if (ts.isIdentifier(decl.name)) expressNames.add(decl.name.text);
            if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                if ((el.propertyName ?? el.name).text === 'Router' && ts.isIdentifier(el.name)) {
                  routerFactoryNames.add(el.name.text);
                }
              }
            }
          }
          if (resolvedLocal && ts.isIdentifier(decl.name)) {
            localImports.set(decl.name.text, resolvedLocal);
          }
        }
      }
    }
  }

  if (!hasExpress && !expressNames.size && !routerFactoryNames.size) return;

  const expressObjects = new Map();
  const registerRouter = (varName, node, kind) => {
    const line = lineOf(sf, node);
    const id = `router:${file}:${varName}`;
    builder.addNode({
      id,
      name: `${varName} (${kind})`,
      type: 'router',
      file,
      line,
      endLine: line,
      metadata: { framework: 'express', kind },
    });
    builder.addEdge({
      source: `file:${file}`,
      target: id,
      label: 'contains',
      provenance: 'EXTRACTED',
      detector: 'backend',
      file,
      line,
    });
    expressObjects.set(varName, id);
    counts.routers++;
  };

  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const decl of st.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      let init = decl.initializer;
      if (ts.isBinaryExpression(init) && init.operatorToken.kind === ts.SyntaxKind.EqualsToken) init = init.right;
      if (ts.isCallExpression(init)) {
        const callee = init.expression;
        if (ts.isIdentifier(callee) && expressNames.has(callee.text)) {
          registerRouter(decl.name.text, decl, 'Application');
        } else if ((ts.isIdentifier(callee) && routerFactoryNames.has(callee.text)) ||
                   (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Router' &&
                    ts.isIdentifier(callee.expression) && expressNames.has(callee.expression.text))) {
          registerRouter(decl.name.text, decl, 'Router');
        }
      }
    }
  }

  if (!expressObjects.size) return;

  const routeOwners = new Map();
  const collectRouteOwners = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = HTTP_METHODS.get(node.expression.name.text.toLowerCase());
      if (method) {
        let receiver = node.expression.expression;
        let routePath = literalString(node.arguments[0]);
        while (!ts.isIdentifier(receiver) && ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression)) {
          if (receiver.expression.name.text === 'route' && ts.isIdentifier(receiver.expression.expression) && expressObjects.has(receiver.expression.expression.text)) {
            routePath = literalString(receiver.arguments[0]);
            receiver = receiver.expression.expression;
            break;
          }
          receiver = receiver.expression.expression;
        }
        if (ts.isIdentifier(receiver) && expressObjects.has(receiver.text) && routePath?.startsWith('/')) {
          const key = `route:${file}:${method}:${encodeURIComponent(routePath)}`;
          const owners = routeOwners.get(key) ?? new Set();
          owners.add(receiver.text);
          routeOwners.set(key, owners);
        }
      }
    }
    ts.forEachChild(node, collectRouteOwners);
  };
  collectRouteOwners(sf);

  const flattenHandlers = (args) => {
    const out = [];
    for (const arg of args) {
      if (ts.isArrayLiteralExpression(arg)) {
        for (const el of arg.elements) out.push(el);
      } else {
        out.push(arg);
      }
    }
    return out;
  };

  const middlewareOrder = new Map();
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const propName = node.expression.name.text;
      const receiver = node.expression.expression;

      // Handle `app.use(...)` / `router.use(...)`
      if (ts.isIdentifier(receiver) && expressObjects.has(receiver.text) && propName === 'use' && node.arguments.length >= 1) {
        const routerId = expressObjects.get(receiver.text);
        const line = lineOf(sf, node);
        const firstStr = literalString(node.arguments[0]);
        const prefix = firstStr ? normalizeRoutePath(firstStr) : null;
        const rawHandlers = firstStr ? node.arguments.slice(1) : [...node.arguments];
        for (const arg of flattenHandlers(rawHandlers)) {
          const order = (middlewareOrder.get(routerId) ?? 0) + 1;
          middlewareOrder.set(routerId, order);
          const argText = arg.getText(sf);

          if (/createProxyMiddleware|httpProxy/i.test(argText)) {
            const targetMatch = argText.match(/target\s*:\s*['"`](https?:\/\/[^'"`]+)['"`]/);
            const proxyId = `proxy:${file}:${prefix ?? '/'}:${line}`;
            builder.addNode({
              id: proxyId,
              name: `PROXY ${prefix ?? '/'}`,
              type: 'proxy',
              file,
              line,
              endLine: line,
              metadata: { framework: 'express', prefix: prefix ?? '/', target: targetMatch?.[1] ? sanitizeUrl(targetMatch[1]) : null },
            });
            builder.addEdge({ source: routerId, target: proxyId, label: 'mounts', provenance: 'EXTRACTED', detector: 'backend', file, line, metadata: { order } });
            if (targetMatch?.[1]) {
              const origin = safeOrigin(targetMatch[1]);
              if (origin) {
                const extId = `external_api:${origin}`;
                builder.addNode({ id: extId, name: origin, type: 'external_api', metadata: { origin } });
                builder.addEdge({ source: proxyId, target: extId, label: 'forwards_to', provenance: 'EXTRACTED', detector: 'backend', file, line });
              }
            }
            counts.proxies++;
            continue;
          }

          const argName = ts.isIdentifier(arg) ? arg.text : null;
          const mountedFile = argName ? localImports.get(argName) : null;
          if (mountedFile && prefix) {
            const set = mountedPrefixesByFile.get(mountedFile) ?? new Set();
            set.add(prefix);
            mountedPrefixesByFile.set(mountedFile, set);
            builder.addEdge({
              source: routerId,
              target: `file:${mountedFile}`,
              label: 'mounts',
              provenance: 'RESOLVED',
              detector: 'backend',
              file,
              line,
              metadata: { prefix, order },
            });
            continue;
          }

          const targetFn = ts.isIdentifier(arg) ? resolveSymbolNode(arg) :
            ts.isCallExpression(arg) ? resolveSymbolNode(arg.expression) : null;
          const mwName = argName ?? (ts.isCallExpression(arg) ? arg.expression.getText(sf) : 'middleware');
          const isErrorMw = (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && arg.parameters.length === 4;
          const mwId = targetFn?.id ?? `middleware:${file}:${mwName}:${line}`;
          if (!targetFn) {
            builder.addNode({
              id: mwId,
              name: mwName,
              type: 'middleware',
              file,
              line,
              endLine: line,
              metadata: { framework: 'express', scope: prefix ?? '/*', order, errorMiddleware: isErrorMw },
            });
          } else {
            targetFn.metadata = { ...(targetFn.metadata ?? {}), role: 'middleware', scope: prefix ?? '/*', order, errorMiddleware: isErrorMw };
          }
          const isAuth = /auth|jwt|session|protect|guard|verify|requireRole|passport/i.test(mwName);
          builder.addEdge({
            source: mwId,
            target: routerId,
            label: isAuth ? 'protects' : 'intercepts',
            provenance: targetFn ? 'RESOLVED' : 'INFERRED',
            detector: 'backend',
            file,
            line,
            metadata: { prefix: prefix ?? '/*', order },
          });
          counts.middleware++;
        }
      }

      // Handle `app.get(...)` / `router.post(...)` / `app.route('/x').get(...).post(...)`
      const method = HTTP_METHODS.get(propName.toLowerCase());
      if (method) {
        let routerId = ts.isIdentifier(receiver) ? expressObjects.get(receiver.text) : null;
        let ownerName = ts.isIdentifier(receiver) ? receiver.text : null;
        let routePath = literalString(node.arguments[0]);
        let handlerArgs = node.arguments.slice(1);

        // Check chained `router.route('/path').get(h1).post(h2)`
        let routeChain = receiver;
        while (!routerId && ts.isCallExpression(routeChain) && ts.isPropertyAccessExpression(routeChain.expression)) {
          const innerName = routeChain.expression.name.text;
          const innerRecv = routeChain.expression.expression;
          if (innerName === 'route' && ts.isIdentifier(innerRecv) && expressObjects.has(innerRecv.text)) {
            routerId = expressObjects.get(innerRecv.text);
            ownerName = innerRecv.text;
            routePath = literalString(routeChain.arguments[0]);
            handlerArgs = [...node.arguments];
            break;
          }
          routeChain = innerRecv;
        }

        if (routerId && routePath && routePath.startsWith('/')) {
          const normPath = normalizeRoutePath(routePath);
          const line = lineOf(sf, node);
          const baseRouteId = `route:${file}:${method}:${encodeURIComponent(routePath)}`;
          const routeId = routeOwners.get(baseRouteId)?.size > 1 && ownerName
            ? `${baseRouteId}:${encodeURIComponent(ownerName)}`
            : baseRouteId;
          if (!builder.hasNode(routeId)) {
            builder.addNode({
              id: routeId,
              name: `${method} ${normPath}`,
              type: 'route',
              file,
              line,
              endLine: line,
              method,
              path: normPath,
              metadata: { framework: 'express', params: extractRouteParams(normPath) },
            });
            builder.addEdge({ source: `file:${file}`, target: routeId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line });
            counts.endpoints++;
          }
          builder.addEdge({
            source: routerId,
            target: routeId,
            label: 'exposes',
            provenance: 'EXTRACTED',
            detector: 'backend',
            file,
            line,
            metadata: { normalizedPath: normPath },
          });

          // Link ALL handlers, middleware factories, array middleware, AND inline anonymous callbacks!
          const flatHandlers = flattenHandlers(handlerArgs);
          flatHandlers.forEach((handler, idx) => {
            const isFinalHandler = idx === flatHandlers.length - 1;
            const hLine = lineOf(sf, handler);

            if (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) {
              const inlineId = `function:${file}:${method}:${normPath}:${hLine}`;
              const inlineName = `${method} ${normPath} handler`;
              builder.addNode({
                id: inlineId,
                name: inlineName,
                type: 'function',
                file,
                line: hLine,
                endLine: sf.getLineAndCharacterOfPosition(handler.getEnd()).line + 1,
                metadata: { inlineRouteHandler: true, framework: 'express' },
              });
              builder.addEdge({ source: `file:${file}`, target: inlineId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: hLine });
              builder.addEdge({
                source: routeId,
                target: inlineId,
                label: 'handles',
                provenance: 'EXTRACTED',
                detector: 'backend',
                file,
                line: hLine,
              });
              return;
            }

            const resolved = ts.isCallExpression(handler)
              ? resolveSymbolNode(handler.expression)
              : resolveSymbolNode(handler);

            if (resolved) {
              if (!isFinalHandler) {
                const isAuth = /auth|jwt|session|protect|guard|verify|requireRole|passport/i.test(resolved.name);
                builder.addEdge({
                  source: resolved.id,
                  target: routeId,
                  label: isAuth ? 'protects' : 'intercepts',
                  provenance: 'RESOLVED',
                  detector: 'backend',
                  file,
                  line: hLine,
                  metadata: { order: idx + 1 },
                });
              } else {
                builder.addEdge({
                  source: routeId,
                  target: resolved.id,
                  label: 'handles',
                  provenance: 'RESOLVED',
                  detector: 'backend',
                  file,
                  line: hLine,
                });
              }
            }
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function detectNestArchitecture(sf, file, builder, counts, graphNodeForDecl, resolveSymbolNode, globalPrefixes) {
  const nestImports = new Map();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!st.moduleSpecifier.text.startsWith('@nestjs/')) continue;
    const named = st.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        nestImports.set(el.name.text, el.propertyName?.text ?? el.name.text);
      }
    }
  }
  if (!nestImports.size) return;

  for (const st of sf.statements) {
    if (!ts.isClassDeclaration(st) || !st.name) continue;
    const decorators = ts.canHaveDecorators(st) ? ts.getDecorators(st) ?? [] : [];
    const classNode = graphNodeForDecl(st);
    const line = lineOf(sf, st);

    for (const dec of decorators) {
      const expr = dec.expression;
      const callee = ts.isCallExpression(expr) ? expr.expression : expr;
      const rawName = ts.isIdentifier(callee) ? callee.text : null;
      const imported = rawName ? nestImports.get(rawName) : null;

      if (imported === 'Controller') {
        const prefix = ts.isCallExpression(expr) ? literalString(expr.arguments[0]) ?? '' : '';
        const ctrlId = `controller:${file}:${st.name.text}`;
        builder.addNode({
          id: ctrlId,
          name: st.name.text,
          type: 'controller',
          file,
          line,
          endLine: classNode?.endLine ?? line,
          metadata: { framework: 'nestjs', prefix: normalizeRoutePath(prefix), globalPrefixes },
        });
        builder.addEdge({ source: `file:${file}`, target: ctrlId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line });
        if (classNode) classNode.metadata = { ...(classNode.metadata ?? {}), role: 'controller', prefix };
        counts.controllers++;

        for (const guardDec of decorators) {
          const gExpr = guardDec.expression;
          const gCallee = ts.isCallExpression(gExpr) ? gExpr.expression : gExpr;
          const gName = ts.isIdentifier(gCallee) ? nestImports.get(gCallee.text) : null;
          if ((gName === 'UseGuards' || gName === 'UseInterceptors' || gName === 'UsePipes') && ts.isCallExpression(gExpr)) {
            for (const arg of gExpr.arguments) {
              const targetCls = ts.isIdentifier(arg) ? resolveSymbolNode(arg) : null;
              const isGuard = gName === 'UseGuards';
              const gId = targetCls?.id ?? `${isGuard ? 'guard' : 'middleware'}:${file}:${arg.getText(sf)}`;
              if (!targetCls) {
                builder.addNode({
                  id: gId,
                  name: arg.getText(sf),
                  type: isGuard ? 'guard' : 'middleware',
                  file,
                  line: lineOf(sf, guardDec),
                  endLine: lineOf(sf, guardDec),
                  metadata: { framework: 'nestjs', decorator: gName },
                });
              }
              builder.addEdge({
                source: gId,
                target: ctrlId,
                label: isGuard ? 'protects' : 'intercepts',
                provenance: 'EXTRACTED',
                detector: 'backend',
                file,
                line: lineOf(sf, guardDec),
              });
              if (isGuard) counts.guards++;
              else counts.middleware++;
            }
          }
        }
      } else if (imported === 'Injectable') {
        const pId = `provider:${file}:${st.name.text}`;
        builder.addNode({
          id: pId,
          name: st.name.text,
          type: 'dependency_provider',
          file,
          line,
          endLine: classNode?.endLine ?? line,
          metadata: { framework: 'nestjs' },
        });
        counts.providers++;
      } else if (imported === 'Module' && ts.isCallExpression(expr) && expr.arguments[0] && ts.isObjectLiteralExpression(expr.arguments[0])) {
        for (const prop of expr.arguments[0].properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isArrayLiteralExpression(prop.initializer)) continue;
          const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
          if (key === 'controllers' || key === 'providers') {
            for (const el of prop.initializer.elements) {
              const target = ts.isIdentifier(el) ? resolveSymbolNode(el) : null;
              if (target && classNode) {
                builder.addEdge({
                  source: classNode.id,
                  target: target.id,
                  label: key === 'controllers' ? 'routes' : 'injects',
                  provenance: 'RESOLVED',
                  detector: 'backend',
                  file,
                  line: lineOf(sf, el),
                  metadata: { framework: 'nestjs', moduleKey: key },
                });
              }
            }
          }
        }
      }
    }

    // Constructor dependency injection
    for (const member of st.members) {
      if (!ts.isConstructorDeclaration(member)) continue;
      for (const param of member.parameters) {
        if (!param.type || !ts.isTypeReferenceNode(param.type)) continue;
        const typeName = param.type.typeName.getText(sf);
        const ownerId = classNode?.id ?? `file:${file}`;
        const matches = builder.byName.get(typeName)?.filter(n => n.type === 'class' || n.type === 'dependency_provider') ?? [];
        if (matches.length === 1) {
          builder.addEdge({
            source: ownerId,
            target: matches[0].id,
            label: 'injects',
            provenance: 'RESOLVED',
            detector: 'backend',
            file,
            line: lineOf(sf, param),
            metadata: { framework: 'nestjs', param: param.name.getText(sf) },
          });
        }
      }
    }
  }
}

function detectWebSockets(sf, file, builder, counts) {
  const hasWs = /socket\.io|['"]ws['"]|WebSocketGateway|SubscribeMessage/i.test(sf.text);
  if (!hasWs) return;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const m = node.expression.name.text;
      if ((m === 'on' || m === 'emit') && node.arguments.length >= 1) {
        const evName = literalString(node.arguments[0]);
        if (evName && !['connection', 'disconnect', 'error', 'close', 'open', 'message'].includes(evName)) {
          const receiver = node.expression.expression.getText(sf);
          if (/\b(io|socket|ws|server|gateway)\b/i.test(receiver)) {
            const id = `ws_event:${evName}`;
            const line = lineOf(sf, node);
            builder.addNode({
              id,
              name: evName,
              type: 'websocket_event',
              file,
              line,
              endLine: line,
              metadata: { direction: m === 'emit' ? 'emit' : 'listen' },
            });
            builder.addEdge({
              source: `file:${file}`,
              target: id,
              label: m === 'emit' ? 'publishes' : 'subscribes_to',
              provenance: 'INFERRED',
              detector: 'backend',
              file,
              line,
            });
            counts.websocketEvents++;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function detectGraphQL(sf, file, builder, counts) {
  const hasGql = /@apollo|graphql|type-graphql|@nestjs\/graphql/i.test(sf.text);
  if (!hasGql) return;
  for (const st of sf.statements) {
    if (!ts.isClassDeclaration(st)) continue;
    for (const member of st.members) {
      if (!ts.isMethodDeclaration(member) || !member.name) continue;
      const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) ?? [] : [];
      for (const dec of decorators) {
        const expr = dec.expression;
        const callee = ts.isCallExpression(expr) ? expr.expression : expr;
        const name = ts.isIdentifier(callee) ? callee.text : null;
        if (name === 'Query' || name === 'Mutation' || name === 'Subscription') {
          const opName = member.name.getText(sf);
          const line = lineOf(sf, member);
          const id = `graphql:${file}:${name.toLowerCase()}:${opName}:${line}`;
          builder.addNode({
            id,
            name: `${name} ${opName}`,
            type: 'graphql_operation',
            file,
            line,
            endLine: line,
            metadata: { operationType: name.toLowerCase() },
          });
          builder.addEdge({ source: `file:${file}`, target: id, label: 'exposes', provenance: 'EXTRACTED', detector: 'backend', file, line });
          counts.graphqlOperations++;
        }
      }
    }
  }
}

function resolveLocalJsFile(fromFile, specifier, input) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = [
    base,
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].map(ext => `${base}${ext}`),
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].map(ext => path.posix.join(base, `index${ext}`)),
  ];
  return candidates.map(clean).find(c => Object.hasOwn(input, c)) ?? null;
}

/**
 * Python backend detection powered by AST-extracted `graph._pythonMeta`:
 *   - FastAPI: cross-file APIRouter + include_router prefixes, Depends(), response_model
 *   - Flask: cross-file Blueprint + register_blueprint prefixes, add_url_rule, before_request/errorhandler
 *   - Django & DRF: urlpatterns (path/re_path/url/include), namespaces, CBV .as_view(), DefaultRouter/SimpleRouter ViewSets
 */
function detectPythonBackend(input, graph, builder, counts) {
  const metaByFile = graph._pythonMeta ?? {};
  const pyFiles = Object.keys(metaByFile).sort();
  if (!pyFiles.length) return;

  // Build global symbol resolution helpers from AST metadata
  const importsByFile = new Map(); // file -> Map<localName, { targetFile, symbolName }>
  const fnIndex = new Map(); // file -> Map<name, fnMeta>
  const clsIndex = new Map(); // file -> Map<name, clsMeta>

  for (const file of pyFiles) {
    const m = metaByFile[file];
    const fnMap = new Map();
    for (const fn of m.functions ?? []) if (!fn.scope) fnMap.set(fn.name, fn);
    fnIndex.set(file, fnMap);

    const clsMap = new Map();
    for (const cls of m.classes ?? []) if (!cls.scope) clsMap.set(cls.name, cls);
    clsIndex.set(file, clsMap);

    const impMap = new Map();
    for (const imp of m.imports ?? []) {
      if (imp.kind === 'import') {
        for (const n of imp.names ?? []) {
          if (imp.resolvedFile) impMap.set(n.asname ?? n.name.split('.')[0], { targetFile: imp.resolvedFile, symbolName: '*' });
        }
      } else if (imp.kind === 'from') {
        for (const n of imp.names ?? []) {
          const tf = n.resolvedFile ?? imp.resolvedFile;
          if (tf) impMap.set(n.asname ?? n.name, { targetFile: tf, symbolName: n.resolvedFile ? '*' : n.name });
        }
      }
    }
    importsByFile.set(file, impMap);
  }

  const viewBindings = new Map();
  for (const file of pyFiles) {
    for (const assign of metaByFile[file].assignments ?? []) {
      if (assign.target && assign.callName) viewBindings.set(`${file}\0${assign.target}`, assign.callName);
    }
  }

  // Resolve local and re-exported Python symbols, including aliases of as_view() callables.
  const resolvePySymbol = (fromFile, expr, seen = new Set()) => {
    if (!expr || typeof expr !== 'string' || seen.size >= 64 || seen.has(`${fromFile}\0${expr}`)) return null;
    seen.add(`${fromFile}\0${expr}`);
    const cleanExpr = expr.replace(/\.as_view$/, '');
    const parts = cleanExpr.split('.');
    const head = parts[0];

    const aliases = metaByFile[fromFile]?.callableAliases;
    if (parts.length === 1 && aliases && Object.hasOwn(aliases, head)) {
      return resolvePySymbol(fromFile, aliases[head], seen);
    }
    const binding = viewBindings.get(`${fromFile}\0${head}`);
    if (binding && parts.length <= 2) {
      if (binding.endsWith('.as_view')) return resolvePySymbol(fromFile, binding, seen);
      // A constructed object can handle a request through __call__ or a bound method.
      const instance = resolvePySymbol(fromFile, binding, seen);
      const methodName = parts[1] ?? '__call__';
      return resolveInstanceMethod(instance, methodName, seen);
    }

    if (parts.length === 1) {
      const fn = fnIndex.get(fromFile)?.get(head);
      if (fn) return { file: fromFile, nodeId: fn.id, kind: 'function', meta: fn };
      const cls = clsIndex.get(fromFile)?.get(head);
      if (cls) return { file: fromFile, nodeId: cls.id, kind: 'class', meta: cls };
    }

    const imp = importsByFile.get(fromFile)?.get(head);
    if (!imp) return null;
    if (imp.symbolName === '*' && parts.length >= 2) {
      return resolvePySymbol(imp.targetFile, parts.slice(1).join('.'), seen);
    }
    if (parts.length === 1) return resolvePySymbol(imp.targetFile, imp.symbolName, seen);
    return null;
  };

  // Follow unambiguous inheritance only. Multiple bases can require Python's
  // runtime method resolution order and should not be guessed.
  function resolveInstanceMethod(instance, name, seen = new Set()) {
    while (instance?.kind === 'class') {
      const method = instance.meta.methods?.find(m => m.name === name);
      if (method) return { file: instance.file, nodeId: method.id, kind: 'function', meta: method };
      if (instance.meta.bases?.length !== 1) break;
      instance = resolvePySymbol(instance.file, instance.meta.bases[0], seen);
    }
    return null;
  }

  function emitLambda(file, parent, location, framework) {
    const [line, column, endLine] = location;
    const id = `function:${file}:<lambda>@${line}:${column}`;
    builder.addNode({ id, name: '<lambda>', type: 'function', file, line, endLine,
      metadata: { framework, anonymous: true } });
    builder.addEdge({ source: parent, target: id, label: 'contains', provenance: 'EXTRACTED',
      detector: 'backend', file, line });
    return id;
  }

  // Flask registrations may refer to a method as ``self.index`` or to a
  // function local to the factory that calls add_url_rule. Resolve those
  // names relative to the call's lexical scope before falling back to module
  // level/import resolution.
  const resolveFlaskHandler = (file, expr, scope = '') => {
    if (!expr || typeof expr !== 'string') return null;
    const cleanExpr = expr.replace(/\.as_view$/, '');
    const parts = cleanExpr.split('.');
    const name = parts.at(-1);
    const scopes = scope ? scope.split('.') : [];
    const { functions = [], classes = [] } = metaByFile[file];
    if (parts.length === 2 && parts[0] === 'self') {
      while (scopes.length) {
        const classId = `class:${file}:${scopes.join('.')}`;
        const owner = classes.find(cls => cls.id === classId);
        if (owner) {
          const method = owner.methods?.find(fn => fn.name === name);
          return method ? { file, nodeId: method.id, kind: 'function', meta: method } : null;
        }
        scopes.pop();
      }
      return null;
    }
    // Never bind module.handler to an unrelated nested function named handler.
    while (parts.length === 1 && scopes.length) {
      const parent = scopes.join('.');
      const local = functions.find(fn => fn.name === name && fn.scope === parent)
        ?? classes.find(cls => cls.name === name && cls.scope === parent);
      if (local) return { file, nodeId: local.id, meta: local };
      scopes.pop();
    }
    return resolvePySymbol(file, cleanExpr);
  };

  // Track router/blueprint definitions: key `${file}\0${varName}` -> { file, varName, framework, ownPrefix, mountPrefixes: Set, deps: [] }
  const routers = new Map();
  const drfRouters = new Map(); // `${file}\0${varName}` -> [{ prefix, viewSetExpr, line }]

  for (const file of pyFiles) {
    const m = metaByFile[file];
    for (const assign of m.assignments ?? []) {
      const callName = assign.callName ?? '';
      if (callName === 'APIRouter' || callName.endsWith('.APIRouter')) {
        const ownPrefix = typeof assign.kwargs?.prefix === 'string' ? normalizeRoutePath(assign.kwargs.prefix) : '';
        routers.set(`${file}\0${assign.target}`, {
          file, varName: assign.target, framework: 'fastapi', ownPrefix, mountPrefixes: new Set(),
        });
        const rId = `router:${file}:${assign.target}`;
        builder.addNode({ id: rId, name: `${assign.target} (APIRouter)`, type: 'router', file, line: assign.line, metadata: { framework: 'fastapi', prefix: ownPrefix || '/' } });
        builder.addEdge({ source: `file:${file}`, target: rId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
        counts.routers++;
      } else if (callName === 'Blueprint' || callName.endsWith('.Blueprint')) {
        const ownPrefix = typeof assign.kwargs?.url_prefix === 'string' ? normalizeRoutePath(assign.kwargs.url_prefix) : '';
        routers.set(`${file}\0${assign.target}`, {
          file, varName: assign.target, framework: 'flask', ownPrefix, mountPrefixes: new Set(),
        });
        const rId = `router:${file}:${assign.target}`;
        builder.addNode({ id: rId, name: `${assign.target} (Blueprint)`, type: 'router', file, line: assign.line, metadata: { framework: 'flask', prefix: ownPrefix || '/' } });
        builder.addEdge({ source: `file:${file}`, target: rId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
        counts.routers++;
      } else if (callName === 'Flask' || callName.endsWith('.Flask')) {
        // Flask applications own their routes just like FastAPI routers and
        // blueprints do. Keeping the variable name lets two apps in one module
        // expose the same method/path without collapsing their handlers.
        routers.set(`${file}\0${assign.target}`, {
          file, varName: assign.target, framework: 'flask-app', ownPrefix: '', mountPrefixes: new Set(),
        });
        const rId = `router:${file}:${assign.target}`;
        builder.addNode({ id: rId, name: `${assign.target} (Flask)`, type: 'router', file, line: assign.line, metadata: { framework: 'flask', prefix: '/' } });
        builder.addEdge({ source: `file:${file}`, target: rId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
        counts.routers++;
      } else if (/Router$/.test(callName)) {
        drfRouters.set(`${file}\0${assign.target}`, []);
      }
    }
  }

  // Resolve cross-file include_router, register_blueprint, and DRF router.register calls
  const resolveRouterTarget = (fromFile, expr) => {
    if (!expr || typeof expr !== 'string') return null;
    if (routers.has(`${fromFile}\0${expr}`)) return routers.get(`${fromFile}\0${expr}`);
    const parts = expr.split('.');
    const imp = importsByFile.get(fromFile)?.get(parts[0]);
    if (!imp) return null;
    const symName = imp.symbolName === '*' ? parts[1] : imp.symbolName;
    if (symName && routers.has(`${imp.targetFile}\0${symName}`)) return routers.get(`${imp.targetFile}\0${symName}`);
    return null;
  };

  for (const file of pyFiles) {
    const m = metaByFile[file];
    for (const call of m.calls ?? []) {
      if ((call.method === 'include_router' || call.method === 'register_blueprint') && call.args?.[0]) {
        const targetRouter = resolveRouterTarget(file, call.args[0]);
        const mountPrefix = call.method === 'include_router'
          ? (typeof call.kwargs?.prefix === 'string' ? normalizeRoutePath(call.kwargs.prefix) : '')
          : (typeof call.kwargs?.url_prefix === 'string' ? normalizeRoutePath(call.kwargs.url_prefix) : '');
        if (targetRouter) {
          targetRouter.mountPrefixes.add(mountPrefix);
          builder.addEdge({
            source: `file:${file}`,
            target: `router:${targetRouter.file}:${targetRouter.varName}`,
            label: 'mounts',
            provenance: 'RESOLVED',
            detector: 'backend',
            file,
            line: call.line,
            metadata: { prefix: mountPrefix || '/', framework: targetRouter.framework },
          });
        }
      } else if (call.method === 'register' && call.receiver && drfRouters.has(`${file}\0${call.receiver}`) && call.args?.length >= 2) {
        drfRouters.get(`${file}\0${call.receiver}`).push({
          prefix: typeof call.args[0] === 'string' ? call.args[0] : '',
          viewSetExpr: call.args[1],
          line: call.line,
        });
      }
    }
  }

  // FastAPI & Flask decorated functions (AST-backed, gated by web framework evidence!)
  const WEB_PY_MODULES = new Set([
    'fastapi', 'flask', 'starlette', 'quart', 'sanic', 'litestar', 'apiflask', 'bottle',
  ]);
  // Keep the historical route ID when a method/path has one owner. Add the
  // owner only for genuine collisions, so existing unique route IDs remain
  // stable while sibling Flask apps or FastAPI routers stay distinct.
  for (const file of pyFiles) {
    const m = metaByFile[file];
    const registrations = [];
    const owners = new Map();
    const flaskEndpointHandlers = new Map();
    const flaskAliases = m.flaskAliases ?? [];
    const hasWebFrameworkImport = (m.imports ?? []).some(imp => {
      const top = String(imp.module ?? '').split('.')[0].toLowerCase();
      return WEB_PY_MODULES.has(top);
    });
    const hasWebAssignment = (m.assignments ?? []).some(a =>
      /^(?:FastAPI|APIRouter|Flask|Blueprint|Starlette|Quart|Sanic)$/i.test(String(a.callName ?? '').split('.').at(-1)));

    for (const fn of m.functions ?? []) {
      for (const dec of fn.decorators ?? []) {
        const parts = (dec.name ?? '').split('.');
        if (parts.at(-1)?.toLowerCase() === 'endpoint' && typeof dec.args?.[0] === 'string') {
          flaskEndpointHandlers.set(`${fn.scope ?? ''}\0${parts[0]}\0${dec.args[0]}`, fn);
        }
      }
    }

    for (const fn of m.functions ?? []) {
      for (const dec of fn.decorators ?? []) {
        const parts = (dec.name ?? '').split('.');
        if (parts.length < 2) continue;
        const receiver = parts[0];
        const decMethod = parts.at(-1).toLowerCase();
        const routerInfo = routers.get(`${file}\0${receiver}`);
        const hasFramework = hasWebFrameworkImport || hasWebAssignment || Boolean(routerInfo);
        if (!hasFramework) continue;

        // Flask hooks/errorhandlers
        if (decMethod === 'before_request' || decMethod === 'after_request' || decMethod === 'errorhandler') {
          const mwId = fn.id;
          builder.addEdge({
            source: mwId,
            target: `file:${file}`,
            label: 'intercepts',
            provenance: 'EXTRACTED',
            detector: 'backend',
            file,
            line: fn.line,
            metadata: { framework: 'flask', hook: decMethod },
          });
          counts.middleware++;
          continue;
        }

        if (!['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'route', 'api_route'].includes(decMethod)) continue;
        const rawPath = typeof dec.args?.[0] === 'string' ? dec.args[0] : null;
        if (rawPath === null) continue;

        let methods = ['GET'];
        if (decMethod === 'route' || decMethod === 'api_route') {
          if (Array.isArray(dec.kwargs?.methods)) {
            methods = dec.kwargs.methods.filter(x => typeof x === 'string').map(x => x.toUpperCase());
          }
        } else {
          methods = [decMethod.toUpperCase()];
        }

        const basePrefixes = routerInfo
          ? (routerInfo.mountPrefixes.size
            ? [...routerInfo.mountPrefixes].map(mp => joinRoutePaths(mp, routerInfo.ownPrefix))
            : [routerInfo.ownPrefix])
          : [''];

        const framework = routerInfo?.framework === 'flask-app' ? 'flask' : (routerInfo?.framework ?? (decMethod === 'route' ? 'flask' : 'fastapi'));
        const subdomain = framework === 'flask' && typeof dec.kwargs?.subdomain === 'string' ? dec.kwargs.subdomain : '';
        for (const basePrefix of basePrefixes) {
          const fullPath = joinRoutePaths(basePrefix, rawPath);
          for (const method of methods) {
            const pathRouteId = `route:${file}:${method}:${encodeURIComponent(fullPath)}`;
            const baseRouteId = subdomain ? `${pathRouteId}:subdomain:${encodeURIComponent(subdomain)}` : pathRouteId;
            const owner = fn.scope ? `${fn.scope}.${receiver}` : receiver;
            if (!owners.has(baseRouteId)) owners.set(baseRouteId, new Set());
            owners.get(baseRouteId).add(owner);
            registrations.push({ baseRouteId, owner, method, fullPath, fn, framework, subdomain });
          }
        }
      }

      // FastAPI Depends(...) injection on function calls inside signature defaults
      for (const call of m.calls ?? []) {
        if (call.scopeId === fn.id && (call.method === 'Depends' || call.method.endsWith('.Depends')) && call.args?.[0]) {
          const dep = resolvePySymbol(file, call.args[0]);
          if (dep) {
            builder.addEdge({
              source: fn.id,
              target: dep.nodeId,
              label: 'injects',
              provenance: 'RESOLVED',
              detector: 'backend',
              file,
              line: call.line,
              metadata: { framework: 'fastapi' },
            });
          }
        }
      }
    }

    // Flask add_url_rule('/path', view_func=handler, methods=['GET'])
    for (const call of m.calls ?? []) {
      if (call.method === 'add_url_rule' && (hasWebFrameworkImport || hasWebAssignment) && typeof call.args?.[0] === 'string') {
        const fullPath = normalizeRoutePath(call.args[0]);
        const viewExpr = call.viewClass ?? call.kwargs?.view_func ?? call.args?.[2];
        // Flask expects an iterable of method names. A string is a runtime
        // error (and should not create one route per character).
        if (typeof call.kwargs?.methods === 'string') continue;
        const methods = Array.isArray(call.kwargs?.methods)
          ? call.kwargs.methods.filter(x => typeof x === 'string').map(x => x.toUpperCase())
          : ['GET'];
        const receiver = call.receiver ?? 'app';
        const owner = call.scope ? `${call.scope}.${receiver}` : receiver;
        const endpoint = typeof call.kwargs?.endpoint === 'string' ? call.kwargs.endpoint : call.args?.[1];
        const endpointHandler = !call.hasView && typeof endpoint === 'string' ? flaskEndpointHandlers.get(`${call.scope ?? ''}\0${receiver}\0${endpoint}`) : null;
        let handlerExpr = viewExpr;
        if (typeof viewExpr === 'string' && /^[A-Za-z_]\w*$/.test(viewExpr)) {
          const scopeParts = (call.scope ?? '').split('.').filter(Boolean);
          let alias;
          while (!alias) {
            alias = flaskAliases.find(item => item.target === viewExpr && item.line <= call.line && item.scope === scopeParts.join('.'));
            if (!scopeParts.length) break;
            scopeParts.pop();
          }
          if (alias) {
            const override = flaskAliases.find(item => item.target === `${viewExpr}.view_class` && item.scope === alias.scope && item.line <= call.line);
            handlerExpr = override?.expr ?? alias.expr;
          }
        }
        const handler = typeof handlerExpr === 'string' ? resolveFlaskHandler(file, handlerExpr, call.scope ?? '') : null;
        let id = handler?.nodeId ?? endpointHandler?.id;
        if (call.viewLambda) id = emitLambda(file, call.scopeId, call.viewLambda, 'flask');
        const subdomain = typeof call.kwargs?.subdomain === 'string' ? call.kwargs.subdomain : '';
        for (const method of methods) {
          const pathRouteId = `route:${file}:${method}:${encodeURIComponent(fullPath)}`;
          const baseRouteId = subdomain ? `${pathRouteId}:subdomain:${encodeURIComponent(subdomain)}` : pathRouteId;
          if (!owners.has(baseRouteId)) owners.set(baseRouteId, new Set());
          owners.get(baseRouteId).add(owner);
          registrations.push({ baseRouteId, owner, method, fullPath, framework: 'flask',
            fn: { id, name: handler?.meta?.name ?? endpointHandler?.name, line: call.line }, subdomain,
            endpointOnly: !call.hasView && !id && typeof endpoint === 'string' });
        }
      }
    }

    for (const { baseRouteId, owner, method, fullPath, fn, framework, subdomain, endpointOnly } of registrations) {
      const routeId = owners.get(baseRouteId).size > 1
        ? `${baseRouteId}:${encodeURIComponent(owner)}` : baseRouteId;
      builder.addNode({
        id: routeId,
        name: `${method} ${fullPath}`,
        type: 'route',
        file,
        line: fn.line,
        endLine: fn.endLine ?? fn.line,
        method,
        path: fullPath,
        metadata: { framework, owner, params: extractRouteParams(fullPath), ...(fn.name ? { handler: fn.name } : {}), ...(subdomain ? { subdomain } : {}), ...(endpointOnly ? { endpointOnly: true } : {}) },
      });
      builder.addEdge({ source: `file:${file}`, target: routeId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line: fn.line });
      if (fn.id) builder.addEdge({ source: routeId, target: fn.id, label: 'handles', provenance: 'RESOLVED', detector: 'backend', file, line: fn.line });
      counts.endpoints++;
    }
  }

  // Django urlpatterns & recursive include() resolution
  const urlPatternsByFile = new Map();
  for (const file of pyFiles) {
    const m = metaByFile[file];
    const patterns = [];
    for (const assign of m.assignments ?? []) {
      if (assign.target === 'urlpatterns' && Array.isArray(assign.patterns)) {
        patterns.push(...assign.patterns);
      }
    }
    if (patterns.length) urlPatternsByFile.set(file, patterns);
  }

  const resolveDjangoUrlFile = (moduleStr) => {
    if (!moduleStr || typeof moduleStr !== 'string') return null;
    const modPath = moduleStr.replace(/\./g, '/');
    return [`${modPath}.py`, `${modPath}/__init__.py`].find(c => Object.hasOwn(input, c)) ?? null;
  };

  const resolveDjangoMountFile = (file, expr) => {
    if (!expr || typeof expr !== 'string') return null;
    const imp = importsByFile.get(file)?.get(expr.split('.')[0]);
    return imp?.targetFile ?? null;
  };

  const emitDjangoMount = (file, prefix, pat, expr, targetFile = null) => {
    const target = targetFile ? `file:${targetFile}` : `router:${file}:django-mount:${pat.line}:${encodeURIComponent(prefix)}`;
    if (!targetFile) {
      builder.addNode({
        id: target,
        name: expr || 'Django URL mount',
        type: 'router',
        file,
        line: pat.line,
        metadata: { framework: 'django', prefix, mount: expr || null, target: pat.include ?? null },
      });
    }
    builder.addEdge({
      source: `file:${file}`,
      target,
      label: 'mounts',
      provenance: targetFile ? 'RESOLVED' : 'EXTRACTED',
      detector: 'backend',
      file,
      line: pat.line,
      metadata: { prefix, namespace: pat.namespace ?? null, framework: 'django', ...(expr ? { mount: expr } : {}) },
    });
  };

  const emitDrfViewSetRoutes = (file, prefix, reg) => {
    const fullBase = joinRoutePaths(prefix, reg.prefix);
    const resolved = resolvePySymbol(file, reg.viewSetExpr);
    const drfCrud = [
      ['GET', fullBase, 'list'],
      ['POST', fullBase, 'create'],
      ['GET', joinRoutePaths(fullBase, '{pk}'), 'retrieve'],
      ['PUT', joinRoutePaths(fullBase, '{pk}'), 'update'],
      ['PATCH', joinRoutePaths(fullBase, '{pk}'), 'partial_update'],
      ['DELETE', joinRoutePaths(fullBase, '{pk}'), 'destroy'],
    ];
    for (const [method, routePath, actionName] of drfCrud) {
      const routeId = `route:${file}:${method}:${encodeURIComponent(routePath)}`;
      builder.addNode({
        id: routeId,
        name: `${method} ${routePath}`,
        type: 'route',
        file,
        line: reg.line,
        method,
        path: routePath,
        metadata: { framework: 'drf', action: actionName, params: extractRouteParams(routePath) },
      });
      builder.addEdge({ source: `file:${file}`, target: routeId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line: reg.line });
      if (resolved) {
        const methodEntry = resolved.meta?.methods?.find(mt => mt.name === actionName);
        const handlerId = methodEntry?.id ?? resolved.nodeId;
        builder.addEdge({ source: routeId, target: handlerId, label: 'handles', provenance: 'RESOLVED', detector: 'backend', file, line: reg.line });
      }
      counts.endpoints++;
    }
  };

  function walkDjangoPatterns(file, prefix, patterns, visitedFiles) {
    for (const pat of patterns) {
      const rawRoute = typeof pat.route === 'string'
        ? pat.route.replace(/^\^/, '').replace(/\$$/, '')
        : '';
      const fullPath = joinRoutePaths(prefix, rawRoute);

      if (pat.include || pat.includeInline) {
        if (pat.include?.endsWith('.urls')) {
          const routerName = pat.include.slice(0, -'.urls'.length);
          const regs = drfRouters.get(`${file}\0${routerName}`);
          if (regs) {
            for (const reg of regs) emitDrfViewSetRoutes(file, fullPath, reg);
            continue;
          }
        }
        const targetFile = pat.include ? resolveDjangoUrlFile(pat.include) : null;
        emitDjangoMount(file, fullPath, pat, pat.include ?? null, targetFile);
        if (targetFile) walkDjangoUrls(targetFile, fullPath, visitedFiles);
        if (Array.isArray(pat.includePatterns)) walkDjangoPatterns(file, fullPath, pat.includePatterns, visitedFiles);
        continue;
      }

      // `include(router.urls)` if emitted on pat.view
      if (pat.view && pat.view.endsWith('.urls')) {
        const routerName = pat.view.slice(0, -'.urls'.length);
        const regs = drfRouters.get(`${file}\0${routerName}`);
        if (regs) {
          for (const reg of regs) emitDrfViewSetRoutes(file, fullPath, reg);
          continue;
        }
      }

      // Django admin site URLs are mounted router collections, not leaf routes.
      const mountExpr = pat.mount ?? (pat.view?.endsWith('.urls') ? pat.view : null);
      if (mountExpr) {
        emitDjangoMount(file, fullPath, pat, mountExpr, resolveDjangoMountFile(file, mountExpr));
        continue;
      }

      const routeId = `route:${file}:ALL:${encodeURIComponent(fullPath)}`;
      builder.addNode({
        id: routeId,
        name: `ALL ${fullPath}`,
        type: 'route',
        file,
        line: pat.line,
        method: 'ALL',
        path: fullPath,
        metadata: { framework: 'django', urlName: pat.name ?? null, params: extractRouteParams(fullPath) },
      });
      builder.addEdge({ source: `file:${file}`, target: routeId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line: pat.line });
      counts.endpoints++;

      let resolved = pat.view ? resolvePySymbol(file, pat.view) : null;
      if (pat.constructed) resolved = resolveInstanceMethod(resolved, '__call__');
      if (pat.wrapper) {
        const [module, member] = pat.wrapper.split('.');
        const imported = importsByFile.get(file)?.get(module);
        const factory = viewBindings.get(member && imported
          ? `${imported.targetFile}\0${member}` : `${file}\0${module}`);
        if (factory?.split('.').at(-1) !== 'decorator_from_middleware') resolved = null;
      }
      if (pat.viewLambda && !pat.wrapper) {
        resolved = { nodeId: emitLambda(file, `file:${file}`, pat.viewLambda, 'django') };
      }
      if (resolved) {
        builder.addEdge({
          source: routeId,
          target: resolved.nodeId,
          label: 'handles',
          provenance: 'RESOLVED',
          detector: 'backend',
          file,
          line: pat.line,
          metadata: { viewClass: pat.viewClass ?? null },
        });
      } else if (pat.view) {
        builder.addUnresolved({
          kind: 'django-view',
          file,
          line: pat.line,
          source: routeId,
          view: pat.view,
        });
      }
    }
  }

  function walkDjangoUrls(file, prefix, visitedFiles) {
    if (visitedFiles.has(file)) return;
    visitedFiles.add(file);
    walkDjangoPatterns(file, prefix, urlPatternsByFile.get(file) ?? [], visitedFiles);
    visitedFiles.delete(file);
  }

  // Start traversal from top-level urls.py files (files not included by another file)
  const includedFiles = new Set();
  for (const patterns of urlPatternsByFile.values()) {
    for (const pat of patterns) {
      if (pat.include) {
        const tf = resolveDjangoUrlFile(pat.include);
        if (tf) includedFiles.add(tf);
      }
    }
  }
  const rootUrlFiles = [...urlPatternsByFile.keys()].filter(f => !includedFiles.has(f));
  for (const rootFile of rootUrlFiles.length ? rootUrlFiles : [...urlPatternsByFile.keys()]) {
    walkDjangoUrls(rootFile, '', new Set());
  }
  // Also emit standalone DRF routers if not mounted via `include(router.urls)`
  for (const [key, regs] of drfRouters.entries()) {
    const [file] = key.split('\0');
    if (!urlPatternsByFile.has(file)) {
      for (const reg of regs) emitDrfViewSetRoutes(file, '', reg);
    }
  }
}
