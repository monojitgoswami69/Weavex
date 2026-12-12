import path from 'node:path';
import ts from 'typescript';
import { programFor } from '../typescript.mjs';
import { makeEvidence } from '../schema.mjs';

const clean = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const HTTP_METHODS = new Map([
  ['get', 'GET'], ['head', 'HEAD'], ['post', 'POST'], ['put', 'PUT'],
  ['patch', 'PATCH'], ['delete', 'DELETE'], ['options', 'OPTIONS'], ['all', 'ALL'],
]);

/** Normalize an HTTP path: collapse duplicate slashes, ensure leading `/`, strip trailing slash (except `/`). */
export function normalizeRoutePath(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  let p = raw.trim();
  // Strip query string / hash
  p = p.split(/[?#]/)[0];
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

function unquote(text) {
  if (!text) return '';
  const trimmed = text.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('`') && trimmed.endsWith('`'))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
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

/**
 * Detect backend architecture: routers, controllers, mounted prefixes,
 * middleware chains, auth guards, dependency providers, proxies, rewrite rules,
 * Python FastAPI/Flask/Django/DRF endpoint nodes, webhooks, WebSocket events,
 * and GraphQL operations.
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

  // Map existing function/class nodes by (file, line, name) for fast lookup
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

  // Enrich any existing route nodes emitted by frameworks.mjs with normalized path & params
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

  // Track routers and mount prefixes across Express files
  const routersByFile = new Map(); // file -> Map<varName, { id, varName, file, line, mounts: [] }>
  const mountedPrefixesByFile = new Map(); // targetFile -> Set<prefix>

  if (program) {
    for (const file of Object.keys(input)) {
      if (!JS_EXTS.has(path.posix.extname(file).toLowerCase())) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (!sf) continue;
      const base = path.posix.basename(file);

      // 1. Next.js middleware.ts / proxy.ts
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

        // Intercept matching Next.js route/page nodes
        for (const node of builder.nodes.values()) {
          if (node.type === 'route' && node.path && matchesNextMiddleware(node.path, matchers)) {
            builder.addEdge({
              source: id,
              target: node.id,
              label: 'intercepts',
              provenance: matchers.length ? 'RESOLVED' : 'INFERRED',
              detector: 'backend',
              file,
              line: 1,
              metadata: { scope: matchers.length ? matchers : ['/*'] },
            });
          }
        }
      }

      // 2. next.config.* rewrites and redirects
      if (/^next\.config\.[cm]?[jt]s$/i.test(base)) {
        detectNextConfigRules(sf, file, builder, counts);
      }

      // 3. Node.js native http.createServer
      detectNodeHttpServer(sf, file, builder, counts, resolveSymbolNode);

      // 4. Express routers, mounts, middleware chains, static proxies
      detectExpressArchitecture(sf, file, input, builder, counts, routersByFile, mountedPrefixesByFile, resolveSymbolNode);

      // 5. NestJS controllers, guards, interceptors, middleware, injectable providers
      detectNestArchitecture(sf, file, builder, counts, graphNodeForDecl);

      // 6. WebSocket events (Socket.IO / ws)
      detectWebSockets(sf, file, builder, counts);

      // 7. GraphQL operations / resolvers
      detectGraphQL(sf, file, builder, counts);
    }

    // Reconcile Express mounted router prefixes: create full normalized endpoint nodes
    // for routes inside mounted sub-routers when prefix is statically known.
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

  // 8. Python backend endpoints: FastAPI, Flask, Django, DRF
  detectPythonBackend(input, builder, counts);

  return counts;
}

function extractNextMatchers(sf) {
  const matchers = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'config' &&
        node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === 'matcher') {
          if (ts.isStringLiteral(prop.initializer)) matchers.push(prop.initializer.text);
          else if (ts.isArrayLiteralExpression(prop.initializer)) {
            for (const el of prop.initializer.elements) {
              const s = literalString(el);
              if (s) matchers.push(s);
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

function matchesNextMiddleware(routePath, matchers) {
  if (!matchers.length) return true;
  for (const matcher of matchers) {
    // Handle negative lookahead exclusions like '/((?!api|_next/static|_next/image|favicon.ico).*)'
    const negMatch = matcher.match(/^\(\?!([^)]+)\)/) ?? matcher.match(/^\/\(\(\?!([^)]+)\)/);
    if (negMatch) {
      const excluded = negMatch[1].split('|').map(s => s.trim()).filter(Boolean);
      const cleanRoute = routePath.replace(/^\//, '');
      if (excluded.some(prefix => cleanRoute.startsWith(prefix))) return false;
      return true;
    }
    const base = matcher.replace(/\/:path\*?$/, '').replace(/\/\*$/, '');
    if (!base || base === '/' || routePath === base || routePath.startsWith(base + '/')) return true;
  }
  return false;
}

function detectNextConfigRules(sf, file, builder, counts) {
  const visit = (node) => {
    if (ts.isMethodDeclaration(node) && node.name) {
      const name = node.name.getText(sf);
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
              const id = `rewrite:${file}:${name}:${encodeURIComponent(source)}`;
              builder.addNode({
                id,
                name: `${name === 'rewrites' ? 'REWRITE' : 'REDIRECT'} ${source} -> ${destination}`,
                type: 'rewrite_rule',
                file,
                line,
                endLine: line,
                metadata: { kind: name, source, destination, framework: 'nextjs' },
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
              // Link external destination as ExternalAPI or internal route as target
              if (/^https?:\/\//i.test(destination)) {
                const origin = safeOrigin(destination);
                if (origin) {
                  const extId = `external_api:${origin}`;
                  builder.addNode({ id: extId, name: origin, type: 'external_api', metadata: { url: destination } });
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
        if (node.body) scanReturns(node.body);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function safeOrigin(url) {
  try { return new URL(url).origin; } catch { return null; }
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

function detectExpressArchitecture(sf, file, input, builder, counts, routersByFile, mountedPrefixesByFile, resolveSymbolNode) {
  const hasExpress = sf.statements.some(st =>
    ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) &&
    st.moduleSpecifier.text === 'express') ||
    /require\(['"]express['"]\)/.test(sf.text);
  if (!hasExpress) return;

  // Map imported identifiers to their relative local source file
  const localImports = new Map();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith('.')) {
      const targetFile = resolveLocalJsFile(file, st.moduleSpecifier.text, input);
      if (!targetFile) continue;
      if (st.importClause?.name) localImports.set(st.importClause.name.text, targetFile);
      if (st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
        for (const el of st.importClause.namedBindings.elements) localImports.set(el.name.text, targetFile);
      }
    }
    if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer) &&
            ts.isIdentifier(decl.initializer.expression) && decl.initializer.expression.text === 'require' &&
            decl.initializer.arguments.length === 1 && ts.isStringLiteral(decl.initializer.arguments[0]) &&
            decl.initializer.arguments[0].text.startsWith('.')) {
          const targetFile = resolveLocalJsFile(file, decl.initializer.arguments[0].text, input);
          if (targetFile) localImports.set(decl.name.text, targetFile);
        }
      }
    }
  }

  const expressObjects = new Map(); // varName -> router node id
  const fileRouters = new Map();
  routersByFile.set(file, fileRouters);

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
    fileRouters.set(varName, { id, varName, file, line });
    counts.routers++;
  };

  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const decl of st.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const text = decl.initializer.getText(sf);
      if (/\bRouter\s*\(/.test(text)) registerRouter(decl.name.text, decl, 'Router');
      else if (/\bexpress\s*\(/.test(text)) registerRouter(decl.name.text, decl, 'Application');
    }
  }

  if (!expressObjects.size) return;

  // Detect `app.use(prefix?, handlerOrRouter, ...)` and static proxy registrations
  const middlewareOrder = new Map(); // routerId -> counter
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression)) {
      const receiver = node.expression.expression.text;
      const method = node.expression.name.text;
      const routerId = expressObjects.get(receiver);
      if (routerId && method === 'use' && node.arguments.length >= 1) {
        const line = lineOf(sf, node);
        const firstStr = literalString(node.arguments[0]);
        const prefix = firstStr ? normalizeRoutePath(firstStr) : null;
        const handlers = firstStr ? node.arguments.slice(1) : node.arguments;
        for (const arg of handlers) {
          const order = (middlewareOrder.get(routerId) ?? 0) + 1;
          middlewareOrder.set(routerId, order);
          const argText = arg.getText(sf);

          // Static Express proxy registration (`createProxyMiddleware({ target })`)
          if (/createProxyMiddleware|httpProxy|proxy\s*\(/i.test(argText)) {
            const targetMatch = argText.match(/target\s*:\s*['"`](https?:\/\/[^'"`]+)['"`]/);
            const proxyId = `proxy:${file}:${prefix ?? '/'}:${line}`;
            builder.addNode({
              id: proxyId,
              name: `PROXY ${prefix ?? '/'}`,
              type: 'proxy',
              file,
              line,
              endLine: line,
              metadata: { framework: 'express', prefix: prefix ?? '/', target: targetMatch?.[1] ?? null },
            });
            builder.addEdge({
              source: routerId,
              target: proxyId,
              label: 'mounts',
              provenance: 'EXTRACTED',
              detector: 'backend',
              file,
              line,
              metadata: { order },
            });
            if (targetMatch?.[1]) {
              const origin = safeOrigin(targetMatch[1]);
              if (origin) {
                const extId = `external_api:${origin}`;
                builder.addNode({ id: extId, name: origin, type: 'external_api', metadata: { url: targetMatch[1] } });
                builder.addEdge({
                  source: proxyId,
                  target: extId,
                  label: 'forwards_to',
                  provenance: 'EXTRACTED',
                  detector: 'backend',
                  file,
                  line,
                });
              }
            }
            counts.proxies++;
            continue;
          }

          // Mounted local sub-router file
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

          // Middleware function / factory
          const targetFn = ts.isIdentifier(arg) ? resolveSymbolNode(arg) :
            ts.isCallExpression(arg) ? resolveSymbolNode(arg.expression) : null;
          const mwName = argName ?? (ts.isCallExpression(arg) ? arg.expression.getText(sf) : 'middleware');
          const mwId = targetFn?.id ?? `middleware:${file}:${mwName}:${line}`;
          if (!targetFn) {
            builder.addNode({
              id: mwId,
              name: mwName,
              type: 'middleware',
              file,
              line,
              endLine: line,
              metadata: { framework: 'express', scope: prefix ?? '/*', order },
            });
          } else {
            targetFn.metadata = { ...(targetFn.metadata ?? {}), role: 'middleware', scope: prefix ?? '/*', order };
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

      // Connect router to its route nodes defined in this file
      if (routerId && HTTP_METHODS.has(method.toLowerCase())) {
        const routePath = literalString(node.arguments[0]);
        if (routePath && routePath.startsWith('/')) {
          const normPath = normalizeRoutePath(routePath);
          const routeId = `route:${file}:${method.toUpperCase()}:${encodeURIComponent(routePath)}`;
          if (builder.hasNode(routeId)) {
            builder.addEdge({
              source: routerId,
              target: routeId,
              label: 'exposes',
              provenance: 'EXTRACTED',
              detector: 'backend',
              file,
              line: lineOf(sf, node),
              metadata: { normalizedPath: normPath },
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function detectNestArchitecture(sf, file, builder, counts, graphNodeForDecl) {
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
          metadata: { framework: 'nestjs', prefix: normalizeRoutePath(prefix) },
        });
        builder.addEdge({
          source: `file:${file}`,
          target: ctrlId,
          label: 'contains',
          provenance: 'EXTRACTED',
          detector: 'backend',
          file,
          line,
        });
        if (classNode) {
          classNode.metadata = { ...(classNode.metadata ?? {}), role: 'controller', prefix };
        }
        counts.controllers++;

        // Detect @UseGuards / @UseInterceptors on controller
        for (const guardDec of decorators) {
          const gExpr = guardDec.expression;
          const gCallee = ts.isCallExpression(gExpr) ? gExpr.expression : gExpr;
          const gName = ts.isIdentifier(gCallee) ? nestImports.get(gCallee.text) : null;
          if (gName === 'UseGuards' && ts.isCallExpression(gExpr)) {
            for (const arg of gExpr.arguments) {
              const gId = `guard:${file}:${arg.getText(sf)}`;
              builder.addNode({
                id: gId,
                name: arg.getText(sf),
                type: 'guard',
                file,
                line: lineOf(sf, guardDec),
                endLine: lineOf(sf, guardDec),
                metadata: { framework: 'nestjs' },
              });
              builder.addEdge({
                source: gId,
                target: ctrlId,
                label: 'protects',
                provenance: 'EXTRACTED',
                detector: 'backend',
                file,
                line: lineOf(sf, guardDec),
              });
              counts.guards++;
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
      }
    }

    // Constructor dependency injection: `constructor(private readonly usersService: UsersService)`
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
  for (const m of sf.text.matchAll(/@(Query|Mutation|Subscription)\s*\(\s*(?:[^,)]*,\s*\{\s*name\s*:\s*['"`]([^'"`]+)['"`])?/g)) {
    const kind = m[1].toLowerCase();
    const opName = m[2] ?? kind;
    const line = sf.text.slice(0, m.index).split('\n').length;
    const id = `graphql:${file}:${kind}:${opName}:${line}`;
    builder.addNode({
      id,
      name: `${m[1]} ${opName}`,
      type: 'graphql_operation',
      file,
      line,
      endLine: line,
      metadata: { operationType: kind },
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
    counts.graphqlOperations++;
  }
}

function resolveLocalJsFile(fromFile, specifier, input) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = [
    base,
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].map(ext => `${base}${ext}`),
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].map(ext => `${base}/index${ext}`),
  ];
  return candidates.find(c => Object.hasOwn(input, c)) ?? null;
}

/**
 * Python backend endpoint detection:
 *   - FastAPI: `@app.get("/path")`, `@router.post("/path")`, `APIRouter(prefix=...)`, `include_router(...)`
 *   - Flask: `@app.route("/path", methods=["GET","POST"])`, `Blueprint(..., url_prefix=...)`
 *   - Django / DRF: `urlpatterns = [path('route/', view), re_path(...), include('app.urls')]`
 */
function detectPythonBackend(input, builder, counts) {
  const routerPrefixes = new Map(); // file -> Map<varName, prefix>
  const includedPrefixes = new Map(); // targetModuleHint -> prefix

  for (const [file, source] of Object.entries(input)) {
    if (!file.endsWith('.py')) continue;

    // Detect framework imports in this file
    const hasFastAPI = /\b(fastapi|APIRouter|FastAPI)\b/.test(source);
    const hasFlask = /\b(flask|Flask|Blueprint)\b/.test(source);
    const hasDjango = /\b(django\.urls|urlpatterns)\b/.test(source);
    if (!hasFastAPI && !hasFlask && !hasDjango) continue;

    const lines = source.split('\n');
    const filePrefixes = new Map();
    routerPrefixes.set(file, filePrefixes);

    // 1. Router / Blueprint prefixes
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const routerMatch = line.match(/^\s*(\w+)\s*=\s*(?:fastapi\.)?APIRouter\s*\(([^)]*)\)/);
      if (routerMatch) {
        const prefixMatch = routerMatch[2].match(/prefix\s*=\s*['"]([^'"]*)['"]/);
        const prefix = normalizeRoutePath(prefixMatch?.[1] ?? '');
        filePrefixes.set(routerMatch[1], prefix);
        const id = `router:${file}:${routerMatch[1]}`;
        builder.addNode({
          id,
          name: `${routerMatch[1]} (APIRouter)`,
          type: 'router',
          file,
          line: i + 1,
          endLine: i + 1,
          metadata: { framework: 'fastapi', prefix },
        });
        builder.addEdge({ source: `file:${file}`, target: id, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: i + 1 });
        counts.routers++;
      }

      const bpMatch = line.match(/^\s*(\w+)\s*=\s*(?:flask\.)?Blueprint\s*\(([^)]*)\)/);
      if (bpMatch) {
        const prefixMatch = bpMatch[2].match(/url_prefix\s*=\s*['"]([^'"]*)['"]/);
        const prefix = normalizeRoutePath(prefixMatch?.[1] ?? '');
        filePrefixes.set(bpMatch[1], prefix);
        const id = `router:${file}:${bpMatch[1]}`;
        builder.addNode({
          id,
          name: `${bpMatch[1]} (Blueprint)`,
          type: 'router',
          file,
          line: i + 1,
          endLine: i + 1,
          metadata: { framework: 'flask', prefix },
        });
        builder.addEdge({ source: `file:${file}`, target: id, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: i + 1 });
        counts.routers++;
      }

      const includeMatch = line.match(/\.include_router\s*\(\s*(\w+)(?:\s*,\s*prefix\s*=\s*['"]([^'"]*)['"])?/);
      if (includeMatch && includeMatch[2]) {
        includedPrefixes.set(includeMatch[1], normalizeRoutePath(includeMatch[2]));
      }
    }

    // 2. FastAPI & Flask decorated endpoints -> REAL route nodes with method + path + handler!
    if (hasFastAPI || hasFlask) {
      const pendingDecorators = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const decMatch = line.match(/^\s*@(\w+)\.(get|post|put|delete|patch|options|head|route|api_route)\s*\(\s*['"]([^'"]*)['"](.*)$/);
        if (decMatch) {
          pendingDecorators.push({
            receiver: decMatch[1],
            methodWord: decMatch[2].toLowerCase(),
            rawPath: decMatch[3],
            rest: decMatch[4] ?? '',
            line: i + 1,
          });
          continue;
        }
        const defMatch = line.match(/^\s*(?:async\s+)?def\s+(\w+)\s*\(/);
        if (defMatch && pendingDecorators.length) {
          const funcName = defMatch[1];
          const funcLine = i + 1;
          // Find the matching function node from Python AST
          const handlerNode = builder.nodesInFile(file).find(n =>
            n.type === 'function' && n.name === funcName && n.line === funcLine);
          for (const dec of pendingDecorators) {
            const prefix = filePrefixes.get(dec.receiver) ?? includedPrefixes.get(dec.receiver) ?? '';
            const fullPath = joinRoutePaths(prefix, dec.rawPath);
            let methods = ['GET'];
            if (dec.methodWord === 'route' || dec.methodWord === 'api_route') {
              const mm = dec.rest.match(/methods\s*=\s*\[([^\]]+)\]/);
              if (mm) {
                methods = [...mm[1].matchAll(/['"]([A-Za-z]+)['"]/g)].map(x => x[1].toUpperCase());
              }
            } else {
              methods = [dec.methodWord.toUpperCase()];
            }
            const framework = hasFastAPI && dec.methodWord !== 'route' ? 'fastapi' : (hasFlask ? 'flask' : 'fastapi');
            for (const method of methods) {
              const routeId = `route:${file}:${method}:${encodeURIComponent(fullPath)}`;
              builder.addNode({
                id: routeId,
                name: `${method} ${fullPath}`,
                type: 'route',
                file,
                line: dec.line,
                endLine: handlerNode?.endLine ?? funcLine,
                method,
                path: fullPath,
                metadata: {
                  framework,
                  params: extractRouteParams(fullPath),
                  handler: funcName,
                },
              });
              builder.addEdge({
                source: `file:${file}`,
                target: routeId,
                label: 'routes',
                provenance: 'EXTRACTED',
                detector: 'backend',
                file,
                line: dec.line,
              });
              if (handlerNode) {
                builder.addEdge({
                  source: routeId,
                  target: handlerNode.id,
                  label: 'handles',
                  provenance: 'RESOLVED',
                  detector: 'backend',
                  file,
                  line: funcLine,
                });
              }
              counts.endpoints++;
            }
          }
          pendingDecorators.length = 0;
        } else if (line.trim() && !line.trim().startsWith('@') && !line.trim().startsWith('#')) {
          pendingDecorators.length = 0;
        }
      }
    }

    // 3. Django urlpatterns
    if (hasDjango && /urlpatterns\s*=/.test(source)) {
      for (const m of source.matchAll(/\b(?:path|re_path)\s*\(\s*r?['"]([^'"]*)['"]\s*,\s*([^,)]+)/g)) {
        const rawPath = m[1].replace(/^\^/, '').replace(/\$$/, '');
        const target = m[2].trim();
        const line = source.slice(0, m.index).split('\n').length;
        const fullPath = normalizeRoutePath(rawPath);
        if (target.startsWith('include(')) {
          const incMatch = target.match(/include\(\s*['"]([^'"]+)['"]/);
          if (incMatch) {
            const targetFile = incMatch[1].replace(/\./g, '/') + '.py';
            if (Object.hasOwn(input, targetFile)) {
              builder.addEdge({
                source: `file:${file}`,
                target: `file:${targetFile}`,
                label: 'mounts',
                provenance: 'RESOLVED',
                detector: 'backend',
                file,
                line,
                metadata: { prefix: fullPath, framework: 'django' },
              });
            }
          }
          continue;
        }
        const routeId = `route:${file}:ALL:${encodeURIComponent(fullPath)}`;
        builder.addNode({
          id: routeId,
          name: `ALL ${fullPath}`,
          type: 'route',
          file,
          line,
          endLine: line,
          method: 'ALL',
          path: fullPath,
          metadata: {
            framework: 'django',
            params: extractRouteParams(fullPath),
            view: target,
          },
        });
        builder.addEdge({
          source: `file:${file}`,
          target: routeId,
          label: 'routes',
          provenance: 'EXTRACTED',
          detector: 'backend',
          file,
          line,
        });
        counts.endpoints++;
      }
    }
  }
}
