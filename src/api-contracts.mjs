import path from 'node:path';
import ts from 'typescript';
import { ownerOf } from './applications.mjs';
import { contextOf } from './contexts.mjs';
import { normalizeRoutePath } from './detectors/route-paths.mjs';
import { canonicalLabel } from './schema.mjs';

const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const HTTP_REQ_LABELS = new Set(['fetches', 'submits_to', 'requests']);
const AST_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const NON_SUCCESS_STATUS = (code) => Number.isFinite(code) && code >= 400;

function getSourceFileCached(cache, file, text) {
  if (!file || text === undefined) return null;
  if (cache.has(file)) return cache.get(file);
  const ext = path.posix.extname(file).toLowerCase();
  if (!AST_EXTS.has(ext) || file.toLowerCase().endsWith('.d.ts')) {
    cache.set(file, null);
    return null;
  }
  const kind = ext === '.tsx' ? ts.ScriptKind.TSX
    : ext === '.jsx' ? ts.ScriptKind.JSX
    : ['.js', '.mjs', '.cjs'].includes(ext) ? ts.ScriptKind.JS
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, String(text), ts.ScriptTarget.Latest, true, kind);
  cache.set(file, sf);
  return sf;
}

function unwrapTs(node) {
  let cur = node;
  while (cur && (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur))
  )) {
    cur = cur.expression;
  }
  return cur;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

const ownerCache = new WeakMap();

function getAppOwnerMap(graph) {
  if (!graph || typeof graph !== 'object') return null;
  if (ownerCache.has(graph)) return ownerCache.get(graph);
  const byRouteOrFile = new Map();
  const nodeTypes = new Map();
  for (const n of graph.nodes ?? []) {
    nodeTypes.set(n.id, canonicalLabel(n.type));
  }
  const parentOf = new Map();
  for (const e of graph.edges ?? []) {
    const lbl = canonicalLabel(e.label);
    if (lbl === 'exposes' && String(e.source).startsWith('app:')) {
      byRouteOrFile.set(e.target, e.source);
    } else if (lbl === 'belongs_to') {
      // Edge direction in Weavex: OWNER -> FILE (target is child, source is parent)
      parentOf.set(e.target, e.source);
    }
  }
  for (const [child] of parentOf) {
    if (!child.startsWith('file:')) continue;
    let cur = child;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const t = nodeTypes.get(cur);
      if (t === 'application' || t === 'service') {
        byRouteOrFile.set(child, cur);
        break;
      }
      cur = parentOf.get(cur);
    }
  }
  ownerCache.set(graph, byRouteOrFile);
  return byRouteOrFile;
}

function resolveAppOwner(graph, routeNode) {
  if (!routeNode) return '';
  if (routeNode.application) return routeNode.application;
  if (routeNode.file && graph?._apps) {
    const hit = ownerOf(graph._apps, routeNode.file);
    if (hit) return hit;
  }
  const map = getAppOwnerMap(graph);
  if (map) {
    if (map.has(routeNode.id)) return map.get(routeNode.id);
    if (routeNode.file) {
      const fKey = `file:${clean(routeNode.file)}`;
      if (map.has(fKey)) return map.get(fKey);
    }
  }
  return '';
}

function routeIdentityKey(routeNode, graph) {
  const method = String(routeNode.method ?? 'ANY').toUpperCase();
  const routePath = String(routeNode.path ?? routeNode.name ?? '');
  const appOwner = resolveAppOwner(graph, routeNode);
  return `${appOwner}\0${method}\0${routePath}`;
}

function findHandlerDeclInSf(sf, fnNode) {
  if (!sf || !fnNode) return null;
  const targetLine = fnNode.line;
  const targetName = fnNode.name;
  let exact = null;
  let fallback = null;

  const visit = (node) => {
    if (exact) return;
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      const nodeLine = lineOf(sf, node);
      let nm = node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : null;
      let varLine = nodeLine;
      if (!nm && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        nm = node.parent.name.text;
        varLine = lineOf(sf, node.parent);
      }
      if (!nm && ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
        nm = node.parent.name.text;
        varLine = lineOf(sf, node.parent);
      }
      if (targetLine && (nodeLine === targetLine || varLine === targetLine || Math.abs(nodeLine - targetLine) <= 1)) {
        if (!targetName || nm === targetName || targetName === 'default' || targetName.startsWith('inline@')) {
          exact = node;
          return;
        }
      }
      if (targetName && nm === targetName && !fallback) fallback = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return exact ?? fallback;
}

/**
 * Locate the inline Express route handler AST `(req, res) => ...` registered at exactly
 * `routeNode.line` for the exact route method/path (GG-01). Fuzzy ±1-line matching used to
 * steal an adjacent route's callback and fabricate phantom contract diffs; when no exact
 * registration matches we return null (dynamic contract) instead of guessing.
 */
function findInlineRouteCallbackInSf(sf, routeNode) {
  if (!sf || !routeNode?.line) return null;
  const wantMethod = String(routeNode.method ?? '').toUpperCase();
  const wantPath = routeNode.path ? normalizeRoutePath(routeNode.path) : null;
  const ROUTE_METHODS = new Set(['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'all']);
  const methodMatches = (name) => {
    const m = name.toLowerCase();
    if (!ROUTE_METHODS.has(m)) return false;
    if (!wantMethod || wantMethod === 'ANY') return true;
    if (wantMethod === 'ALL') return m === 'all';
    return m === wantMethod.toLowerCase();
  };
  const pathMatches = (lit) => {
    if (!wantPath) return true; // no path recorded: exact line + method is the identity
    if (typeof lit !== 'string' || !lit) return false;
    const norm = normalizeRoutePath(lit);
    // Exact match, or the registration literal is a mount-prefixed suffix of the full path.
    return wantPath === norm || wantPath.endsWith(`/${norm.replace(/^\//, '')}`);
  };
  const staticPathArg = (call) => {
    const arg = call.arguments[0] ? unwrapTs(call.arguments[0]) : null;
    return arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : null;
  };
  let hit = null;
  const visit = (node) => {
    if (hit) return;
    if (ts.isCallExpression(node) && lineOf(sf, node) === routeNode.line) {
      const callee = unwrapTs(node.expression);
      if (ts.isPropertyAccessExpression(callee) && methodMatches(callee.name.text)) {
        // Direct `app.get('/path', handler)` or chained `app.route('/path').get(handler)`.
        const recv = unwrapTs(callee.expression);
        const chainedRoute = ts.isCallExpression(recv) && ts.isPropertyAccessExpression(recv.expression) &&
          recv.expression.name.text === 'route' ? recv : null;
        const pathLit = chainedRoute ? staticPathArg(chainedRoute) : staticPathArg(node);
        if (pathMatches(pathLit)) {
          for (let i = node.arguments.length - 1; i >= 0; i--) {
            const arg = unwrapTs(node.arguments[i]);
            if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) {
              hit = arg;
              return;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hit;
}

function extractObjectLiteralFields(objNode, sf, localObjects, localImports, sfCache, files, prefix = '', depth = 0, outFields = new Map(), seen = new Set()) {
  if (!objNode || depth > 2 || seen.has(objNode)) return { dynamic: false };
  seen.add(objNode);
  const expr = unwrapTs(objNode);
  if (!expr) return { dynamic: true };

  if (ts.isIdentifier(expr)) {
    const localVal = localObjects.get(expr.text);
    if (localVal) {
      return extractObjectLiteralFields(localVal, sf, localObjects, localImports, sfCache, files, prefix, depth, outFields, seen);
    }
    return { dynamic: true };
  }

  if (!ts.isObjectLiteralExpression(expr)) {
    return { dynamic: true };
  }

  let dynamic = false;
  for (const prop of expr.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      if (!key) { dynamic = true; continue; }
      const fullKey = prefix ? `${prefix}.${key}` : key;
      const rhs = unwrapTs(prop.initializer);
      const rhsText = rhs.getText(sf).replace(/\s+/g, ' ').trim();
      if (!outFields.has(fullKey)) outFields.set(fullKey, { rhs: rhsText, line: lineOf(sf, prop) });
      if (ts.isObjectLiteralExpression(rhs) && depth < 2) {
        const sub = extractObjectLiteralFields(rhs, sf, localObjects, localImports, sfCache, files, fullKey, depth + 1, outFields, seen);
        if (sub.dynamic) dynamic = true;
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const key = prop.name.text;
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (!outFields.has(fullKey)) outFields.set(fullKey, { rhs: key, line: lineOf(sf, prop) });
      const resolvedLocal = localObjects.get(key);
      if (resolvedLocal && ts.isObjectLiteralExpression(resolvedLocal) && depth < 2) {
        extractObjectLiteralFields(resolvedLocal, sf, localObjects, localImports, sfCache, files, fullKey, depth + 1, outFields, seen);
      }
    } else if (ts.isSpreadAssignment(prop)) {
      const spreadTarget = unwrapTs(prop.expression);
      const sub = extractObjectLiteralFields(spreadTarget, sf, localObjects, localImports, sfCache, files, prefix, depth, outFields, seen);
      if (sub.dynamic) dynamic = true;
    } else {
      dynamic = true;
    }
  }
  return { dynamic };
}

function getHttpStatusFromInit(initNode) {
  const u = unwrapTs(initNode);
  if (!u || !ts.isObjectLiteralExpression(u)) return null;
  for (const prop of u.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'status') {
      const val = unwrapTs(prop.initializer);
      if (ts.isNumericLiteral(val)) return Number(val.text);
    }
  }
  return null;
}

function collectBindingNames(pattern, outSet) {
  if (!pattern) return;
  if (ts.isIdentifier(pattern)) {
    outSet.add(pattern.text);
    return;
  }
  if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, outSet);
    }
  }
}

function resolveScopeValue(expr, scope, seen = new Set()) {
  let cur = unwrapTs(expr);
  while (cur && ts.isIdentifier(cur) && scope.has(cur.text) && !seen.has(cur.text)) {
    seen.add(cur.text);
    cur = unwrapTs(scope.get(cur.text));
  }
  return cur;
}

function isTrackableLocalValue(init) {
  return Boolean(init && (ts.isObjectLiteralExpression(init) || ts.isIdentifier(init) || ts.isCallExpression(init)));
}

function analyzeJsHandlerResponses(fnAst, sf, sfCache, files) {
  if (!fnAst) return null;
  const localObjects = new Map();
  const moduleObjects = new Map();
  const topLevelFunctions = new Map();
  const topLevelFunctionNodes = new Set();
  const moduleShadowed = new Set();
  const localFunctions = new Map();
  const shadowedFunctions = new Set();
  const nonFunctionShadowed = new Set();
  const branches = []; // Array<{ fields: Map<string, { rhs, line }>, dynamic: boolean, emptyDynamic: boolean }>

  for (const param of fnAst.parameters ?? []) {
    collectBindingNames(param.name, shadowedFunctions);
    collectBindingNames(param.name, nonFunctionShadowed);
  }

  const registerFunction = (map, name, fn, nodeSet = null) => {
    if (name && fn && (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn))) {
      map.set(name, fn);
      if (nodeSet) nodeSet.add(fn);
      return true;
    }
    return false;
  };

  // Index only directly declared file-local helpers. Imported and computed calls remain dynamic.
  for (const statement of sf?.statements ?? []) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      if (registerFunction(topLevelFunctions, statement.name.text, statement, topLevelFunctionNodes)) {
        registerFunction(localFunctions, statement.name.text, statement);
      }
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer ? unwrapTs(declaration.initializer) : null;
        if (ts.isIdentifier(declaration.name)) {
          const name = declaration.name.text;
          if (registerFunction(topLevelFunctions, name, init, topLevelFunctionNodes)) {
            registerFunction(localFunctions, name, init);
          } else {
            moduleShadowed.add(name);
            if (isTrackableLocalValue(init)) moduleObjects.set(name, init);
          }
        } else {
          collectBindingNames(declaration.name, moduleShadowed);
        }
      }
    }
  }
  for (const [k, v] of moduleObjects) localObjects.set(k, v);

  const shadowNestedBindings = (node, shadowedSet, objectMap, fnMap = null) => {
    if (!node) return;
    if (ts.isVariableDeclaration(node)) {
      const bound = new Set();
      collectBindingNames(node.name, bound);
      for (const name of bound) {
        shadowedSet.add(name);
        nonFunctionShadowed.add(name);
        objectMap.delete(name);
        if (fnMap) fnMap.delete(name);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      shadowedSet.add(node.name.text);
      nonFunctionShadowed.add(node.name.text);
      objectMap.delete(node.name.text);
      if (fnMap) fnMap.delete(node.name.text);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const bound = new Set();
      collectBindingNames(node.variableDeclaration.name, bound);
      for (const name of bound) {
        shadowedSet.add(name);
        nonFunctionShadowed.add(name);
        objectMap.delete(name);
        if (fnMap) fnMap.delete(name);
      }
    }
    if (!ts.isFunctionLike(node)) {
      ts.forEachChild(node, (child) => shadowNestedBindings(child, shadowedSet, objectMap, fnMap));
    }
  };

  if (fnAst.body && ts.isBlock(fnAst.body)) {
    for (const statement of fnAst.body.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        const name = statement.name.text;
        if (!nonFunctionShadowed.has(name)) {
          registerFunction(localFunctions, name, statement);
          shadowedFunctions.delete(name);
        }
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const init = declaration.initializer ? unwrapTs(declaration.initializer) : null;
          if (ts.isIdentifier(declaration.name)) {
            const name = declaration.name.text;
            if (isTrackableLocalValue(init)) localObjects.set(name, init);
            else localObjects.delete(name);
            if (!nonFunctionShadowed.has(name) && registerFunction(localFunctions, name, init)) {
              shadowedFunctions.delete(name);
            } else {
              shadowedFunctions.add(name);
              nonFunctionShadowed.add(name);
              localFunctions.delete(name);
            }
          } else {
            const bound = new Set();
            collectBindingNames(declaration.name, bound);
            for (const name of bound) {
              shadowedFunctions.add(name);
              nonFunctionShadowed.add(name);
              localObjects.delete(name);
              localFunctions.delete(name);
            }
          }
        }
      } else {
        shadowNestedBindings(statement, shadowedFunctions, localObjects, localFunctions);
      }
    }
  }

  const inspectPayload = (payloadNode, scope = localObjects, helperStack = [], shadowed = shadowedFunctions, fnMap = localFunctions) => {
    const expression = resolveScopeValue(payloadNode, scope);

    if (expression && ts.isCallExpression(expression) && ts.isIdentifier(unwrapTs(expression.expression))) {
      const helperName = unwrapTs(expression.expression).text;
      const helper = shadowed.has(helperName) ? null : fnMap.get(helperName);
      if (helper) {
        if (helperStack.length >= 3 || helperStack.includes(helper)) {
          branches.push({ fields: new Map(), dynamic: true, emptyDynamic: true });
          return;
        }

        // Top-level helpers must not inherit handler-local variables except via explicit arguments.
        const isTopLevel = topLevelFunctionNodes.has(helper);
        const helperScope = isTopLevel ? new Map(moduleObjects) : new Map(scope);
        const helperShadowed = isTopLevel ? new Set(moduleShadowed) : new Set(shadowed);
        const helperFns = isTopLevel ? new Map(topLevelFunctions) : new Map(fnMap);

        for (let index = 0; index < helper.parameters.length; index++) {
          const parameter = helper.parameters[index];
          const boundNames = new Set();
          collectBindingNames(parameter.name, boundNames);
          for (const name of boundNames) {
            helperShadowed.add(name);
            helperScope.delete(name);
            helperFns.delete(name);
          }
          if (ts.isIdentifier(parameter.name) && expression.arguments[index]) {
            const argExpr = resolveScopeValue(expression.arguments[index], scope);
            if (argExpr) helperScope.set(parameter.name.text, argExpr);
          }
        }

        const returns = [];
        const collectReturns = (part) => {
          if (!part) return;
          if (part !== helper && ts.isFunctionLike(part)) return;
          if (ts.isReturnStatement(part)) {
            returns.push(part.expression ?? null);
            return;
          }
          ts.forEachChild(part, collectReturns);
        };
        if (helper.body && ts.isBlock(helper.body)) collectReturns(helper.body);
        else if (helper.body) returns.push(helper.body);

        // Resolve only helper-body top-level aliases; nested-block declarations shadow safely.
        if (helper.body && ts.isBlock(helper.body)) {
          for (const statement of helper.body.statements) {
            if (ts.isFunctionDeclaration(statement) && statement.name) {
              registerFunction(helperFns, statement.name.text, statement);
              helperShadowed.delete(statement.name.text);
            } else if (ts.isVariableStatement(statement)) {
              for (const declaration of statement.declarationList.declarations) {
                const init = declaration.initializer ? unwrapTs(declaration.initializer) : null;
                if (ts.isIdentifier(declaration.name)) {
                  const name = declaration.name.text;
                  if (registerFunction(helperFns, name, init)) {
                    helperShadowed.delete(name);
                    helperScope.delete(name);
                  } else {
                    if (isTrackableLocalValue(init)) {
                      const resolvedInit = ts.isIdentifier(init) ? resolveScopeValue(init, helperScope) : init;
                      helperScope.set(name, resolvedInit ?? init);
                    } else {
                      helperScope.delete(name);
                    }
                    helperShadowed.add(name);
                    helperFns.delete(name);
                  }
                } else {
                  const bound = new Set();
                  collectBindingNames(declaration.name, bound);
                  for (const name of bound) {
                    helperShadowed.add(name);
                    helperScope.delete(name);
                    helperFns.delete(name);
                  }
                }
              }
            } else {
              shadowNestedBindings(statement, helperShadowed, helperScope, helperFns);
            }
          }
        }

        if (!returns.length) {
          branches.push({ fields: new Map(), dynamic: true, emptyDynamic: true });
          return;
        }
        for (const result of returns) {
          if (result) inspectPayload(result, helperScope, [...helperStack, helper], helperShadowed, helperFns);
          else branches.push({ fields: new Map(), dynamic: true, emptyDynamic: true });
        }
        return;
      }
    }

    const fields = new Map();
    const res = extractObjectLiteralFields(payloadNode, sf, scope, null, sfCache, files, '', 0, fields);
    branches.push({ fields, dynamic: Boolean(res.dynamic), emptyDynamic: Boolean(res.dynamic && fields.size === 0) });
  };

  const visit = (node) => {
    if (!node) return;
    if (node !== fnAst && ts.isFunctionLike(node)) return;

    if (ts.isCallExpression(node)) {
      const expr = unwrapTs(node.expression);
      if (ts.isPropertyAccessExpression(expr)) {
        const method = expr.name.text;
        const recv = unwrapTs(expr.expression);
        // Express: res.json({...}), res.send({...}), res.status(code).json({...})
        if (method === 'json' || method === 'send') {
          let isNonSuccess = false;
          if (ts.isCallExpression(recv) && ts.isPropertyAccessExpression(recv.expression) && recv.expression.name.text === 'status') {
            const stArg = unwrapTs(recv.arguments[0]);
            if (stArg && ts.isNumericLiteral(stArg) && NON_SUCCESS_STATUS(Number(stArg.text))) {
              isNonSuccess = true;
            }
          }
          // NextResponse.json(body, { status }) / Response.json(body, { status })
          if (method === 'json' && node.arguments.length >= 2) {
            const st = getHttpStatusFromInit(node.arguments[1]);
            if (NON_SUCCESS_STATUS(st)) isNonSuccess = true;
          }
          if (!isNonSuccess && node.arguments[0]) {
            inspectPayload(node.arguments[0]);
            return;
          }
          if (isNonSuccess) return;
        }
      }
    }

    if (ts.isReturnStatement(node) && node.expression && branches.length === 0) {
      const ret = unwrapTs(node.expression);
      if (ret && ts.isObjectLiteralExpression(ret)) {
        inspectPayload(ret);
        return;
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(fnAst.body ?? fnAst);

  // Handle concise arrow function returning object directly: `() => ({ ... })`
  if (!branches.length && fnAst.body && !ts.isBlock(fnAst.body)) {
    const bodyExpr = unwrapTs(fnAst.body);
    if (bodyExpr && ts.isObjectLiteralExpression(bodyExpr)) inspectPayload(bodyExpr);
  }

  if (!branches.length) return null;

  const nonEmptyBranches = branches.filter((b) => !b.emptyDynamic);
  const allDynamic = branches.every((b) => b.emptyDynamic);
  if (allDynamic) {
    return {
      dynamic: true,
      conditional: branches.length > 1,
      certainFields: new Set(),
      possibleFields: new Set(),
      fieldDetails: new Map(),
    };
  }

  const possibleFields = new Set();
  const fieldDetails = new Map();
  for (const b of nonEmptyBranches) {
    for (const [f, info] of b.fields) {
      possibleFields.add(f);
      if (!fieldDetails.has(f)) fieldDetails.set(f, info);
    }
  }
  // An unresolved branch is not evidence that a field is always present.
  const certainFields = new Set(
    [...possibleFields].filter((f) => branches.every((b) => b.fields.has(f))),
  );

  return {
    dynamic: branches.some((b) => b.dynamic),
    conditional: branches.length > 1,
    certainFields,
    possibleFields,
    fieldDetails,
  };
}

function analyzePythonHandlerResponses(handlerNode, sourceText, graph) {
  if (!handlerNode || !sourceText || !handlerNode.line) return null;
  const lines = sourceText.split(/\r?\n/);
  const start = Math.max(0, handlerNode.line - 1);
  const end = Math.min(lines.length, handlerNode.endLine ?? start + 40);
  const body = lines.slice(start, end).join('\n');

  const fields = new Map();
  // Match returned dict literal keys: return { "id": ..., "username": ... }
  const retMatches = body.matchAll(/\breturn\s*\{([\s\S]{0,600}?)\}/g);
  for (const m of retMatches) {
    const keyMatches = m[1].matchAll(/['"]([A-Za-z_]\w*)['"]\s*:\s*([^,\n}]+)/g);
    for (const km of keyMatches) {
      fields.set(km[1], { rhs: km[2].trim(), line: handlerNode.line });
    }
  }

  // Fallback to Pydantic response_model or returnType class in `_fileFacts[file].py`
  if (!fields.size && handlerNode.file) {
    const pyMeta = graph?._pythonMeta?.[clean(handlerNode.file)] ?? graph?._fileFacts?.[clean(handlerNode.file)]?.py;
    const fnMeta = (pyMeta?.functions ?? []).find((f) => f.id === handlerNode.id || f.name === handlerNode.name);
    const retTypes = fnMeta?.returnTypes ?? [];
    for (const rt of retTypes) {
      const cls = (pyMeta?.classes ?? []).find((c) => c.name === rt);
      for (const m of cls?.fields ?? []) {
        if (m.name && !m.name.startsWith('_')) fields.set(m.name, { rhs: m.name, line: m.line ?? cls.line });
      }
    }
  }

  if (!fields.size) return null;
  return {
    dynamic: false,
    conditional: false,
    certainFields: new Set(fields.keys()),
    possibleFields: new Set(fields.keys()),
    fieldDetails: fields,
  };
}

/**
 * Extract backend response field schemas for all route nodes in a graph.
 */
export function extractBackendContracts(graph, files = {}) {
  const contracts = new Map(); // routeKey -> { routeNode, ...schema }
  const cleanFiles = Object.create(null);
  for (const [k, v] of Object.entries(files ?? {})) cleanFiles[clean(k)] = String(v ?? '');
  const sfCache = new Map();

  const byId = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
  const handlesByRoute = new Map();
  for (const edge of graph?.edges ?? []) {
    if (canonicalLabel(edge.label) !== 'handles') continue;
    let list = handlesByRoute.get(edge.source);
    if (!list) handlesByRoute.set(edge.source, (list = []));
    const target = byId.get(edge.target);
    if (target) list.push(target);
  }

  for (const node of graph?.nodes ?? []) {
    if (canonicalLabel(node.type) !== 'route' || !node.file) continue;
    const file = clean(node.file);
    const text = cleanFiles[file];
    const key = routeIdentityKey(node, graph);
    const handlers = handlesByRoute.get(node.id) ?? [];

    let schema = null;
    if (text) {
      if (file.endsWith('.py')) {
        schema = analyzePythonHandlerResponses(handlers[0] ?? node, text, graph);
      } else {
        const sf = getSourceFileCached(sfCache, file, text);
        if (sf) {
          for (const h of handlers) {
            const hFile = clean(h.file ?? file);
            const hText = cleanFiles[hFile];
            const hSf = hFile === file ? sf : getSourceFileCached(sfCache, hFile, hText);
            const astFn = findHandlerDeclInSf(hSf, h);
            schema = analyzeJsHandlerResponses(astFn, hSf, sfCache, cleanFiles);
            if (schema) break;
          }
          if (!schema) {
            const inlineAst = findInlineRouteCallbackInSf(sf, node);
            schema = analyzeJsHandlerResponses(inlineAst, sf, sfCache, cleanFiles);
          }
        }
      }
    }

    contracts.set(key, {
      routeKey: key,
      routeNode: node,
      handlers,
      ...(schema ?? { dynamic: true, conditional: false, certainFields: new Set(), possibleFields: new Set(), fieldDetails: new Map() }),
    });
  }
  return contracts;
}

function collectResponseBindingsAndReads(fnAst, sf, targetHttpLine, assumeJson = false) {
  const reads = []; // { field, optional, line }
  if (!fnAst || !sf) return reads;

  const trackedVars = new Map(); // varName -> { prefix: string, isAxiosResponse: boolean, isResObj: boolean }

  const NON_HTTP_RESPONSE_METHODS = new Set(['json', 'text', 'blob', 'arrayBuffer', 'formData', 'clone', 'then', 'catch', 'finally']);
  const isMatchedCall = (node) => {
    if (!node || !ts.isCallExpression(node)) return false;
    if (!targetHttpLine) return false;
    if (ts.isPropertyAccessExpression(node.expression)) {
      const meth = node.expression.name.text;
      if (NON_HTTP_RESPONSE_METHODS.has(meth)) return false;
      const recv = unwrapTs(node.expression.expression);
      if (ts.isIdentifier(recv) && trackedVars.has(recv.text)) return false;
    }
    const ln = lineOf(sf, node);
    return Math.abs(ln - targetHttpLine) <= 2;
  };

  const recordDestructuredPattern = (pattern, prefix, optionalBase = false, line) => {
    if (!pattern || !ts.isObjectBindingPattern(pattern)) return;
    for (const el of pattern.elements) {
      if (el.dotDotDotToken) continue;
      const propName = el.propertyName
        ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
        : (ts.isIdentifier(el.name) ? el.name.text : null);
      if (!propName) continue;
      const fieldPath = prefix ? `${prefix}.${propName}` : propName;
      if (ts.isIdentifier(el.name)) {
        reads.push({ field: fieldPath, optional: optionalBase || Boolean(el.initializer), line });
      } else if (ts.isObjectBindingPattern(el.name)) {
        recordDestructuredPattern(el.name, fieldPath, optionalBase, line);
      }
    }
  };

  // Unwrap `await expr` & `.then(r => r.json())`
  const classifyJsonExpr = (expr) => {
    const u = unwrapTs(expr);
    if (!u) return null;
    if (ts.isAwaitExpression(u)) return classifyJsonExpr(u.expression);
    if (ts.isCallExpression(u)) {
      if (isMatchedCall(u)) {
        if (assumeJson) return { kind: 'json-data', prefix: '' };
        const callTxt = u.expression.getText(sf);
        const isAxios = /\baxios\b/i.test(callTxt) || /\.(?:get|post|put|patch|delete)$/i.test(callTxt);
        return isAxios ? { kind: 'axios-response' } : { kind: 'fetch-response' };
      }
      if (ts.isPropertyAccessExpression(u.expression)) {
        const meth = u.expression.name.text;
        const inner = unwrapTs(u.expression.expression);
        if (meth === 'json') {
          if (ts.isIdentifier(inner) && trackedVars.get(inner.text)?.isResObj) return { kind: 'json-data', prefix: '' };
          if (isMatchedCall(inner)) return { kind: 'json-data', prefix: '' };
          const c = classifyJsonExpr(inner);
          if (c?.kind === 'fetch-response') return { kind: 'json-data', prefix: '' };
        }
        if (meth === 'then' && ts.isCallExpression(inner) && isMatchedCall(inner)) {
          return { kind: 'json-data', prefix: '' };
        }
      }
    }
    if (ts.isPropertyAccessExpression(u)) {
      const inner = classifyJsonExpr(u.expression);
      if (inner?.kind === 'axios-response' && u.name.text === 'data') {
        return { kind: 'json-data', prefix: '' };
      }
      if (ts.isIdentifier(u.expression)) {
        const bound = trackedVars.get(u.expression.text);
        if (bound?.isAxiosResponse && u.name.text === 'data') return { kind: 'json-data', prefix: '' };
        if (bound && !bound.isResObj && !bound.isAxiosResponse) {
          return { kind: 'json-data', prefix: bound.prefix ? `${bound.prefix}.${u.name.text}` : u.name.text };
        }
      }
    }
    if (ts.isIdentifier(u) && trackedVars.has(u.text)) {
      const bound = trackedVars.get(u.text);
      if (bound.isResObj) return { kind: 'fetch-response' };
      if (bound.isAxiosResponse) return { kind: 'axios-response' };
      return { kind: 'json-data', prefix: bound.prefix };
    }
    return null;
  };

  // Multi-pass inside enclosing function so declarations bind cleanly before reads
  const walk = (node) => {
    if (!node) return;
    if (node !== fnAst && ts.isFunctionLike(node) && !ts.isArrowFunction(node)) return;

    if (ts.isVariableDeclaration(node) && node.initializer) {
      const cls = classifyJsonExpr(node.initializer);
      const ln = lineOf(sf, node);
      if (cls) {
        if (ts.isIdentifier(node.name)) {
          if (cls.kind === 'fetch-response') trackedVars.set(node.name.text, { isResObj: true, prefix: '' });
          else if (cls.kind === 'axios-response') trackedVars.set(node.name.text, { isAxiosResponse: true, prefix: '' });
          else if (cls.kind === 'json-data') trackedVars.set(node.name.text, { prefix: cls.prefix ?? '' });
        } else if (ts.isObjectBindingPattern(node.name)) {
          if (cls.kind === 'axios-response') {
            for (const el of node.name.elements) {
              const pn = el.propertyName?.text ?? el.name?.text;
              if (pn === 'data') {
                if (ts.isIdentifier(el.name)) trackedVars.set(el.name.text, { prefix: '' });
                else if (ts.isObjectBindingPattern(el.name)) recordDestructuredPattern(el.name, '', false, ln);
              }
            }
          } else if (cls.kind === 'json-data') {
            recordDestructuredPattern(node.name, cls.prefix ?? '', false, ln);
          }
        }
      }
    }

    // Track property accesses on tracked JSON variables: `user.username`, `user?.username`, `user.profile.avatar`, `res.data.username`
    if (ts.isPropertyAccessExpression(node)) {
      const ln = lineOf(sf, node);
      const prop = node.name.text;
      // Only a plain `=` assignment LHS is a write, not a read (GG-02). Comparison/logical
      // operators (`d.username === 'ada'`, `d.username || x`) still READ the field.
      const isOuterPartOfAssignLhs = ts.isBinaryExpression(node.parent) &&
        node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.parent.left === node;
      // A base read that feeds an optional chain (`d.nick?.length`, `d.cb?.()`, `d.arr?.[0]`)
      // cannot throw when the field is missing, so it is an optional read (GG-06).
      const parent = node.parent;
      const isOptionalChainReceiver = Boolean(parent && (
        (ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.questionDotToken) ||
        (ts.isCallExpression(parent) && parent.expression === node && parent.questionDotToken) ||
        (ts.isElementAccessExpression(parent) && parent.expression === node && parent.questionDotToken)
      ));
      if (!isOuterPartOfAssignLhs) {
        const expr = unwrapTs(node.expression);
        if (ts.isIdentifier(expr) && trackedVars.has(expr.text)) {
          const bound = trackedVars.get(expr.text);
          if (!bound.isResObj && !bound.isAxiosResponse) {
            const fieldPath = bound.prefix ? `${bound.prefix}.${prop}` : prop;
            reads.push({
              field: fieldPath,
              optional: Boolean(node.questionDotToken) || isOptionalChainReceiver,
              line: ln,
            });
          } else if (bound.isAxiosResponse && prop === 'data' && ts.isPropertyAccessExpression(node.parent)) {
            const parentProp = node.parent.name.text;
            reads.push({
              field: parentProp,
              optional: Boolean(node.questionDotToken || node.parent.questionDotToken),
              line: ln,
            });
          }
        } else if (ts.isPropertyAccessExpression(expr)) {
          const baseIdent = unwrapTs(expr.expression);
          if (ts.isIdentifier(baseIdent) && trackedVars.has(baseIdent.text)) {
            const bound = trackedVars.get(baseIdent.text);
            if (!bound.isResObj && !bound.isAxiosResponse) {
              const nestedField = `${bound.prefix ? `${bound.prefix}.` : ''}${expr.name.text}.${prop}`;
              reads.push({
                field: nestedField,
                optional: Boolean(node.questionDotToken || expr.questionDotToken),
                line: ln,
              });
            }
          }
        }
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(fnAst.body ?? fnAst);

  // Deduplicate reads on same field & line
  const dedup = new Map();
  for (const r of reads) {
    const k = `${r.field}\0${r.line}`;
    const prev = dedup.get(k);
    if (!prev || (!r.optional && prev.optional)) dedup.set(k, r);
  }
  return [...dedup.values()];
}

/**
 * Extract frontend/client consumers and the response fields they read for every route.
 */
export function extractFrontendConsumers(graph, files = {}) {
  const byRouteKey = new Map(); // routeKey -> Array<{ consumerId, consumerName, file, line, field, optional, context }>
  const cleanFiles = Object.create(null);
  for (const [k, v] of Object.entries(files ?? {})) cleanFiles[clean(k)] = String(v ?? '');
  const sfCache = new Map();
  const byId = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));

  // Collect callers of API wrapper functions in case component calls wrapper -> fetch()
  const callersByCallee = new Map();
  for (const edge of graph?.edges ?? []) {
    const lbl = canonicalLabel(edge.label);
    if (lbl === 'calls' || lbl === 'invokes_action') {
      let list = callersByCallee.get(edge.target);
      if (!list) callersByCallee.set(edge.target, (list = []));
      const src = byId.get(edge.source);
      if (src) list.push({ node: src, line: edge.line ?? src.line });
    }
  }

  for (const edge of graph?.edges ?? []) {
    if (!HTTP_REQ_LABELS.has(canonicalLabel(edge.label))) continue;
    const routeNode = byId.get(edge.target);
    if (!routeNode || canonicalLabel(routeNode.type) !== 'route') continue;
    const consumer = byId.get(edge.source);
    if (!consumer || !consumer.file) continue;

    const rKey = routeIdentityKey(routeNode, graph);
    let bucket = byRouteKey.get(rKey);
    if (!bucket) byRouteKey.set(rKey, (bucket = []));

    const file = clean(consumer.file);
    const sf = getSourceFileCached(sfCache, file, cleanFiles[file]);
    const fnAst = findHandlerDeclInSf(sf, consumer);
    const reads = collectResponseBindingsAndReads(fnAst, sf, edge.line ?? consumer.line);
    const ctx = contextOf(graph, file)?.category ?? 'production';

    if (reads.length) {
      for (const r of reads) {
        bucket.push({
          routeKey: rKey,
          consumerId: consumer.id,
          consumerName: consumer.name ?? consumer.id,
          file,
          line: r.line,
          field: r.field,
          optional: r.optional,
          context: ctx,
          edgeLabel: edge.label,
        });
      }
    } else {
      // Record route-level consumer even when no specific JSON property access was extracted
      bucket.push({
        routeKey: rKey,
        consumerId: consumer.id,
        consumerName: consumer.name ?? consumer.id,
        file,
        line: edge.line ?? consumer.line ?? 1,
        field: null,
        optional: false,
        context: ctx,
        edgeLabel: edge.label,
      });
    }

    // 1-hop wrapper callers: if consumer is an API client wrapper, check components calling it
    for (const callerInfo of callersByCallee.get(consumer.id) ?? []) {
      const cNode = callerInfo.node;
      if (!cNode.file) continue;
      const cFile = clean(cNode.file);
      const cSf = getSourceFileCached(sfCache, cFile, cleanFiles[cFile]);
      const cAst = findHandlerDeclInSf(cSf, cNode);
      const cCtx = contextOf(graph, cFile)?.category ?? 'production';
      if (!cAst || !cSf) continue;

      // Locate call expression inside caller calling `consumer.name`
      let callLine = callerInfo.line;
      const visitFindCall = (nd) => {
        if (ts.isCallExpression(nd) && ts.isIdentifier(nd.expression) && nd.expression.text === consumer.name) {
          callLine = lineOf(cSf, nd);
        }
        ts.forEachChild(nd, visitFindCall);
      };
      if (consumer.name) visitFindCall(cAst);
      const wrapperReads = collectResponseBindingsAndReads(cAst, cSf, callLine, true);
      for (const r of wrapperReads) {
        bucket.push({
          routeKey: rKey,
          consumerId: cNode.id,
          consumerName: cNode.name ?? cNode.id,
          file: cFile,
          line: r.line,
          field: r.field,
          optional: r.optional,
          context: cCtx,
          edgeLabel: 'calls->' + edge.label,
        });
      }
    }
  }

  return byRouteKey;
}

/**
 * True when `text` issues an actual HTTP request referencing `routePath` (GG-05):
 * a fetch/axios/HTTP-verb call with a static string argument containing the route path.
 * A bare substring mention (comment, identifier, unrelated URL) is NOT a request reference.
 */
const REQUEST_METHOD_NAMES = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request', 'fetch']);
const REQUEST_RECEIVER_RE = /axios|https?|api|client|request|fetch|superagent|ajax|jquery|\$|\bky\b|\bgot\b/i;

function staticStringText(arg) {
  const u = unwrapTs(arg);
  if (!u) return null;
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text;
  if (ts.isTemplateExpression(u)) {
    let text = u.head.text;
    for (const span of u.templateSpans) text += span.literal.text;
    return text;
  }
  return null;
}

function hasRequestReferenceToRoute(text, file, routePath) {
  if (typeof text !== 'string' || !routePath) return false;
  const mentionsPath = (s) => typeof s === 'string' && (routePath.length > 1 ? s.includes(routePath) : s === routePath);
  const sf = getSourceFileCached(new Map(), file, text);
  if (sf) {
    let found = false;
    const visit = (node) => {
      if (found) return;
      if (ts.isCallExpression(node)) {
        const callee = unwrapTs(node.expression);
        let isRequest = false;
        if (ts.isIdentifier(callee)) {
          isRequest = callee.text === 'fetch';
        } else if (ts.isPropertyAccessExpression(callee)) {
          const meth = callee.name.text.toLowerCase();
          isRequest = REQUEST_METHOD_NAMES.has(meth) &&
            (meth === 'fetch' || meth === 'request' || REQUEST_RECEIVER_RE.test(callee.expression.getText(sf)));
        }
        if (isRequest && node.arguments.some((arg) => mentionsPath(staticStringText(arg)))) {
          found = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }
  // Non-JS/TS consumer files (e.g. Python requests/httpx): require a request call and the
  // route path on the same line instead of a bare substring anywhere in the file.
  return text.split(/\r?\n/).some((line) =>
    mentionsPath(line) && /\bfetch\s*\(|\baxios\b|\.\s*(?:get|post|put|patch|delete|request)\s*\(/.test(line));
}

/**
 * Compare backend API contracts & frontend consumer field reads between BEFORE and AFTER snapshots.
 * Enforces safeguards: optional chaining confidence, additive fields = INFO, dynamic ambiguity = uncertain,
 * updated consumers cleared, unused removals separated from broken consumer findings, RHS-backed rename hints.
 */
export function diffApiContracts({ beforeGraph, beforeFiles = {}, afterGraph, afterFiles = {} }) {
  const beforeContracts = extractBackendContracts(beforeGraph, beforeFiles);
  const afterContracts = extractBackendContracts(afterGraph, afterFiles);
  const afterConsumers = extractFrontendConsumers(afterGraph, afterFiles);
  const beforeConsumers = extractFrontendConsumers(beforeGraph, beforeFiles);

  const findings = [];
  const contractDiffs = [];

  for (const [rKey, beforeC] of beforeContracts) {
    const afterC = afterContracts.get(rKey);
    const route = beforeC.routeNode;
    const method = route.method ?? 'ANY';
    const routePath = route.path ?? route.name ?? rKey;
    const consumersAfter = afterConsumers.get(rKey) ?? [];
    const consumersBefore = beforeConsumers.get(rKey) ?? [];

    // 1. Removed endpoint (or HTTP method changed on same path)
    if (!afterC) {
      // Check if endpoint moved to a different HTTP method at same path/app
      const samePathNewMethod = [...afterContracts.values()].find((ac) =>
        (ac.routeNode.path ?? ac.routeNode.name) === routePath &&
        resolveAppOwner(afterGraph, ac.routeNode) === resolveAppOwner(beforeGraph, route) &&
        ac.routeNode.method !== method,
      );

      // Surviving consumers (GG-05): AFTER request edges are direct evidence. Otherwise a
      // BEFORE consumer only survives strongly when its file still issues a verified request
      // to this route; bare path-substring mentions are weak references with downgraded
      // confidence/severity so they cannot fabricate a HIGH confirmed block.
      const survivingStrong = [];
      const survivingWeak = [];
      if (consumersAfter.length) {
        survivingStrong.push(...consumersAfter);
      } else {
        const lastSegment = routePath.split('/').at(-1);
        for (const bc of consumersBefore) {
          const afterText = afterFiles[bc.file];
          if (typeof afterText !== 'string') continue;
          if (hasRequestReferenceToRoute(afterText, bc.file, routePath)) survivingStrong.push(bc);
          else if (lastSegment && afterText.includes(lastSegment)) survivingWeak.push(bc);
        }
      }
      const surviving = [...survivingStrong, ...survivingWeak];
      const prodConsumers = survivingStrong.filter((c) => c.context === 'production');
      const weakOnly = survivingStrong.length === 0 && survivingWeak.length > 0;

      if (samePathNewMethod) {
        const severity = prodConsumers.length ? 'HIGH' : surviving.length ? 'MEDIUM' : 'LOW';
        findings.push({
          id: `contract:method-changed:${rKey}`,
          category: 'api-method-changed',
          severity,
          confidence: prodConsumers.length ? 'confirmed' : 'inferred',
          title: `HTTP method changed: ${method} ${routePath} → ${samePathNewMethod.routeNode.method} ${routePath}`,
          explanation: surviving.length
            ? `Endpoint method changed while ${surviving.length} consumer reference(s) may still use ${method}.`
            : `Endpoint method changed from ${method} to ${samePathNewMethod.routeNode.method} with no detected consumers.`,
          file: samePathNewMethod.routeNode.file ?? route.file ?? null,
          line: samePathNewMethod.routeNode.line ?? route.line ?? null,
          before: { method, path: routePath, routeId: route.id },
          after: { method: samePathNewMethod.routeNode.method, path: routePath, routeId: samePathNewMethod.routeNode.id },
          nodeIds: [samePathNewMethod.routeNode.id, ...surviving.map((c) => c.consumerId)],
          consumers: surviving.map((c) => ({
            id: c.consumerId,
            name: c.consumerName,
            file: c.file,
            line: c.line,
            context: c.context,
          })),
          remediation: `Update callers to use ${samePathNewMethod.routeNode.method} ${routePath} or keep backwards-compatible routing.`,
        });
      } else if (surviving.length) {
        findings.push({
          id: `contract:removed-endpoint:${rKey}`,
          category: 'api-endpoint-removed',
          severity: weakOnly ? 'MEDIUM' : prodConsumers.length ? 'HIGH' : 'MEDIUM',
          confidence: weakOnly ? 'inferred' : 'confirmed',
          title: `Removed endpoint with surviving consumers: ${method} ${routePath}`,
          explanation: weakOnly
            ? `${method} ${routePath} was removed; ${surviving.length} former consumer file(s) still mention "${routePath.split('/').at(-1)}" but no verified request call to the endpoint was found (reference unconfirmed).`
            : `${method} ${routePath} was removed while ${surviving.length} consumer reference(s) still target it.`,
          file: route.file ?? null,
          line: route.line ?? null,
          before: { method, path: routePath, routeId: route.id },
          after: null,
          nodeIds: [route.id, ...surviving.map((c) => c.consumerId)],
          consumers: surviving.map((c) => ({
            id: c.consumerId,
            name: c.consumerName,
            file: c.file,
            line: c.line,
            context: c.context,
          })),
          remediation: `Restore ${method} ${routePath} or update all frontend/client callers.`,
        });
      }
      continue;
    }

    // 2. Compare response field schemas on matching endpoint
    if (beforeC.possibleFields.size === 0) continue;

    // Safeguard: if after response became completely dynamic/unresolvable, report uncertainty without fabricating removed fields
    if (afterC.dynamic && afterC.possibleFields.size === 0) {
      findings.push({
        id: `contract:uncertain:${rKey}`,
        category: 'api-contract-uncertain',
        severity: 'MEDIUM',
        confidence: 'uncertain',
        title: `Dynamic response shape on ${method} ${routePath}`,
        explanation: `Response shape for ${method} ${routePath} became dynamic/unresolvable; compatibility with existing consumers cannot be statically verified.`,
        file: afterC.routeNode.file ?? null,
        line: afterC.routeNode.line ?? null,
        before: { fields: [...beforeC.possibleFields].sort() },
        after: { dynamic: true },
        nodeIds: [afterC.routeNode.id, ...consumersAfter.map((c) => c.consumerId)],
        consumers: consumersAfter.filter((c) => c.field).map((c) => ({
          id: c.consumerId,
          name: c.consumerName,
          file: c.file,
          line: c.line,
          field: c.field,
          context: c.context,
        })),
      });
      continue;
    }

    const removedFields = [...beforeC.possibleFields].filter((f) => !afterC.possibleFields.has(f)).sort();
    const addedFields = [...afterC.possibleFields].filter((f) => !beforeC.possibleFields.has(f)).sort();

    // Strong RHS rename correlation (only suggest rename when RHS expression matches cleanly or 1-to-1)
    const renameHintFor = (remField) => {
      const oldInfo = beforeC.fieldDetails.get(remField);
      if (!oldInfo?.rhs) return null;
      const rhsMatches = addedFields.filter((af) => afterC.fieldDetails.get(af)?.rhs === oldInfo.rhs);
      if (rhsMatches.length === 1) return rhsMatches[0];
      return null;
    };

    if (removedFields.length || addedFields.length) {
      contractDiffs.push({
        routeId: afterC.routeNode.id,
        method,
        path: routePath,
        removedFields,
        addedFields,
        conditional: afterC.conditional || beforeC.conditional,
      });
    }

    for (const remField of removedFields) {
      const renameHint = renameHintFor(remField);
      // Match surviving AFTER consumers that still read `remField` (or parent if nested like `profile.avatar`)
      const staleConsumers = consumersAfter.filter((c) =>
        c.field && (c.field === remField || c.field.startsWith(`${remField}.`)),
      );

      if (staleConsumers.length) {
        const prodRequired = staleConsumers.filter((c) => c.context === 'production' && !c.optional);
        const anyRequired = staleConsumers.some((c) => !c.optional);
        const conditional = beforeC.conditional || afterC.conditional || afterC.dynamic;
        const severity = (prodRequired.length && !conditional) ? 'CRITICAL'
          : anyRequired ? 'HIGH'
          : 'MEDIUM';
        const confidence = conditional ? 'inferred' : anyRequired ? 'confirmed' : 'potential';

        findings.push({
          id: `contract:removed-field:${rKey}:${remField}`,
          category: 'api-contract-breaking',
          severity,
          confidence,
          title: `Potential breaking API contract change: ${method} ${routePath} removed "${remField}"`,
          explanation: [
            `${method} ${routePath} removed response field \`${remField}\`${renameHint ? ` (possible rename: \`${remField}\` → \`${renameHint}\`)` : ''}.`,
            `${staleConsumers.length} surviving consumer(s) still read \`${remField}\` without being updated.`,
            conditional ? 'Note: backend has conditional response branches.' : '',
          ].filter(Boolean).join(' '),
          file: afterC.routeNode.file ?? route.file ?? null,
          line: beforeC.fieldDetails.get(remField)?.line ?? afterC.routeNode.line ?? null,
          before: { field: remField, ...(beforeC.fieldDetails.get(remField) ?? {}) },
          after: {
            removedField: remField,
            ...(renameHint ? { suggestedRename: renameHint } : {}),
            remainingFields: [...afterC.possibleFields].sort(),
          },
          nodeIds: [afterC.routeNode.id, ...new Set(staleConsumers.map((c) => c.consumerId))],
          consumers: staleConsumers.map((c) => ({
            id: c.consumerId,
            name: c.consumerName,
            file: c.file,
            line: c.line,
            field: c.field,
            optional: c.optional,
            context: c.context,
          })),
          remediation: renameHint
            ? `Update consumer reads from \`${remField}\` to \`${renameHint}\` or restore \`${remField}\` in ${method} ${routePath}.`
            : `Restore \`${remField}\` on ${method} ${routePath} or migrate affected consumers.`,
        });
      } else {
        // Removed field with NO surviving consumer reads (either unused or consumers were updated together!)
        findings.push({
          id: `contract:unused-removed-field:${rKey}:${remField}`,
          category: 'api-contract-unused-field',
          severity: 'LOW',
          confidence: 'confirmed',
          title: `Removed response field "${remField}" on ${method} ${routePath} (no stale consumers detected)`,
          explanation: `${method} ${routePath} removed field \`${remField}\`${renameHint ? ` (likely renamed to \`${renameHint}\`)` : ''}, and no surviving un-migrated consumers reading \`${remField}\` were found.`,
          file: afterC.routeNode.file ?? null,
          line: afterC.routeNode.line ?? null,
          before: { field: remField },
          after: { remainingFields: [...afterC.possibleFields].sort(), ...(renameHint ? { suggestedRename: renameHint } : {}) },
          nodeIds: [afterC.routeNode.id],
          consumers: [],
        });
      }
    }

    for (const addField of addedFields) {
      findings.push({
        id: `contract:added-field:${rKey}:${addField}`,
        category: 'api-contract-additive',
        severity: 'INFO',
        confidence: 'confirmed',
        title: `Added response field "${addField}" on ${method} ${routePath}`,
        explanation: `${method} ${routePath} added non-breaking response field \`${addField}\`.`,
        file: afterC.routeNode.file ?? null,
        line: afterC.fieldDetails.get(addField)?.line ?? afterC.routeNode.line ?? null,
        before: null,
        after: { field: addField },
        nodeIds: [afterC.routeNode.id],
        consumers: [],
      });
    }
  }

  return { contractDiffs, findings };
}
