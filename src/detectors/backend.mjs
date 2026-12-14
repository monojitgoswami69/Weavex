import path from 'node:path';
import ts from 'typescript';
import { syntaxProgramFor } from '../typescript.mjs';
import { sanitizeUrl } from '../sanitize.mjs';
import { detectPythonBackend } from './backend-python.mjs';
import { extractRouteParams, joinRoutePaths, normalizeRoutePath } from './route-paths.mjs';
import { applicationModel, ownerOf } from '../applications.mjs';

export { normalizeRoutePath, joinRoutePaths } from './route-paths.mjs';

const clean = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const HTTP_METHODS = new Map([
  ['get', 'GET'], ['head', 'HEAD'], ['post', 'POST'], ['put', 'PUT'],
  ['patch', 'PATCH'], ['delete', 'DELETE'], ['options', 'OPTIONS'], ['all', 'ALL'],
]);

function literalString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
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
  const program = syntaxProgramFor(input, graph);
  const checker = program?.getTypeChecker?.() ?? null;
  const jsStruct = graph?._jsStructural ?? null;
  const appModel = applicationModel(input, graph);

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
    if (!expr) return null;
    if (!checker) {
      const sf = expr.getSourceFile?.();
      const rel = sf ? clean(path.relative(cwd, sf.fileName)) : null;
      if (!rel) return null;
      if (ts.isIdentifier(expr)) {
        const hit = jsStruct?.resolveImportedIdentifier?.(rel, expr.text);
        if (hit?.node) return hit.node;
        for (const [k, list] of declIndex) {
          if (k.startsWith(`${rel}\0`) && k.endsWith(`\0${expr.text}`) && list.length === 1) return list[0];
        }
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
        const hit = jsStruct?.resolveImportedIdentifier?.(rel, expr.expression.text);
        if (hit?.file) return jsStruct?.resolveExportedSymbol?.(hit.file, expr.name.text)?.node ?? null;
      }
      return null;
    }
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
  const globalPrefixes = [];
  const nextMiddlewareNodes = [];

  // FW-02: basePath belongs to each Next application's own next.config. Read it from
  // the application model so one app's basePath never leaks onto another app's routes.
  const nextBasePathByApp = new Map();
  for (const app of appModel?.nextApps ?? []) {
    if (app.basePath) nextBasePathByApp.set(app.id, app.basePath);
  }

  if (program) {
    // Pass 1: discover global prefixes (Nest `setGlobalPrefix`) and Next config rules.
    for (const file of Object.keys(input)) {
      if (!JS_EXTS.has(path.posix.extname(file).toLowerCase())) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (!sf) continue;
      const base = path.posix.basename(file);
      if (/^next\.config\.[cm]?[jt]s$/i.test(base)) {
        detectNextConfigRules(sf, file, builder, counts);
      }
      if (/^(?:src\/)?main\.[cm]?[jt]s$/i.test(file)) {
        const gp = extractNestGlobalPrefix(sf);
        if (gp) globalPrefixes.push(gp);
      }
    }

    // Apply each Next app's own basePath only to the routes/pages that app owns.
    if (nextBasePathByApp.size) {
      for (const node of builder.nodes.values()) {
        if ((node.type === 'route' || node.type === 'page') && node.file && /(?:^|\/)(?:app|pages)\//.test(node.file)) {
          const basePath = nextBasePathByApp.get(ownerOf(appModel, node.file));
          if (!basePath) continue;
          const raw = node.type === 'route' ? node.path : (node.metadata?.routePath ?? node.name);
          if (raw && !raw.startsWith(basePath)) {
            const full = joinRoutePaths(basePath, raw);
            node.metadata = { ...(node.metadata ?? {}), basePath, fullPaths: [...new Set([...(node.metadata?.fullPaths ?? []), full])] };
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
      const mwOwner = ownerOf(appModel, mw.file);
      for (const node of builder.nodes.values()) {
        let nodePath = null;
        if (node.type === 'route' && node.path) nodePath = node.path;
        else if (node.type === 'page') nodePath = String(node.metadata?.routePath ?? node.name ?? '');
        if (!nodePath) continue;
        // FW-01: a Next middleware/proxy only intercepts routes & pages of its OWN app.
        if (node.file === mw.file || ownerOf(appModel, node.file) !== mwOwner) continue;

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
          // FW-06: only skip when the route path is the prefix itself or a real sub-path;
          // '/apiary' must NOT be treated as already mounted under '/api'.
          if (route.path === prefix || route.path.startsWith(prefix + '/')) continue;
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
            // FW-09: capture http-proxy-middleware pathRewrite (object form) so the forwarded
            // path can be rewritten before matching the destination route.
            const pathRewrite = {};
            const prBlock = argText.match(/pathRewrite\s*:\s*\{([\s\S]*?)\}/);
            if (prBlock) {
              for (const pair of prBlock[1].matchAll(/['"`]([^'"`]+)['"`]\s*:\s*['"`]([^'"`]*)['"`]/g)) {
                pathRewrite[pair[1]] = pair[2];
              }
            }
            const target = targetMatch?.[1] ? sanitizeUrl(targetMatch[1]) : null;
            builder.addNode({
              id: proxyId,
              name: `PROXY ${prefix ?? '/'}`,
              type: 'proxy',
              file,
              line,
              endLine: line,
              metadata: { framework: 'express', prefix: prefix ?? '/', target, ...(Object.keys(pathRewrite).length ? { pathRewrite } : {}) },
            });
            builder.addEdge({ source: routerId, target: proxyId, label: 'mounts', provenance: 'EXTRACTED', detector: 'backend', file, line, metadata: { order } });
            if (targetMatch?.[1]) {
              const origin = safeOrigin(targetMatch[1]);
              let targetHost = null;
              try { targetHost = new URL(targetMatch[1]).hostname.toLowerCase(); } catch { /* ignore */ }
              const loopback = targetHost === 'localhost' || targetHost === '127.0.0.1' || targetHost === '0.0.0.0' || targetHost === '::1' || targetHost === '[::1]';
              // FW-09: a loopback target is an internal destination traced by http-trace;
              // it must not be misclassified as an external API.
              if (origin && !loopback) {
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
