import { applicationModel } from '../applications.mjs';
import { contextOf } from '../contexts.mjs';
import { pythonImportModel } from '../python.mjs';
import { extractRouteParams, joinRoutePaths, normalizeRoutePath } from './route-paths.mjs';

/**
 * Python backend detection (FastAPI, Flask, Django, DRF), split from backend.mjs so the
 * Python analyzers can evolve independently of the JavaScript backend detectors.
 */
export /**
 * Python backend detection powered by AST-extracted `graph._pythonMeta`:
 *   - FastAPI: application and APIRouter prefixes through nested include_router, Depends/Security on
 *     parameters, routers and routes, middleware, lifespan hooks, WebSocket endpoints, response models
 *   - Flask: cross-file Blueprint + register_blueprint prefixes, add_url_rule, before_request/errorhandler
 *   - Django & DRF: urlpatterns (path/re_path/url/include), namespaces, CBV .as_view(), DefaultRouter/SimpleRouter ViewSets
 */
function detectPythonBackend(input, graph, builder, counts) {
  const metaByFile = graph._pythonMeta ?? {};
  const pyFiles = Object.keys(metaByFile).sort();
  if (!pyFiles.length) return;

  // Build global symbol resolution helpers from AST metadata
  const importsByFile = new Map(); // file -> Map<localName, { targetFile, symbolName, module }>
  const fnIndex = new Map(); // file -> Map<name, fnMeta>
  const clsIndex = new Map(); // file -> Map<name, clsMeta>
  const viewBindings = new Map(); // `${file}\0${name}` -> callName (module level)
  const scopedBindings = new Map(); // `${file}\0${scope}\0${name}` -> { callName, scope }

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
          impMap.set(n.asname ?? n.name.split('.')[0], { targetFile: imp.resolvedFile, symbolName: '*', module: n.name });
        }
      } else if (imp.kind === 'from') {
        for (const n of imp.names ?? []) {
          const tf = n.resolvedFile ?? imp.resolvedFile;
          // An unresolved import still records which module a name comes from.
          impMap.set(n.asname ?? n.name, { ...(tf ? { targetFile: tf, symbolName: n.resolvedFile ? '*' : n.name } : {}), module: imp.level ? null : imp.module });
        }
      }
    }
    importsByFile.set(file, impMap);

    for (const assign of m.assignments ?? []) {
      if (assign.target && assign.callName) {
        viewBindings.set(`${file}\0${assign.target}`, assign.callName);
        scopedBindings.set(`${file}\0\0${assign.target}`, { callName: assign.callName, scope: '' });
      }
    }
    for (const assign of m.scopedAssignments ?? []) {
      if (assign.target && assign.callName) scopedBindings.set(`${file}\0${assign.scope}\0${assign.target}`, { callName: assign.callName, scope: assign.scope });
    }
  }

  // An object constructed by `name = SomeClass(...)`, at module level or, searching
  // outward through the enclosing scopes, inside the function that references it.
  const findBinding = (file, name, scope = '') => {
    const scopes = scope ? scope.split('.') : [];
    for (let i = scopes.length; i >= 0; i--) {
      const binding = scopedBindings.get(`${file}\0${scopes.slice(0, i).join('.')}\0${name}`);
      if (binding) return binding;
    }
    return null;
  };

  // Resolve local and re-exported Python symbols, including aliases of as_view() callables.
  const resolvePySymbol = (fromFile, expr, seen = new Set(), scope = '') => {
    if (!expr || typeof expr !== 'string' || seen.size >= 64 || seen.has(`${fromFile}\0${expr}`)) return null;
    seen.add(`${fromFile}\0${expr}`);
    const cleanExpr = expr.replace(/\.as_view$/, '');
    const parts = cleanExpr.split('.');
    const head = parts[0];

    const aliases = metaByFile[fromFile]?.callableAliases;
    if (parts.length === 1 && aliases && Object.hasOwn(aliases, head)) {
      return resolvePySymbol(fromFile, aliases[head], seen, scope);
    }
    const binding = findBinding(fromFile, head, scope);
    if (binding && parts.length <= 2) {
      if (binding.callName.endsWith('.as_view')) return resolvePySymbol(fromFile, binding.callName, seen, binding.scope);
      // A constructed object can handle a request through __call__ or a bound method.
      const instance = resolvePySymbol(fromFile, binding.callName, seen, binding.scope);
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
    if (!imp?.targetFile) return null;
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

  function emitLambda(file, parent, location, framework, name = '<lambda>') {
    const [line, column, endLine] = location;
    const id = `function:${file}:<lambda>@${line}:${column}`;
    builder.addNode({ id, name, type: 'function', file, line, endLine,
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

  // Track router/blueprint/app definitions:
  // key `${file}\0${varName}` -> { key, file, varName, framework, ownPrefix, deps, middleware, lifespan, mounts, computedPrefixes, inheritedDeps }
  const routers = new Map();
  const drfRouters = new Map(); // `${file}\0${varName}` -> [{ prefix, viewSetExpr, line }]

  const resolveDepsList = (fromFile, rawDeps, out = []) => {
    for (const expr of rawDeps ?? []) {
      const sym = resolvePySymbol(fromFile, expr);
      if (sym) out.push({ file: fromFile, nodeId: sym.nodeId, expr });
    }
    return out;
  };

  for (const file of pyFiles) {
    const m = metaByFile[file];
    for (const assign of m.assignments ?? []) {
      const callName = assign.callName ?? '';
      const short = callName.split('.').at(-1);
      if (short === 'FastAPI') {
        const ownPrefix = typeof assign.kwargs?.root_path === 'string' ? normalizeRoutePath(assign.kwargs.root_path) : '';
        const key = `${file}\0${assign.target}`;
        routers.set(key, {
          key, file, varName: assign.target, framework: 'fastapi-app', ownPrefix,
          rawDeps: assign.dependencies ?? [], rawMiddleware: assign.middleware ?? [],
          lifespan: typeof assign.kwargs?.lifespan === 'string' ? assign.kwargs.lifespan : null,
          mounts: [], mounted: false, mountPrefixes: new Set(), computedPrefixes: new Set(), inheritedDeps: [],
          line: assign.line,
        });
        const rId = `router:${file}:${assign.target}`;
        builder.addNode({ id: rId, name: `${assign.target} (FastAPI)`, type: 'router', file, line: assign.line, metadata: { framework: 'fastapi', prefix: ownPrefix || '/' } });
        builder.addEdge({ source: `file:${file}`, target: rId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
        counts.routers++;
        if (typeof assign.kwargs?.lifespan === 'string') {
          const lf = resolvePySymbol(file, assign.kwargs.lifespan);
          if (lf) {
            builder.addEdge({
              source: rId, target: lf.nodeId, label: 'handles', provenance: 'RESOLVED',
              detector: 'backend', file, line: assign.line, metadata: { framework: 'fastapi', role: 'lifespan' },
            });
          }
        }
        for (const mwExpr of assign.middleware ?? []) {
          const mwId = `middleware:${file}:${mwExpr}@${assign.line}`;
          builder.addNode({ id: mwId, name: mwExpr, type: 'middleware', file, line: assign.line, metadata: { framework: 'fastapi' } });
          builder.addEdge({ source: `file:${file}`, target: mwId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
          builder.addEdge({ source: mwId, target: rId, label: 'intercepts', provenance: 'RESOLVED', detector: 'backend', file, line: assign.line, metadata: { framework: 'fastapi' } });
          counts.middleware++;
        }
      } else if (callName === 'APIRouter' || callName.endsWith('.APIRouter')) {
        const ownPrefix = typeof assign.kwargs?.prefix === 'string' ? normalizeRoutePath(assign.kwargs.prefix) : '';
        const key = `${file}\0${assign.target}`;
        routers.set(key, {
          key, file, varName: assign.target, framework: 'fastapi', ownPrefix,
          rawDeps: assign.dependencies ?? [], rawMiddleware: assign.middleware ?? [],
          mounts: [], mounted: false, mountPrefixes: new Set(), computedPrefixes: new Set(), inheritedDeps: [],
          line: assign.line,
        });
        const rId = `router:${file}:${assign.target}`;
        builder.addNode({ id: rId, name: `${assign.target} (APIRouter)`, type: 'router', file, line: assign.line, metadata: { framework: 'fastapi', prefix: ownPrefix || '/' } });
        builder.addEdge({ source: `file:${file}`, target: rId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
        counts.routers++;
      } else if (callName === 'Blueprint' || callName.endsWith('.Blueprint')) {
        const ownPrefix = typeof assign.kwargs?.url_prefix === 'string' ? normalizeRoutePath(assign.kwargs.url_prefix) : '';
        const key = `${file}\0${assign.target}`;
        routers.set(key, {
          key, file, varName: assign.target, framework: 'flask', ownPrefix,
          rawDeps: [], rawMiddleware: [], mounts: [], mounted: false, mountPrefixes: new Set(), computedPrefixes: new Set(), inheritedDeps: [],
          line: assign.line,
        });
        const rId = `router:${file}:${assign.target}`;
        builder.addNode({ id: rId, name: `${assign.target} (Blueprint)`, type: 'router', file, line: assign.line, metadata: { framework: 'flask', prefix: ownPrefix || '/' } });
        builder.addEdge({ source: `file:${file}`, target: rId, label: 'contains', provenance: 'EXTRACTED', detector: 'backend', file, line: assign.line });
        counts.routers++;
      } else if (callName === 'Flask' || callName.endsWith('.Flask')) {
        const key = `${file}\0${assign.target}`;
        routers.set(key, {
          key, file, varName: assign.target, framework: 'flask-app', ownPrefix: '',
          rawDeps: [], rawMiddleware: [], mounts: [], mounted: false, mountPrefixes: new Set(), computedPrefixes: new Set(), inheritedDeps: [],
          line: assign.line,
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

  // Resolve cross-file include_router, register_blueprint, add_middleware, and DRF router.register calls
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

  const fastApiMiddlewareNodes = []; // { id, file, receiver, routerKey }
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
          targetRouter.mounted = true;
          const callerKey = call.receiver ? `${file}\0${call.receiver}` : null;
          const callerRouter = callerKey ? routers.get(callerKey) : null;
          const mountDeps = call.dependencies ?? [];
          if (callerRouter) {
            callerRouter.mounts.push({ targetKey: targetRouter.key, prefix: mountPrefix, deps: mountDeps, line: call.line });
          } else if (mountDeps.length) {
            resolveDepsList(file, mountDeps, targetRouter.inheritedDeps);
          }
          builder.addEdge({
            source: callerRouter ? `router:${callerRouter.file}:${callerRouter.varName}` : `file:${file}`,
            target: `router:${targetRouter.file}:${targetRouter.varName}`,
            label: 'mounts',
            provenance: 'RESOLVED',
            detector: 'backend',
            file,
            line: call.line,
            metadata: { prefix: mountPrefix || '/', framework: targetRouter.framework },
          });
        }
      } else if (call.method === 'add_middleware' && call.args?.[0]) {
        const mwName = String(call.args[0]);
        const mwId = `middleware:${file}:${mwName}@${call.line}`;
        const receiverKey = call.receiver ? `${file}\0${call.receiver}` : null;
        builder.addNode({ id: mwId, name: mwName, type: 'middleware', file, line: call.line, metadata: { framework: 'fastapi' } });
        builder.addEdge({ source: `file:${file}`, target: mwId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line: call.line });
        if (receiverKey && routers.has(receiverKey)) {
          builder.addEdge({ source: mwId, target: `router:${file}:${call.receiver}`, label: 'intercepts', provenance: 'RESOLVED', detector: 'backend', file, line: call.line, metadata: { framework: 'fastapi' } });
        }
        fastApiMiddlewareNodes.push({ id: mwId, file, routerKey: receiverKey, line: call.line });
        counts.middleware++;
      } else if (call.method === 'register' && call.receiver && drfRouters.has(`${file}\0${call.receiver}`) && call.args?.length >= 2) {
        drfRouters.get(`${file}\0${call.receiver}`).push({
          prefix: typeof call.args[0] === 'string' ? call.args[0] : '',
          viewSetExpr: call.args[1],
          line: call.line,
        });
      }
    }
  }

  // Propagate nested FastAPI/Flask router prefixes and accumulated router-level dependencies (cycle-safe)
  const propagateRouterTree = (router, parentPrefix, parentDeps, visitedKeys) => {
    if (!router || visitedKeys.has(router.key)) return;
    visitedKeys.add(router.key);
    const fullPrefix = joinRoutePaths(parentPrefix, router.ownPrefix);
    router.computedPrefixes.add(fullPrefix);
    const combinedDeps = [...parentDeps];
    resolveDepsList(router.file, router.rawDeps, combinedDeps);
    for (const d of combinedDeps) {
      if (!router.inheritedDeps.some((x) => x.nodeId === d.nodeId)) router.inheritedDeps.push(d);
    }
    for (const mount of router.mounts) {
      const child = routers.get(mount.targetKey);
      if (!child) continue;
      const childDeps = [...combinedDeps];
      resolveDepsList(router.file, mount.deps, childDeps);
      propagateRouterTree(child, joinRoutePaths(fullPrefix, mount.prefix), childDeps, visitedKeys);
    }
    visitedKeys.delete(router.key);
  };
  for (const router of routers.values()) {
    if (!router.mounted) propagateRouterTree(router, '', [], new Set());
  }
  // Fallback for routers involved solely in cycles
  for (const router of routers.values()) {
    if (!router.computedPrefixes.size) propagateRouterTree(router, '', [], new Set());
  }

  const descendantsByRouter = new Map();
  const collectDescendants = (routerKey, seen = new Set()) => {
    if (descendantsByRouter.has(routerKey)) return descendantsByRouter.get(routerKey);
    const result = new Set([routerKey]);
    if (seen.has(routerKey)) return result;
    seen.add(routerKey);
    const router = routers.get(routerKey);
    for (const mount of router?.mounts ?? []) {
      for (const childKey of collectDescendants(mount.targetKey, seen)) result.add(childKey);
    }
    seen.delete(routerKey);
    descendantsByRouter.set(routerKey, result);
    return result;
  };
  const allRoutesByRouter = new Map(); // routerKey -> Set<routeId>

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

        // Flask hooks / FastAPI middleware decorators
        if (decMethod === 'before_request' || decMethod === 'after_request' || decMethod === 'errorhandler' ||
            (decMethod === 'middleware' && hasWebFrameworkImport)) {
          const mwId = fn.id;
          const fw = decMethod === 'middleware' ? 'fastapi' : 'flask';
          builder.addEdge({
            source: mwId,
            target: `file:${file}`,
            label: 'intercepts',
            provenance: 'EXTRACTED',
            detector: 'backend',
            file,
            line: fn.line,
            metadata: { framework: fw, hook: decMethod },
          });
          if (decMethod === 'middleware') {
            fastApiMiddlewareNodes.push({ id: mwId, file, routerKey: `${file}\0${receiver}`, line: fn.line });
          }
          counts.middleware++;
          continue;
        }

        // FastAPI WebSocket endpoint
        if (decMethod === 'websocket') {
          const rawWsPath = typeof dec.args?.[0] === 'string' ? dec.args[0] : null;
          if (rawWsPath !== null) {
            const basePrefixes = routerInfo
              ? [...(routerInfo.computedPrefixes.size ? routerInfo.computedPrefixes : [routerInfo.ownPrefix])]
              : [''];
            for (const bp of basePrefixes) {
              const fullPath = joinRoutePaths(bp, rawWsPath);
              const wsId = `ws:${file}:${encodeURIComponent(fullPath)}`;
              builder.addNode({ id: wsId, name: `WS ${fullPath}`, type: 'websocket_event', file, line: fn.line, metadata: { framework: 'fastapi', path: fullPath } });
              builder.addEdge({ source: `file:${file}`, target: wsId, label: 'routes', provenance: 'EXTRACTED', detector: 'backend', file, line: fn.line });
              builder.addEdge({ source: wsId, target: fn.id, label: 'handles', provenance: 'RESOLVED', detector: 'backend', file, line: fn.line });
              counts.websocketEvents++;
            }
          }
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
          ? (routerInfo.computedPrefixes.size
            ? [...routerInfo.computedPrefixes]
            : routerInfo.mountPrefixes.size
              ? [...routerInfo.mountPrefixes].map(mp => joinRoutePaths(mp, routerInfo.ownPrefix))
              : [routerInfo.ownPrefix])
          : [''];

        const framework = routerInfo?.framework === 'flask-app' ? 'flask' : routerInfo?.framework === 'fastapi-app' ? 'fastapi' : (routerInfo?.framework ?? (decMethod === 'route' ? 'flask' : 'fastapi'));
        const subdomain = framework === 'flask' && typeof dec.kwargs?.subdomain === 'string' ? dec.kwargs.subdomain : '';
        // Router-level + route-level dependency wiring
        if (routerInfo?.inheritedDeps?.length) {
          for (const dep of routerInfo.inheritedDeps) {
            if (dep.nodeId !== fn.id) {
              builder.addEdge({
                source: fn.id, target: dep.nodeId, label: 'injects', provenance: 'RESOLVED',
                detector: 'backend', file, line: fn.line, metadata: { framework: 'fastapi', scope: 'router' },
              });
            }
          }
        }
        if (typeof dec.kwargs?.response_model === 'string') {
          const respModel = resolvePySymbol(file, dec.kwargs.response_model);
          if (respModel && respModel.nodeId !== fn.id) {
            builder.addEdge({
              source: fn.id, target: respModel.nodeId, label: 'returns_type', provenance: 'RESOLVED',
              detector: 'backend', file, line: fn.line, metadata: { framework: 'fastapi' },
            });
          }
        }
        for (const basePrefix of basePrefixes) {
          const fullPath = joinRoutePaths(basePrefix, rawPath);
          for (const method of methods) {
            const pathRouteId = `route:${file}:${method}:${encodeURIComponent(fullPath)}`;
            const baseRouteId = subdomain ? `${pathRouteId}:subdomain:${encodeURIComponent(subdomain)}` : pathRouteId;
            const owner = fn.scope ? `${fn.scope}.${receiver}` : receiver;
            if (!owners.has(baseRouteId)) owners.set(baseRouteId, new Set());
            owners.get(baseRouteId).add(owner);
            registrations.push({ baseRouteId, owner, method, fullPath, fn, framework, subdomain, routerKey: routerInfo?.key ?? null });
          }
        }
      }

      // FastAPI Depends(...) and Security(...) injection (default, Annotated, inline lambdas, factories, or decorator dependencies=[...])
      const emitDependencyLambda = (sourceFnId, lamLoc, lamName, lambdaCalls, depKind, slot, callLine) => {
        const lamId = emitLambda(file, sourceFnId, lamLoc, 'fastapi', lamName || '<lambda>');
        if (lamId !== sourceFnId) {
          builder.addEdge({
            source: sourceFnId,
            target: lamId,
            label: 'injects',
            provenance: 'EXTRACTED',
            detector: 'backend',
            file,
            line: callLine,
            metadata: { framework: 'fastapi', kind: depKind, anonymous: true, ...(slot ? { slot } : {}) },
          });
        }
        for (const lc of lambdaCalls ?? []) {
          if (lc.depLambda?.location) {
            const nestedId = emitLambda(file, lamId, lc.depLambda.location, 'fastapi', lc.depLambda.name || '<lambda>');
            if (nestedId !== lamId) {
              builder.addEdge({
                source: lamId, target: nestedId, label: 'injects', provenance: 'EXTRACTED',
                detector: 'backend', file, line: lc.line ?? callLine, metadata: { framework: 'fastapi', anonymous: true },
              });
            }
          } else if (lc.depArg) {
            const sym = resolvePySymbol(file, lc.depArg);
            if (sym && sym.nodeId !== lamId) {
              builder.addEdge({
                source: lamId, target: sym.nodeId, label: 'injects', provenance: 'RESOLVED',
                detector: 'backend', file, line: lc.line ?? callLine, metadata: { framework: 'fastapi' },
              });
            }
          } else if (lc.callee) {
            const sym = resolvePySymbol(file, lc.callee);
            if (sym && sym.nodeId !== lamId) {
              builder.addEdge({
                source: lamId, target: sym.nodeId, label: 'calls', provenance: 'RESOLVED',
                detector: 'backend', file, line: lc.line ?? callLine, metadata: { framework: 'fastapi' },
              });
            }
          }
        }
        return lamId;
      };

      for (const call of m.calls ?? []) {
        if (call.scopeId === fn.id && (call.method === 'Depends' || call.method === 'Security' || call.method.endsWith('.Depends') || call.method.endsWith('.Security'))) {
          const depKind = call.method.split('.').at(-1);
          if (call.viewLambda) {
            emitDependencyLambda(fn.id, call.viewLambda, call.lambdaName, call.lambdaCalls, depKind, call.slot, call.line);
          } else if (call.args?.[0]) {
            const dep = resolvePySymbol(file, call.args[0]);
            if (dep && dep.nodeId !== fn.id) {
              builder.addEdge({
                source: fn.id,
                target: dep.nodeId,
                label: 'injects',
                provenance: 'RESOLVED',
                detector: 'backend',
                file,
                line: call.line,
                metadata: { framework: 'fastapi', kind: depKind, ...(call.slot ? { slot: call.slot } : {}) },
              });
            }
          } else if (call.factoryCall) {
            const factory = resolvePySymbol(file, call.factoryCall);
            if (factory && factory.nodeId !== fn.id) {
              builder.addEdge({
                source: fn.id,
                target: factory.nodeId,
                label: 'injects',
                provenance: 'INFERRED',
                detector: 'backend',
                file,
                line: call.line,
                metadata: { framework: 'fastapi', kind: depKind, factory: true, ...(call.slot ? { slot: call.slot } : {}) },
              });
            }
          }
        }
      }
      // Request body / response model type references on FastAPI handler signatures
      for (const typeList of [...Object.values(fn.paramTypes ?? {}), ...(fn.returnTypes ? [fn.returnTypes] : [])]) {
        for (const tName of typeList ?? []) {
          const resolvedType = resolvePySymbol(file, tName);
          if (resolvedType && resolvedType.kind === 'class' && resolvedType.nodeId !== fn.id) {
            builder.addEdge({
              source: fn.id,
              target: resolvedType.nodeId,
              label: 'accepts_type',
              provenance: 'RESOLVED',
              detector: 'backend',
              file,
              line: fn.line,
              metadata: { framework: 'fastapi' },
            });
          }
        }
      }
    }

    // FastAPI dependency_overrides[orig_dep] = override_dep in non-production files
    for (const aa of m.attributeAssignments ?? []) {
      const chain = aa.targetChain ?? [];
      if (chain.length === 3 && chain[1] === 'dependency_overrides' && chain[2].startsWith('[') && !chain[2].includes('?')) {
        const origName = chain[2].slice(1, -1);
        const overrideName = aa.value?.chain?.join('.');
        const origSym = resolvePySymbol(file, origName);
        const overrideSym = overrideName ? resolvePySymbol(file, overrideName) : null;
        if (origSym && overrideSym && origSym.nodeId !== overrideSym.nodeId) {
          const ctx = contextOf(graph, file);
          const isProd = !ctx || ctx.category === 'production';
          builder.addEdge({
            source: overrideSym.nodeId,
            target: origSym.nodeId,
            label: isProd ? 'overrides' : 'substitutes',
            provenance: 'RESOLVED',
            detector: 'backend',
            file,
            line: aa.line,
            metadata: { framework: 'fastapi', kind: 'dependency_override', targetApp: chain[0] },
          });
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

    for (const { baseRouteId, owner, method, fullPath, fn, framework, subdomain, endpointOnly, routerKey } of registrations) {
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
      if (routerKey) {
        if (!allRoutesByRouter.has(routerKey)) allRoutesByRouter.set(routerKey, new Set());
        allRoutesByRouter.get(routerKey).add(routeId);
      }
      counts.endpoints++;
    }
  }

  for (const mw of fastApiMiddlewareNodes) {
    const scopeKeys = mw.routerKey && routers.has(mw.routerKey) ? collectDescendants(mw.routerKey) : null;
    if (!scopeKeys) continue;
    for (const targetRouterKey of scopeKeys) {
      for (const routeId of allRoutesByRouter.get(targetRouterKey) ?? []) {
        builder.addEdge({
          source: mw.id, target: routeId, label: 'intercepts', provenance: 'RESOLVED',
          detector: 'backend', file: mw.file, line: mw.line, metadata: { framework: 'fastapi' },
        });
      }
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
