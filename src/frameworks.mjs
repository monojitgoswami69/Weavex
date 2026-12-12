import path from 'node:path';
import ts from 'typescript';
import { programFor } from './typescript.mjs';

const clean = (file) => String(file).replace(/\\/g, '/').replace(/^\.\//, '');
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const methods = new Map([
  ['get', 'GET'], ['head', 'HEAD'], ['post', 'POST'], ['put', 'PUT'],
  ['patch', 'PATCH'], ['delete', 'DELETE'], ['options', 'OPTIONS'], ['all', 'ALL'],
]);

/** Add route and handler relationships for Express and Next.js App Router files. */
export function addFrameworks(files, graph) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return graph;
  const input = Object.fromEntries(Object.entries(files ?? {}).map(([file, source]) => [clean(file), String(source)]));
  const program = programFor(graph);
  if (!program) return graph;
  const checker = program.getTypeChecker();
  const functions = graph.nodes.filter((node) => node.type === 'function' && node.file);
  const byLocation = new Map();
  for (const node of functions) {
    const key = `${clean(node.file)}\0${node.line}\0${node.name}`;
    const entries = byLocation.get(key) ?? [];
    entries.push(node);
    byLocation.set(key, entries);
  }
  const graphFunction = (decl) => {
    if (!decl) return null;
    const sf = decl.getSourceFile?.();
    if (!sf) return null;
    const file = clean(path.relative(process.cwd(), sf.fileName));
    if (!Object.hasOwn(input, file)) return null;
    let name = decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name)) ? decl.name.text : null;
    let startNode = decl;
    if ((ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) && ts.isVariableDeclaration(decl.parent)) {
      startNode = decl.parent;
      if (ts.isIdentifier(decl.parent.name)) name = decl.parent.name.text;
    }
    if (!name) return null;
    if (ts.isMethodDeclaration(decl) && decl.name) startNode = decl.name;
    // JS declarations can start at the first decorator. TS may use the method name.
    const lines = new Set([startNode, decl].map(node =>
      sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1));
    for (const line of lines) {
      const candidates = byLocation.get(`${file}\0${line}\0${name}`) ?? [];
      const matches = decl.parent && ts.isClassLike(decl.parent)
        ? candidates.filter(node => node.className === decl.parent.name?.text)
        : candidates;
      if (matches.length === 1) return matches[0];
    }
    return null;
  };
  const symbolFunction = (expression) => {
    if (!expression) return null;
    let symbol = checker.getSymbolAtLocation(expression);
    if (!symbol) return null;
    if (symbol.flags & ts.SymbolFlags.Alias) {
      try { symbol = checker.getAliasedSymbol(symbol); } catch { return null; }
    }
    const decl = symbol.valueDeclaration ?? symbol.declarations?.find((item) =>
      ts.isFunctionDeclaration(item) || ts.isMethodDeclaration(item) || ts.isArrowFunction(item) || ts.isFunctionExpression(item));
    return graphFunction(decl);
  };
  const routeRecords = new Map();
  const addRoute = (file, method, routePath, sourceNode, handlers, ownerKey = '', version = '') => {
    const targets = [...new Set(handlers.map((handler) => {
      if (ts.isMethodDeclaration(handler) || ts.isFunctionDeclaration(handler)) return graphFunction(handler);
      return symbolFunction(handler);
    }).filter(Boolean).map((node) => node.id))];
    const line = sourceNode.getSourceFile().getLineAndCharacterOfPosition(sourceNode.getStart()).line + 1;
    const pathId = `route:${file}:${method}:${encodeURIComponent(routePath)}`;
    const baseId = version ? `${pathId}:version:${encodeURIComponent(version)}` : pathId;
    const recordKey = `${baseId}\0${ownerKey}`;
    let record = routeRecords.get(recordKey);
    if (!record) {
      const route = { id: baseId, baseId, ownerKey, name: `${method} ${routePath}`, type: 'route', file, line, endLine: line, method, path: routePath };
      if (version) route.metadata = { framework: 'nestjs', version };
      record = { route, edges: [], targets: new Set() };
      routeRecords.set(recordKey, record);
    }
    for (const target of targets) record.targets.add(target);
  };

  for (const [file] of Object.entries(input)) {
    if (!extensions.has(path.posix.extname(file).toLowerCase()) || file.toLowerCase().endsWith('.py')) continue;
    const sf = program.getSourceFile(path.resolve(process.cwd(), file));
    if (!sf) continue;
    const normalized = file.replace(/^\.\//, '');
    const appMatch = normalized.match(/^(?:src\/)?app\/(.*)\/route\.(?:[cm]?[jt]sx?)$/i) ??
      normalized.match(/^(?:src\/)?app\/route\.(?:[cm]?[jt]sx?)$/i);
    if (appMatch) {
      const rawSegments = (appMatch[1] ?? '').split('/').filter(Boolean);
      const routePath = '/' + rawSegments.filter((part) => !/^\(.*\)$/.test(part) && !part.startsWith('@')).join('/');
      for (const statement of sf.statements) {
        if (!hasExportModifier(statement)) continue;
        if (ts.isFunctionDeclaration(statement) && statement.name && methods.has(statement.name.text.toLowerCase())) {
          const method = statement.name.text.toUpperCase();
          if (methods.has(method.toLowerCase())) addRoute(file, method, routePath || '/', statement, [statement.name]);
        } else if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || !methods.has(declaration.name.text.toLowerCase())) continue;
            if (!declaration.initializer || !(ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) continue;
            const method = declaration.name.text.toUpperCase();
            addRoute(file, method, routePath || '/', declaration, [declaration.name]);
          }
        }
      }
      continue;
    }
    const nestDecorators = new Map();
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== '@nestjs/common') continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
        const original = binding.propertyName?.text ?? binding.name.text;
        if (original === 'Version' || original.toLowerCase() === 'controller' || methods.has(original.toLowerCase())) nestDecorators.set(binding.name.text, original);
      }
    }
    // NestJS controller and method decorators declare route paths in metadata.
    // Require decorators imported from @nestjs/common to avoid matching arbitrary
    // project decorators with the same names.
    const decoratorName = (decorator) => {
      const expression = decorator.expression;
      const callee = ts.isCallExpression(expression) ? expression.expression : expression;
      return ts.isIdentifier(callee) ? callee.text : null;
    };
    const decoratorArgPath = (decorator) => {
      const expression = decorator.expression;
      const arg = ts.isCallExpression(expression) ? expression.arguments[0] : null;
      if (!arg) return '';
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
      return null;
    };
    for (const statement of sf.statements) {
      if (!ts.isClassDeclaration(statement) || !statement.name) continue;
      const classDecorators = ts.canHaveDecorators(statement) ? ts.getDecorators(statement) ?? [] : [];
      const controller = classDecorators.find((decorator) => nestDecorators.get(decoratorName(decorator)) === 'Controller');
      if (!controller) continue;
      const prefix = decoratorArgPath(controller);
      if (prefix === null) continue;
      for (const member of statement.members) {
        if (!ts.isMethodDeclaration(member) || !member.name) continue;
        const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) ?? [] : [];
        const versionDecorator = decorators.find(d => nestDecorators.get(decoratorName(d)) === 'Version');
        const version = versionDecorator ? decoratorArgPath(versionDecorator) : '';
        for (const decorator of decorators) {
          const importedName = nestDecorators.get(decoratorName(decorator));
          const method = importedName && methods.get(importedName.toLowerCase());
          if (!method) continue;
          const suffix = decoratorArgPath(decorator);
          if (suffix === null) continue;
          const routePath = `/${[prefix, suffix].map((part) => part.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;
          addRoute(file, method, routePath || '/', member, [member], statement.name.text, version);
        }
      }
    }
    const expressNames = new Set();
    const routerNames = new Set();
    for (const statement of sf.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === 'express') {
        const clause = statement.importClause;
        if (clause?.name) expressNames.add(clause.name.text);
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) expressNames.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
          if (binding.propertyName?.text === 'Router' || binding.name.text === 'Router') routerNames.add(binding.name.text);
        }
      }
    }
    // CommonJS bindings are common in Express codebases and resolve to the
    // same factory as `import express from 'express'`.
    const localModule = (fromFile, specifier) => {
      if (!specifier.startsWith('.')) return null;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
      const candidates = [base, ...['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts'].map((extension) => `${base}${extension}`),
        ...['index.js', 'index.cjs', 'index.mjs', 'index.ts'].map((index) => path.posix.normalize(`${base}/${index}`))];
      return candidates.find((candidate) => Object.hasOwn(input, candidate)) ?? null;
    };
    const isExpressModule = (file, seen = new Set()) => {
      if (!file || seen.has(file)) return false;
      seen.add(file);
      const text = input[file];
      if (text === undefined) return false;
      const ext = path.extname(file).toLowerCase();
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
        ['.js', '.jsx', '.mjs', '.cjs'].includes(ext) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
      let reexport = null;
      let factoryExport = false;
      let routerExport = false;
      let hasFactory = false;
      const isModuleExports = (node) => ts.isPropertyAccessExpression(node) && node.name.text === 'exports' &&
        ts.isIdentifier(node.expression) && node.expression.text === 'module';
      const visit = (node) => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === 'createApplication') hasFactory = true;
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (isModuleExports(node.left) && ts.isCallExpression(node.right) && ts.isIdentifier(node.right.expression) &&
              node.right.expression.text === 'require' && node.right.arguments.length === 1 && ts.isStringLiteral(node.right.arguments[0])) {
            reexport = node.right.arguments[0].text;
          }
          if (isModuleExports(node.left) && ts.isIdentifier(node.right) && node.right.text === 'createApplication') factoryExport = true;
          if (ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression) && node.left.expression.text === 'exports' &&
              node.left.name.text === 'Router' && ts.isIdentifier(node.right) && node.right.text === 'Router') routerExport = true;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (reexport) {
        const target = localModule(file, reexport);
        if (isExpressModule(target, seen)) return true;
      }
      return factoryExport && routerExport && hasFactory;
    };
    const isExpressRequire = (expression) => !!expression && ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) &&
      expression.expression.text === 'require' && expression.arguments.length === 1 && ts.isStringLiteral(expression.arguments[0]) &&
      (expression.arguments[0].text === 'express' ||
        (/^\.{1,2}\//.test(expression.arguments[0].text) && /(?:^|\/)express$/.test(expression.arguments[0].text)) ||
        isExpressModule(localModule(clean(path.relative(process.cwd(), expression.getSourceFile().fileName)), expression.arguments[0].text)));
    const isExpressFactory = (expression) => ts.isIdentifier(expression) && expressNames.has(expression.text) || isExpressRequire(expression);
    for (const statement of sf.statements) if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && isExpressRequire(declaration.initializer)) expressNames.add(declaration.name.text);
        if (ts.isObjectBindingPattern(declaration.name) && isExpressRequire(declaration.initializer)) {
          for (const element of declaration.name.elements) {
            if (ts.isIdentifier(element.propertyName ?? element.name) && (element.propertyName ?? element.name).text === 'Router' && ts.isIdentifier(element.name)) routerNames.add(element.name.text);
          }
        }
      }
    }
    const expressObjects = new Set();
    for (const statement of sf.statements) if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const initializer = declaration.initializer;
        const isFactoryCall = (expression) => ts.isCallExpression(expression) && isExpressFactory(expression.expression);
        const isApp = isFactoryCall(initializer) || (ts.isBinaryExpression(initializer) &&
          initializer.operatorToken.kind === ts.SyntaxKind.EqualsToken && isFactoryCall(initializer.right));
        const callee = ts.isCallExpression(initializer) ? initializer.expression : initializer;
        const isRouter = (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Router' && isExpressFactory(callee.expression)) ||
          (ts.isIdentifier(callee) && routerNames.has(callee.text));
        if (isApp || isRouter) expressObjects.add(declaration.name.text);
      }
    }
    const isExpressReceiver = (expression) => {
      if (ts.isIdentifier(expression)) return expressObjects.has(expression.text);
      if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
          expression.expression.name.text === 'route' && ts.isIdentifier(expression.expression.expression)) {
        return expressObjects.has(expression.expression.expression.text);
      }
      return false;
    };
    const expressOwner = (expression) => {
      if (ts.isIdentifier(expression)) return expression.text;
      if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
          expression.expression.name.text === 'route' && ts.isIdentifier(expression.expression.expression)) {
        return expression.expression.expression.text;
      }
      return '';
    };
    const walk = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text.toLowerCase();
        const method = methods.get(methodName);
        const args = node.arguments;
        let pathArg = args[0];
        let handlerArgs = args.slice(1);
        const receiver = node.expression.expression;
        const routeCall = ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression) && receiver.expression.name.text === 'route'
          ? receiver : null;
        if (routeCall && routeCall.arguments.length > 0) {
          pathArg = routeCall.arguments[0];
          handlerArgs = args;
        }
        const routePath = literalPath(pathArg);
        if (method && routePath && handlerArgs.length && isExpressReceiver(routeCall ?? receiver) &&
            handlerArgs.every((handler) => ts.isIdentifier(handler) || ts.isPropertyAccessExpression(handler) || ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) || ts.isCallExpression(handler))) {
          addRoute(file, method, routePath, node, handlerArgs, expressOwner(routeCall ?? receiver));
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  }
  const ownerCounts = new Map();
  for (const { route } of routeRecords.values()) {
    const owners = ownerCounts.get(route.baseId) ?? new Set();
    owners.add(route.ownerKey);
    ownerCounts.set(route.baseId, owners);
  }
  for (const { route, edges, targets } of routeRecords.values()) {
    if (ownerCounts.get(route.baseId)?.size > 1 && route.ownerKey) {
      route.id = `${route.baseId}:${encodeURIComponent(route.ownerKey)}`;
    }
    delete route.baseId;
    delete route.ownerKey;
    edges.push({ source: `file:${route.file}`, target: route.id, label: 'routes', provenance: 'EXTRACTED' });
    graph.nodes.push(route);
    graph.edges.push(...edges, ...[...targets].map((target) => ({ source: route.id, target, label: 'handles', provenance: 'INFERRED' })));
  }
  graph.edges = [...new Map(graph.edges.map((edge) => [JSON.stringify(edge), edge])).values()];
  return graph;
}

function hasExportModifier(node) {
  return !!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function literalPath(node) {
  if (node && ts.isStringLiteral(node)) return node.text.startsWith('/') ? node.text : null;
  if (node && ts.isNoSubstitutionTemplateLiteral(node)) return node.text.startsWith('/') ? node.text : null;
  return null;
}
