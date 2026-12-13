import path from 'node:path';
import ts from 'typescript';
import { applicationModel, ownerOf } from '../applications.mjs';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { syntaxProgramFor } from '../typescript.mjs';

const DETECTOR = 'frontend';
const FRONTEND_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const REACT_BUILTIN_HOOKS = new Set([
  'useState', 'useEffect', 'useContext', 'useReducer', 'useCallback', 'useMemo',
  'useRef', 'useImperativeHandle', 'useLayoutEffect', 'useDebugValue',
  'useDeferredValue', 'useTransition', 'useId', 'useSyncExternalStore',
  'useInsertionEffect', 'useActionState', 'useOptimistic', 'useFormStatus', 'use',
]);

const cleanPath = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');

const isJsxNode = (node) =>
  ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);

const isFunctionLike = (node) =>
  ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);

const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

function hasModifier(node, kind) {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function getDirectiveAtTop(statements) {
  for (const stmt of statements) {
    if (!ts.isExpressionStatement(stmt) || !ts.isStringLiteral(stmt.expression)) break;
    const text = stmt.expression.text.trim();
    if (text === 'use client') return 'client';
    if (text === 'use server') return 'server';
  }
  return null;
}

function hasInlineUseServer(fnNode) {
  if (!fnNode?.body || !ts.isBlock(fnNode.body)) return false;
  return getDirectiveAtTop(fnNode.body.statements) === 'server';
}

function isExportedDecl(node) {
  if (hasModifier(node, ts.SyntaxKind.ExportKeyword)) return true;
  if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent)) {
    return hasModifier(node.parent.parent, ts.SyntaxKind.ExportKeyword);
  }
  return false;
}

function isDefaultExport(node) {
  if (hasModifier(node, ts.SyntaxKind.ExportKeyword) && hasModifier(node, ts.SyntaxKind.DefaultKeyword)) {
    return true;
  }
  return false;
}

function unwrapExpr(node) {
  let curr = node;
  while (curr && (ts.isParenthesizedExpression(curr) || ts.isAsExpression(curr) || ts.isSatisfiesExpression(curr) || ts.isNonNullExpression(curr))) {
    curr = curr.expression;
  }
  return curr;
}

function staticString(node) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  return null;
}

function normalizeAppRoute(rawSegments) {
  const kept = rawSegments.filter((seg) => seg && !/^\(.*\)$/.test(seg) && !seg.startsWith('@'));
  return '/' + kept.join('/');
}

function normalizePagesRoute(rawPath) {
  let route = rawPath.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
  if (route === 'index' || route === '/index') return '/';
  route = route.replace(/\/index$/i, '');
  return route.startsWith('/') ? route : '/' + route;
}

function matchRoutePattern(targetPath, pageRoute) {
  const cleanTarget = targetPath.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  const cleanRoute = pageRoute.replace(/\/+$/, '') || '/';
  if (cleanTarget === cleanRoute) return { matched: true, exact: true };

  const targetSegs = cleanTarget === '/' ? [] : cleanTarget.slice(1).split('/');
  const routeSegs = cleanRoute === '/' ? [] : cleanRoute.slice(1).split('/');

  let i = 0;
  let j = 0;
  while (i < routeSegs.length) {
    const r = routeSegs[i];
    if (/^\[\[\.\.\..+\]\]$/.test(r)) {
      return { matched: true, exact: false };
    }
    if (/^\[\.\.\..+\]$/.test(r)) {
      return { matched: j < targetSegs.length, exact: false };
    }
    if (j >= targetSegs.length) return { matched: false, exact: false };
    if (/^\[.+\]$/.test(r)) {
      i += 1;
      j += 1;
      continue;
    }
    if (r !== targetSegs[j]) return { matched: false, exact: false };
    i += 1;
    j += 1;
  }
  return { matched: j === targetSegs.length, exact: false };
}

function containsJsxReturn(fnNode) {
  if (!fnNode?.body) return false;
  if (!ts.isBlock(fnNode.body)) {
    let found = false;
    const scanExpr = (node) => {
      if (found) return;
      if (isJsxNode(node)) { found = true; return; }
      if (isFunctionLike(node) || ts.isClassLike(node)) return;
      ts.forEachChild(node, scanExpr);
    };
    scanExpr(fnNode.body);
    return found;
  }
  let found = false;
  const scan = (node) => {
    if (found) return;
    if (ts.isReturnStatement(node) && node.expression) {
      const scanRet = (sub) => {
        if (found) return;
        if (isJsxNode(sub)) { found = true; return; }
        if (isFunctionLike(sub) || ts.isClassLike(sub)) return;
        ts.forEachChild(sub, scanRet);
      };
      scanRet(node.expression);
      return;
    }
    if (isFunctionLike(node) || ts.isClassLike(node)) return;
    ts.forEachChild(node, scan);
  };
  scan(fnNode.body);
  return found;
}

function isReactClassComponent(classNode) {
  if (!classNode.heritageClauses) return false;
  for (const clause of classNode.heritageClauses) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      const expr = type.expression;
      const text = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : '';
      if (text === 'Component' || text === 'PureComponent') {
        const hasRender = classNode.members.some(
          (m) => ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name) && m.name.text === 'render'
        );
        if (hasRender) return true;
      }
    }
  }
  return false;
}

function callsHookInside(fnNode) {
  if (!fnNode?.body) return false;
  let found = false;
  const scan = (node) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;
      if (name && (REACT_BUILTIN_HOOKS.has(name) || /^use[A-Z]/.test(name))) {
        found = true;
        return;
      }
    }
    if (node !== fnNode && (isFunctionLike(node) || ts.isClassLike(node))) return;
    ts.forEachChild(node, scan);
  };
  scan(fnNode.body);
  return found;
}

function usesFetchOrAxios(fnNode, axiosIdentifiers) {
  if (!fnNode?.body) return null;
  let lib = null;
  const scan = (node) => {
    if (lib) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'fetch') {
        lib = 'fetch';
        return;
      }
      if (ts.isIdentifier(callee) && axiosIdentifiers.has(callee.text)) {
        lib = 'axios';
        return;
      }
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && axiosIdentifiers.has(callee.expression.text)) {
        lib = 'axios';
        return;
      }
    }
    if (node !== fnNode && isFunctionLike(node)) return;
    ts.forEachChild(node, scan);
  };
  scan(fnNode.body);
  return lib;
}

function tagNode(node, tag) {
  if (!node) return;
  node.tags ??= [];
  if (!node.tags.includes(tag)) node.tags.push(tag);
}

function setNodeMeta(node, patch) {
  if (!node) return;
  node.metadata = { ...(node.metadata ?? {}), ...patch };
}

function getExportNameFromStmt(stmt) {
  if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
    return stmt.name?.text ?? (isDefaultExport(stmt) ? 'default' : null);
  }
  if (ts.isVariableStatement(stmt)) {
    return stmt.declarationList.declarations
      .filter((d) => ts.isIdentifier(d.name))
      .map((d) => d.name.text);
  }
  return null;
}

function getBaseUrlFromObjectLiteral(obj) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) ? prop.name.text : ts.isStringLiteral(prop.name) ? prop.name.text : null;
      if (key === 'baseURL' || key === 'baseUrl') {
        return staticString(prop.initializer);
      }
    }
  }
  return null;
}

/**
 * Detect React, Next.js App/Pages Router, client/server boundaries, hooks,
 * context providers/consumers, Zustand/Redux stores, API clients, and
 * frontend architecture relationships.
 */
export function detectFrontend(files, graph, builder, options = {}) {
  const counts = {
    boundaries: 0,
    pages: 0,
    layouts: 0,
    components: 0,
    hooks: 0,
    providers: 0,
    stores: 0,
    serverActions: 0,
    apiClients: 0,
    edges: 0,
  };

  if (!graph || !builder) return counts;
  const input = Object.fromEntries(
    Object.entries(files ?? {}).map(([file, source]) => [cleanPath(file), String(source)])
  );
  const program = syntaxProgramFor(input, graph);
  if (!program) return counts;
  const checker = program.getTypeChecker?.() ?? null;
  const jsStruct = graph._jsStructural ?? null;
  const cwd = process.cwd();

  // Index existing declaration nodes by (file, line, name) to avoid duplicates.
  const declByLoc = new Map();
  const declByFileAndName = new Map();
  const defaultExportNodeByFile = new Map();
  for (const node of builder.nodes.values()) {
    if (!node.file || node.type === 'file') continue;
    const file = cleanPath(node.file);
    if (node.line != null && node.name) {
      const key = `${file}\0${node.line}\0${node.name}`;
      const list = declByLoc.get(key) ?? [];
      list.push(node);
      declByLoc.set(key, list);
    }
    if (node.name) {
      const fkey = `${file}\0${node.name}`;
      const list = declByFileAndName.get(fkey) ?? [];
      list.push(node);
      declByFileAndName.set(fkey, list);
    }
  }

  const nodeForDecl = (decl) => {
    if (!decl || !decl.getSourceFile) return null;
    const sf = decl.getSourceFile();
    const file = cleanPath(path.relative(cwd, sf.fileName));
    if (!Object.hasOwn(input, file)) return null;
    let name = null;
    let startNode = decl;
    if (decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name))) {
      name = decl.name.text;
    }
    if (!name && ts.isClassLike(decl)) name = 'default';
    if (!name && (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
      if (ts.isVariableDeclaration(decl.parent) && ts.isIdentifier(decl.parent.name)) {
        name = decl.parent.name.text;
        startNode = decl.parent;
      } else if (ts.isExportAssignment(decl.parent)) {
        name = 'default';
      }
    }
    if (!name && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
      name = decl.name.text;
    }
    if (!name) return null;
    if (ts.isMethodDeclaration(decl) && decl.name) startNode = decl.name;
    const line = lineOf(sf, startNode);
    const exact = declByLoc.get(`${file}\0${line}\0${name}`);
    if (exact?.length) {
      if (ts.isClassLike(decl)) return exact.find((n) => n.type === 'class') ?? exact[0];
      return exact.find((n) => n.type === 'function') ?? exact[0];
    }
    const byName = declByFileAndName.get(`${file}\0${name}`);
    if (byName?.length === 1) return byName[0];
    return null;
  };

  const resolveSymbolDecl = (expr) => {
    if (!expr || !checker) return null;
    let symbol = null;
    try {
      symbol = checker.getSymbolAtLocation(expr);
    } catch {
      return null;
    }
    if (!symbol) return null;
    if (symbol.flags & ts.SymbolFlags.Alias) {
      try {
        symbol = checker.getAliasedSymbol(symbol);
      } catch {
        return null;
      }
    }
    return symbol.valueDeclaration ?? symbol.declarations?.[0] ?? null;
  };

  const resolveExprTargetNode = (expr, currentFile) => {
    if (!expr) return null;
    if (checker) {
      const decl = resolveSymbolDecl(expr);
      return decl ? nodeForDecl(decl) : null;
    }
    if (ts.isIdentifier(expr)) {
      const viaStruct = jsStruct?.resolveImportedIdentifier?.(currentFile, expr.text);
      if (viaStruct?.node) return viaStruct.node;
      const local = declByFileAndName.get(`${cleanPath(currentFile)}\0${expr.text}`);
      if (local?.length === 1) return local[0];
    } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      const viaNs = jsStruct?.resolveImportedIdentifier?.(currentFile, expr.expression.text);
      if (viaNs?.file) {
        const expHit = jsStruct?.resolveExportedSymbol?.(viaNs.file, expr.name.text);
        if (expHit?.node) return expHit.node;
      }
    }
    return null;
  };

  const emitEdge = (source, target, label, provenance, file, line, method, detail, metadata) => {
    if (!source || !target || source === target) return null;
    if (!builder.hasNode(source) || !builder.hasNode(target)) return null;
    const edge = builder.addEdge({
      source,
      target,
      label,
      provenance,
      detector: DETECTOR,
      file,
      line,
      metadata,
      evidence: [makeEvidence({ file, line, detector: DETECTOR, provenance, method, detail })],
    });
    if (edge) counts.edges += 1;
    return edge;
  };

  const appModel = applicationModel(input, graph);
  const nextApps = Array.isArray(appModel?.nextApps) ? appModel.nextApps : [];
  const nextMatchFor = (file) => {
    const clean = cleanPath(file);
    for (const app of nextApps) {
      if (app.appDir) {
        const prefix = cleanPath(app.appDir);
        const pageRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/(.*))?/page\\.(?:[jt]sx?)$`, 'i');
        const pageM = pageRe.exec(clean);
        if (pageM) {
          const segs = (pageM[1] ?? '').split('/').filter(Boolean);
          return { kind: 'app-page', appId: app.id, segs, basePath: app.basePath ?? '' };
        }
        const layoutRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/(.*))?/layout\\.(?:[jt]sx?)$`, 'i');
        const layoutM = layoutRe.exec(clean);
        if (layoutM) {
          const segs = (layoutM[1] ?? '').split('/').filter(Boolean);
          return { kind: 'app-layout', appId: app.id, segs, basePath: app.basePath ?? '' };
        }
      }
      if (app.pagesDir) {
        const prefix = cleanPath(app.pagesDir);
        const pagesRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(.+)\\.(?:[jt]sx?)$`, 'i');
        const pagesM = pagesRe.exec(clean);
        if (pagesM) return { kind: 'pages', appId: app.id, rel: pagesM[1], basePath: app.basePath ?? '' };
      }
    }
    const appPageMatch = clean.match(/^(?:src\/)?app\/(.*)\/page\.(?:[jt]sx?)$/i) ?? clean.match(/^(?:src\/)?app\/page\.(?:[jt]sx?)$/i);
    if (appPageMatch) return { kind: 'app-page', appId: ownerOf(appModel, clean), segs: (appPageMatch[1] ?? '').split('/').filter(Boolean), basePath: '' };
    const appLayoutMatch = clean.match(/^(?:src\/)?app\/(.*)\/layout\.(?:[jt]sx?)$/i) ?? clean.match(/^(?:src\/)?app\/layout\.(?:[jt]sx?)$/i);
    if (appLayoutMatch) return { kind: 'app-layout', appId: ownerOf(appModel, clean), segs: (appLayoutMatch[1] ?? '').split('/').filter(Boolean), basePath: '' };
    const pagesMatch = clean.match(/^(?:src\/)?pages\/(.+)\.(?:[jt]sx?)$/i);
    if (pagesMatch) return { kind: 'pages', appId: ownerOf(appModel, clean), rel: pagesMatch[1], basePath: '' };
    return null;
  };
  // Track architectural symbols across passes.
  const fileBoundaries = new Map();       // file -> 'client' | 'server'
  const fileSourceFiles = new Map();      // file -> ts.SourceFile
  const fileImports = new Map();          // file -> { reactContexts, zustandCreators, reduxFns, axiosIds, nextRedirects, nextLinks, routerVars }
  const contextNodesByDecl = new Map();   // ts.Node (decl) -> nodeId
  const contextNodesByKey = new Map();    // `${file}\0${name}` -> nodeId
  const storeNodesByDecl = new Map();     // ts.Node (decl) -> nodeId
  const storeNodesByKey = new Map();      // `${file}\0${name}` -> nodeId
  const serverActionNodes = new Set();    // nodeId
  const componentNodes = new Set();       // nodeId
  const hookNodes = new Set();            // nodeId
  const pageEntries = [];                 // { id, file, routePath, router }
  const layoutEntries = [];               // { id, file, dir, routePath }

  // -------------------------------------------------------------------------
  // Pass 1: File boundaries, Next.js pages/layouts, imports, declarations
  // -------------------------------------------------------------------------
  for (const file of Object.keys(input).sort()) {
    const ext = path.posix.extname(file).toLowerCase();
    if (!FRONTEND_EXT.has(ext)) continue;
    const sf = program.getSourceFile(path.resolve(cwd, file));
    if (!sf) continue;
    fileSourceFiles.set(file, sf);

    // 1. Imports metadata for exact receiver/package detection
    const impInfo = {
      createContextNames: new Set(),
      useContextNames: new Set(),
      reactNamespaces: new Set(),
      zustandCreators: new Set(),
      reduxCreators: new Set(),
      reduxSelectors: new Set(),
      axiosIds: new Set(),
      nextLinkNames: new Set(),
      nextRedirectNames: new Set(),
      useRouterNames: new Set(),
      routerVarNames: new Set(),
      exportedNames: new Set(),
      defaultExportName: null,
    };
    fileImports.set(file, impInfo);

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const mod = stmt.moduleSpecifier.text;
        const clause = stmt.importClause;
        if (!clause) continue;
        const defaultName = clause.name?.text ?? null;
        const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          ? clause.namedBindings.elements
          : [];
        const nsName = clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)
          ? clause.namedBindings.name.text
          : null;

        if (mod === 'react') {
          if (defaultName) impInfo.reactNamespaces.add(defaultName);
          if (nsName) impInfo.reactNamespaces.add(nsName);
          for (const el of named) {
            const orig = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            if (orig === 'createContext') impInfo.createContextNames.add(local);
            if (orig === 'useContext') impInfo.useContextNames.add(local);
          }
        } else if (mod === 'zustand' || mod === 'zustand/traditional' || mod === 'zustand/react' || mod === 'zustand/vanilla') {
          if (defaultName) impInfo.zustandCreators.add(defaultName);
          for (const el of named) {
            const orig = (el.propertyName ?? el.name).text;
            if (orig === 'create' || orig === 'createStore' || orig === 'createWithEqualityFn') {
              impInfo.zustandCreators.add(el.name.text);
            }
          }
        } else if (mod === '@reduxjs/toolkit') {
          for (const el of named) {
            const orig = (el.propertyName ?? el.name).text;
            if (orig === 'createSlice' || orig === 'configureStore') {
              impInfo.reduxCreators.add(el.name.text);
            }
          }
        } else if (mod === 'react-redux') {
          for (const el of named) {
            const orig = (el.propertyName ?? el.name).text;
            if (orig === 'useSelector') impInfo.reduxSelectors.add(el.name.text);
          }
        } else if (mod === 'axios') {
          if (defaultName) impInfo.axiosIds.add(defaultName);
          if (nsName) impInfo.axiosIds.add(nsName);
        } else if (mod === 'next/link') {
          if (defaultName) impInfo.nextLinkNames.add(defaultName);
        } else if (mod === 'next/navigation' || mod === 'next/router') {
          for (const el of named) {
            const orig = (el.propertyName ?? el.name).text;
            const local = el.name.text;
            if (orig === 'redirect' || orig === 'permanentRedirect') impInfo.nextRedirectNames.add(local);
            if (orig === 'useRouter') impInfo.useRouterNames.add(local);
          }
        }
      }

      // Collect exported names for boundary propagation
      if (isExportedDecl(stmt)) {
        const expName = getExportNameFromStmt(stmt);
        if (Array.isArray(expName)) expName.forEach((n) => impInfo.exportedNames.add(n));
        else if (expName) impInfo.exportedNames.add(expName);
        if (isDefaultExport(stmt) && typeof expName === 'string') {
          impInfo.defaultExportName = expName;
        }
      }
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        if (ts.isIdentifier(stmt.expression)) {
          impInfo.defaultExportName = stmt.expression.text;
          impInfo.exportedNames.add(stmt.expression.text);
        }
      }
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          impInfo.exportedNames.add((el.propertyName ?? el.name).text);
          if (el.name.text === 'default') {
            impInfo.defaultExportName = (el.propertyName ?? el.name).text;
          }
        }
      }
    }

    // 2. File-level 'use client' / 'use server' boundary
    const boundary = getDirectiveAtTop(sf.statements);
    if (boundary) {
      fileBoundaries.set(file, boundary);
      counts.boundaries += 1;
      const fileNode = builder.getNode(`file:${file}`);
      if (fileNode) {
        setNodeMeta(fileNode, { boundary });
        tagNode(fileNode, `use-${boundary}`);
      }
      // Tag exported declaration nodes in this file
      for (const expName of impInfo.exportedNames) {
        const list = declByFileAndName.get(`${file}\0${expName}`) ?? [];
        for (const node of list) {
          setNodeMeta(node, { boundary });
          tagNode(node, `use-${boundary}`);
        }
      }
    }

    if (impInfo.defaultExportName) {
      const list = declByFileAndName.get(`${file}\0${impInfo.defaultExportName}`) ?? [];
      if (list.length) defaultExportNodeByFile.set(file, list[0]);
    }
    const defList = declByFileAndName.get(`${file}\0default`);
    if (!defaultExportNodeByFile.has(file) && defList?.length) {
      defaultExportNodeByFile.set(file, defList[0]);
    }

    // 3. Next.js App Router pages & layouts & Pages Router pages
    const nextMatch = nextMatchFor(file);
    const withBasePath = (bp, rp) => {
      if (!bp) return rp;
      const cleanBp = '/' + bp.split('/').filter(Boolean).join('/');
      return rp === '/' ? cleanBp : `${cleanBp}${rp}`;
    };
    if (nextMatch?.kind === 'app-page') {
      const routePath = withBasePath(nextMatch.basePath, normalizeAppRoute(nextMatch.segs));
      const appDir = path.posix.dirname(file);
      const id = `page:${file}`;
      builder.addNode({
        id,
        type: 'page',
        name: routePath,
        file,
        line: 1,
        tags: ['nextjs', 'app', ...(boundary ? [`use-${boundary}`] : [])],
        metadata: { routePath, router: 'app', ...(nextMatch.basePath ? { basePath: nextMatch.basePath } : {}), ...(boundary ? { boundary } : {}) },
      });
      emitEdge(`file:${file}`, id, 'routes', PROVENANCE.EXTRACTED, file, 1, 'nextjs-app-page', `App Router page ${routePath}`);
      const handler = defaultExportNodeByFile.get(file);
      emitEdge(id, handler ? handler.id : `file:${file}`, 'handles', PROVENANCE.EXTRACTED, file, handler?.line ?? 1, 'nextjs-app-page-handler', `Page handler for ${routePath}`);
      pageEntries.push({ id, file, dir: appDir, routePath, router: 'app', appId: nextMatch.appId });
      counts.pages += 1;
    } else if (nextMatch?.kind === 'app-layout') {
      const routePath = withBasePath(nextMatch.basePath, normalizeAppRoute(nextMatch.segs));
      const appDir = path.posix.dirname(file);
      const id = `layout:${file}`;
      builder.addNode({
        id,
        type: 'layout',
        name: routePath,
        file,
        line: 1,
        tags: ['nextjs', 'app', ...(boundary ? [`use-${boundary}`] : [])],
        metadata: { routePath, router: 'app', ...(nextMatch.basePath ? { basePath: nextMatch.basePath } : {}), ...(boundary ? { boundary } : {}) },
      });
      emitEdge(`file:${file}`, id, 'routes', PROVENANCE.EXTRACTED, file, 1, 'nextjs-app-layout', `App Router layout ${routePath}`);
      const handler = defaultExportNodeByFile.get(file);
      emitEdge(id, handler ? handler.id : `file:${file}`, 'handles', PROVENANCE.EXTRACTED, file, handler?.line ?? 1, 'nextjs-app-layout-handler', `Layout handler for ${routePath}`);
      layoutEntries.push({ id, file, dir: appDir, routePath, appId: nextMatch.appId });
      counts.layouts += 1;
    } else if (nextMatch?.kind === 'pages') {
      const rel = nextMatch.rel;
      const base = path.posix.basename(rel);
      const isExcluded =
        rel.startsWith('api/') || rel === 'api' ||
        base === '_app' || base === '_document' || base === '_error' || base === '_middleware';
      if (!isExcluded) {
        const routePath = withBasePath(nextMatch.basePath, normalizePagesRoute(rel));
        const id = `page:${file}`;
        builder.addNode({
          id,
          type: 'page',
          name: routePath,
          file,
          line: 1,
          tags: ['nextjs', 'pages', ...(boundary ? [`use-${boundary}`] : [])],
          metadata: { routePath, router: 'pages', ...(nextMatch.basePath ? { basePath: nextMatch.basePath } : {}), ...(boundary ? { boundary } : {}) },
        });
        emitEdge(`file:${file}`, id, 'routes', PROVENANCE.EXTRACTED, file, 1, 'nextjs-pages-route', `Pages Router page ${routePath}`);
        const handler = defaultExportNodeByFile.get(file);
        emitEdge(id, handler ? handler.id : `file:${file}`, 'handles', PROVENANCE.EXTRACTED, file, handler?.line ?? 1, 'nextjs-pages-handler', `Page handler for ${routePath}`);
        pageEntries.push({ id, file, dir: path.posix.dirname(file), routePath, router: 'pages', appId: nextMatch.appId });
        counts.pages += 1;
      }
    }

    // 5. Declarations inside file: components, hooks, server actions, contexts, stores, API clients
    const walkDecl = (node) => {
      // Detect useRouter() variable bindings inside this file
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer)) {
        const callee = node.initializer.expression;
        if (ts.isIdentifier(callee) && impInfo.useRouterNames.has(callee.text)) {
          impInfo.routerVarNames.add(node.name.text);
        }
      }

      // Context creation: const XxxContext = createContext(...) or React.createContext(...)
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer)) {
        const init = node.initializer;
        const callee = init.expression;
        const isCreateContext =
          (ts.isIdentifier(callee) && impInfo.createContextNames.has(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
            impInfo.reactNamespaces.has(callee.expression.text) && callee.name.text === 'createContext');

        if (isCreateContext) {
          const name = node.name.text;
          const line = lineOf(sf, node);
          const id = `provider:${file}:${name}`;
          builder.addNode({
            id,
            type: 'provider',
            name,
            file,
            line,
            tags: ['context', 'provider'],
            metadata: { contextName: name, ...(boundary ? { boundary } : {}) },
          });
          emitEdge(`file:${file}`, id, 'contains', PROVENANCE.EXTRACTED, file, line, 'react-create-context', `createContext(${name})`);
          contextNodesByDecl.set(node, id);
          contextNodesByKey.set(`${file}\0${name}`, id);
          counts.providers += 1;
        }

        // Zustand store: const useXxxStore = create(...)
        const isZustand = ts.isIdentifier(callee) && impInfo.zustandCreators.has(callee.text);
        // Redux Toolkit store/slice: createSlice(...) / configureStore(...)
        const isRedux = ts.isIdentifier(callee) && impInfo.reduxCreators.has(callee.text);
        if (isZustand || isRedux) {
          const name = node.name.text;
          const line = lineOf(sf, node);
          const id = `store:${file}:${name}`;
          const library = isZustand ? 'zustand' : 'redux';
          builder.addNode({
            id,
            type: 'store',
            name,
            file,
            line,
            tags: ['store', library],
            metadata: { library, ...(boundary ? { boundary } : {}) },
          });
          emitEdge(`file:${file}`, id, 'contains', PROVENANCE.EXTRACTED, file, line, `${library}-store`, `${library} store ${name}`);
          storeNodesByDecl.set(node, id);
          storeNodesByKey.set(`${file}\0${name}`, id);
          counts.stores += 1;
        }

        // Axios API client: const api = axios.create({ baseURL: '...' })
        const isAxiosCreate =
          ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
          impInfo.axiosIds.has(callee.expression.text) && callee.name.text === 'create';
        if (isAxiosCreate) {
          const name = node.name.text;
          const line = lineOf(sf, node);
          const baseUrl = getBaseUrlFromObjectLiteral(init.arguments[0]);
          const id = `api_client:${file}:${name}`;
          builder.addNode({
            id,
            type: 'api_client',
            name,
            file,
            line,
            tags: ['api_client', 'axios'],
            metadata: { library: 'axios', ...(baseUrl ? { baseUrl } : {}), ...(boundary ? { boundary } : {}) },
          });
          emitEdge(`file:${file}`, id, 'contains', PROVENANCE.EXTRACTED, file, line, 'axios-create', `axios.create${baseUrl ? ` (${baseUrl})` : ''}`);
          counts.apiClients += 1;
        }
      }

      // Function declarations / arrows / expressions mapped to existing graph nodes
      if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const gNode = nodeForDecl(node);
        if (gNode && gNode.type === 'function') {
          const name = gNode.name ?? '';
          const isAsync = hasModifier(node, ts.SyntaxKind.AsyncKeyword);
          const isExported = isExportedDecl(node) || (ts.isVariableDeclaration(node.parent) && isExportedDecl(node.parent));
          const isAction = isAsync && (hasInlineUseServer(node) || (boundary === 'server' && isExported));

          if (isAction) {
            gNode.kind = 'server_action';
            gNode.role = 'server_action';
            tagNode(gNode, 'server_action');
            setNodeMeta(gNode, { boundary: 'server', isServerAction: true });
            serverActionNodes.add(gNode.id);
            counts.serverActions += 1;
          } else if (/^use[A-Z]/.test(name) && callsHookInside(node)) {
            gNode.kind = 'hook';
            gNode.role = 'hook';
            tagNode(gNode, 'hook');
            setNodeMeta(gNode, { isHook: true, ...(boundary ? { boundary } : {}) });
            hookNodes.add(gNode.id);
            counts.hooks += 1;
          } else if (/^[A-Z]/.test(name) && containsJsxReturn(node)) {
            gNode.kind = 'component';
            gNode.role = 'component';
            tagNode(gNode, 'component');
            setNodeMeta(gNode, { isComponent: true, ...(boundary ? { boundary } : {}) });
            componentNodes.add(gNode.id);
            counts.components += 1;
          } else if (isExported) {
            const httpLib = usesFetchOrAxios(node, impInfo.axiosIds);
            if (httpLib && /(?:api|client|fetch|http|request|service)/i.test(name)) {
              gNode.kind = 'api_client';
              gNode.role = 'api_client';
              tagNode(gNode, 'api_client');
              setNodeMeta(gNode, { library: httpLib, ...(boundary ? { boundary } : {}) });
              counts.apiClients += 1;
            }
          }
        }
      }

      // Class React Components
      if (ts.isClassDeclaration(node) && isReactClassComponent(node)) {
        const gNode = nodeForDecl(node);
        if (gNode && gNode.type === 'class') {
          gNode.kind = 'component';
          gNode.role = 'component';
          tagNode(gNode, 'component');
          setNodeMeta(gNode, { isComponent: true, classComponent: true, ...(boundary ? { boundary } : {}) });
          componentNodes.add(gNode.id);
          counts.components += 1;
        }
      }

      ts.forEachChild(node, walkDecl);
    };
    walkDecl(sf);
  }

  // -------------------------------------------------------------------------
  // Pass 2: Next.js App Router layout hierarchy (parent layout -> child layout/page)
  // -------------------------------------------------------------------------
  const findNearestParentLayout = (childDir, selfId = null, appId = null) => {
    let best = null;
    for (const layout of layoutEntries) {
      if (layout.id === selfId) continue;
      if (appId && layout.appId && layout.appId !== appId) continue;
      if (layout.dir === childDir) {
        if (!best || layout.dir.length > best.dir.length) best = layout;
      } else if (childDir.startsWith(layout.dir + '/')) {
        if (!best || layout.dir.length > best.dir.length) best = layout;
      }
    }
    return best;
  };

  for (const layout of layoutEntries) {
    const parentDir = path.posix.dirname(layout.dir);
    if (parentDir === '.' || parentDir === layout.dir) continue;
    const parent = findNearestParentLayout(parentDir, layout.id, layout.appId);
    if (parent) {
      emitEdge(parent.id, layout.id, 'contains', PROVENANCE.EXTRACTED, layout.file, 1, 'nextjs-layout-hierarchy', `Layout ${parent.routePath} wraps ${layout.routePath}`);
    }
  }
  for (const page of pageEntries) {
    if (page.router !== 'app') continue;
    const parent = findNearestParentLayout(page.dir, null, page.appId);
    if (parent) {
      emitEdge(parent.id, page.id, 'contains', PROVENANCE.EXTRACTED, page.file, 1, 'nextjs-layout-hierarchy', `Layout ${parent.routePath} wraps page ${page.routePath}`);
    }
  }

  // -------------------------------------------------------------------------
  // Pass 3: Relationships (renders, uses_hook, provides_context,
  //         consumes_context, uses_store, navigates_to, invokes_action)
  // -------------------------------------------------------------------------
  const findMatchingPage = (targetPath, fromAppId = null) => {
    if (!targetPath || !targetPath.startsWith('/')) return null;
    const candidates = fromAppId && nextApps.length > 1
      ? pageEntries.filter((p) => !p.appId || p.appId === fromAppId)
      : pageEntries;
    let exactMatch = null;
    let dynamicMatch = null;
    for (const page of candidates) {
      const m = matchRoutePattern(targetPath, page.routePath);
      if (m.matched && m.exact) {
        exactMatch = page;
        break;
      }
      if (m.matched && !dynamicMatch) dynamicMatch = page;
    }
    return exactMatch ?? dynamicMatch;
  };

  for (const [file, sf] of fileSourceFiles.entries()) {
    const impInfo = fileImports.get(file);
    const ownerStack = [];

    const resolveContextId = (expr) => {
      const decl = resolveSymbolDecl(expr);
      if (decl && contextNodesByDecl.has(decl)) {
        return { id: contextNodesByDecl.get(decl), provenance: PROVENANCE.RESOLVED };
      }
      if (ts.isIdentifier(expr)) {
        const local = contextNodesByKey.get(`${file}\0${expr.text}`);
        if (local) return { id: local, provenance: PROVENANCE.EXTRACTED };
      }
      return null;
    };

    const resolveStoreId = (expr) => {
      const decl = resolveSymbolDecl(expr);
      if (decl && storeNodesByDecl.has(decl)) {
        return { id: storeNodesByDecl.get(decl), provenance: PROVENANCE.RESOLVED };
      }
      if (ts.isIdentifier(expr)) {
        const local = storeNodesByKey.get(`${file}\0${expr.text}`);
        if (local) return { id: local, provenance: PROVENANCE.EXTRACTED };
      }
      return null;
    };

    const walkRel = (node) => {
      let pushed = false;
      if (isFunctionLike(node) || ts.isClassDeclaration(node)) {
        const gNode = nodeForDecl(node);
        if (gNode) {
          ownerStack.push(gNode);
          pushed = true;
        }
      }
      const owner = ownerStack.at(-1) ?? builder.getNode(`file:${file}`);
      const ownerId = owner?.id ?? `file:${file}`;

      // JSX elements: renders, provides_context, navigates_to (<Link href="/foo">)
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        const line = lineOf(sf, node);

        // <XxxContext.Provider ...>
        if (ts.isPropertyAccessExpression(tag) && tag.name.text === 'Provider') {
          const ctx = resolveContextId(tag.expression);
          if (ctx) {
            if (owner && owner.type === 'function') {
              tagNode(owner, 'provider');
              setNodeMeta(owner, { isProvider: true });
            }
            emitEdge(ownerId, ctx.id, 'provides_context', ctx.provenance, file, line, 'jsx-context-provider', `<${tag.getText(sf)}>`);
          }
        } else if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) {
          // <Link href="/foo">
          if (impInfo.nextLinkNames.has(tag.text)) {
            for (const attr of node.attributes.properties) {
              if (ts.isJsxAttribute(attr) && attr.name.text === 'href' && attr.initializer) {
                let href = null;
                if (ts.isStringLiteral(attr.initializer)) href = attr.initializer.text;
                else if (ts.isJsxExpression(attr.initializer)) href = staticString(attr.initializer.expression);
                if (href) {
                  const page = findMatchingPage(href);
                  if (page) {
                    emitEdge(ownerId, page.id, 'navigates_to', PROVENANCE.EXTRACTED, file, line, 'next-link', `<Link href="${href}">`, { path: href });
                  }
                }
              }
            }
          }

          // renders: component A renders JSX component B
          const targetNode = resolveExprTargetNode(tag, file);
          if (targetNode && targetNode.id !== ownerId) {
            emitEdge(ownerId, targetNode.id, 'renders', checker ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED, file, line, 'jsx-render', `<${tag.text} />`);
          } else {
            // Check React 19 direct context provider <MyContext value={...}>
            const ctx = resolveContextId(tag);
            if (ctx) {
              emitEdge(ownerId, ctx.id, 'provides_context', ctx.provenance, file, line, 'jsx-context-provider', `<${tag.text}>`);
            }
          }
        }
      }

      // Call expressions: uses_hook, consumes_context, uses_store, invokes_action, navigates_to
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const line = lineOf(sf, node);

        // useContext(XxxContext) / React.useContext(XxxContext)
        const isUseContext =
          (ts.isIdentifier(callee) && impInfo.useContextNames.has(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
            impInfo.reactNamespaces.has(callee.expression.text) && callee.name.text === 'useContext');
        if (isUseContext && node.arguments.length >= 1) {
          const ctx = resolveContextId(node.arguments[0]);
          if (ctx) {
            emitEdge(ownerId, ctx.id, 'consumes_context', ctx.provenance, file, line, 'use-context', `useContext(${node.arguments[0].getText(sf)})`);
          }
        }

        // useSelector / useAppSelector
        if (ts.isIdentifier(callee) && (impInfo.reduxSelectors.has(callee.text) || callee.text === 'useAppSelector')) {
          const reduxStores = [...storeNodesByKey.values()].filter((id) => builder.getNode(id)?.metadata?.library === 'redux');
          if (reduxStores.length === 1) {
            emitEdge(ownerId, reduxStores[0], 'uses_store', PROVENANCE.INFERRED, file, line, 'redux-use-selector', `${callee.text}(...)`);
          }
        }

        // Zustand useXxxStore()
        const store = resolveStoreId(callee);
        if (store) {
          emitEdge(ownerId, store.id, 'uses_store', store.provenance, file, line, 'zustand-store-call', `${callee.getText(sf)}(...)`);
        }

        // redirect('/foo')
        if (ts.isIdentifier(callee) && impInfo.nextRedirectNames.has(callee.text) && node.arguments.length >= 1) {
          const targetPath = staticString(node.arguments[0]);
          if (targetPath) {
            const page = findMatchingPage(targetPath);
            if (page) {
              emitEdge(ownerId, page.id, 'navigates_to', PROVENANCE.EXTRACTED, file, line, 'next-redirect', `${callee.text}('${targetPath}')`, { path: targetPath });
            }
          }
        }

        // router.push('/foo') / router.replace('/foo')
        if (
          ts.isPropertyAccessExpression(callee) &&
          (callee.name.text === 'push' || callee.name.text === 'replace') &&
          ts.isIdentifier(callee.expression) &&
          (impInfo.routerVarNames.has(callee.expression.text) || callee.expression.text === 'router') &&
          node.arguments.length >= 1
        ) {
          const targetPath = staticString(node.arguments[0]);
          if (targetPath) {
            const page = findMatchingPage(targetPath);
            if (page) {
              const prov = impInfo.routerVarNames.has(callee.expression.text) ? PROVENANCE.EXTRACTED : PROVENANCE.INFERRED;
              emitEdge(ownerId, page.id, 'navigates_to', prov, file, line, 'router-navigate', `${callee.getText(sf)}('${targetPath}')`, { path: targetPath });
            }
          }
        }

        // Resolved custom hook / server action calls
        const targetNode = resolveExprTargetNode(callee, file);
        if (targetNode && targetNode.id !== ownerId) {
          const callProv = checker ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED;
          if (hookNodes.has(targetNode.id)) {
            emitEdge(ownerId, targetNode.id, 'uses_hook', callProv, file, line, 'custom-hook-call', `${callee.getText(sf)}()`);
          }
          if (serverActionNodes.has(targetNode.id)) {
            emitEdge(ownerId, targetNode.id, 'invokes_action', callProv, file, line, 'server-action-call', `${callee.getText(sf)}()`);
          }
        }
      }

      ts.forEachChild(node, walkRel);
      if (pushed) ownerStack.pop();
    };
    walkRel(sf);
  }

  return counts;
}
