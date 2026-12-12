import { createHash } from 'node:crypto';
import ts from 'typescript';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
const CACHE_VERSION = 2;
const hash = (source) => createHash('sha256').update(source).digest('hex');
const isFunctionLike = (node) => ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
const posLine = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
const clean = (s) => String(s).replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * Build a small, deterministic static graph from an in-memory source tree.
 * `previous` may be a prior result from this function; unchanged files reuse
 * their parsed facts while all cross-file links are resolved from the new tree.
 */
export function analyze(files, previous) {
  const input = Object.fromEntries(Object.entries(files ?? {}).map(([p, source]) => [clean(p), String(source)]));
  const paths = Object.keys(input).sort();
  const oldHashes = previous?.files ?? {};
  const oldFacts = previous?._fileFacts ?? {};
  const fileFacts = {};
  const hashes = {};

  for (const file of paths) {
    const digest = hash(input[file]);
    hashes[file] = digest;
    if (previous?._analyzerVersion === CACHE_VERSION && oldHashes[file] === digest && oldFacts[file]) fileFacts[file] = oldFacts[file];
    else fileFacts[file] = parseFile(file, input[file]);
  }

  const nodes = [];
  const edges = [];
  const symbols = new Map();
  const fileNodeIds = new Map();
  for (const file of paths) {
    const fileId = `file:${file}`;
    fileNodeIds.set(file, fileId);
    nodes.push({ id: fileId, name: file.split('/').at(-1), type: 'file', file, line: 1, endLine: input[file].split('\n').length });
  }
  for (const file of paths) {
    const facts = fileFacts[file];
    for (const decl of facts.declarations) {
      nodes.push(decl.node);
      if (decl.exportName) {
        const key = `${file}\0${decl.exportName}`;
        const bucket = symbols.get(key) ?? [];
        bucket.push(decl.node.id);
        symbols.set(key, bucket);
      }
    }
  }

  const resolveModule = (from, specifier) => {
    if (!specifier.startsWith('.')) return null;
    const baseParts = from.split('/'); baseParts.pop();
    for (const part of specifier.split('/')) {
      if (part === '.' || !part) continue;
      if (part === '..') baseParts.pop(); else baseParts.push(part);
    }
    const base = baseParts.join('/');
    const candidates = [base, ...SOURCE_EXTENSIONS.map((ext) => base + ext), ...SOURCE_EXTENSIONS.map((ext) => `${base}/index${ext}`)];
    return candidates.find((candidate) => Object.hasOwn(input, candidate)) ?? null;
  };

  const exportTarget = (modulePath, exported) => {
    const candidates = symbols.get(`${modulePath}\0${exported}`) ?? [];
    return candidates.length === 1 ? candidates[0] : null;
  };

  for (const file of paths) {
    const facts = fileFacts[file];
    const imports = new Map();
    for (const imp of facts.imports) {
      const targetFile = resolveModule(file, imp.specifier);
      if (!targetFile) continue;
      edges.push({ source: fileNodeIds.get(file), target: fileNodeIds.get(targetFile), label: 'imports' });
      for (const binding of imp.bindings) imports.set(binding.local, { file: targetFile, imported: binding.imported, namespace: binding.imported === '*' });
    }
    for (const exp of facts.reExports) {
      const targetFile = resolveModule(file, exp.specifier);
      const target = targetFile && exportTarget(targetFile, exp.imported);
      if (target) edges.push({ source: fileNodeIds.get(file), target, label: 're-exports' });
    }
    for (const call of facts.calls) {
      let target = null;
      if (call.callee.length === 1) {
        const local = facts.declarationsByName[call.callee[0]];
        target = local?.length === 1 ? local[0] : null;
        if (!target) {
          const binding = imports.get(call.callee[0]);
          if (binding && !binding.namespace) target = exportTarget(binding.file, binding.imported);
        }
      } else if (call.callee.length === 2) {
        const binding = imports.get(call.callee[0]);
        if (binding?.namespace) target = exportTarget(binding.file, call.callee[1]);
        if (!target && call.callee[0] === 'this' && call.ownerClass) {
          const m = facts.classMethods[call.ownerClass]?.[call.callee[1]];
          target = m?.length === 1 ? m[0] : null;
        }
      }
      if (target && call.from !== target) edges.push({ source: call.from, target, label: 'calls' });
    }
  }
  const uniqueEdges = new Map(edges.map((edge) => [JSON.stringify(edge), edge]));
  return { nodes, edges: [...uniqueEdges.values()], files: hashes, _fileFacts: fileFacts, _analyzerVersion: CACHE_VERSION };
}

function parseFile(file, source) {
  const lower = file.toLowerCase();
  const kind = lower.endsWith('.tsx') || lower.endsWith('.jsx') ? ts.ScriptKind.TSX :
    /\.(js|jsx|mjs|cjs)$/.test(lower) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const declarations = [];
  const imports = [];
  const reExports = [];
  const localExports = [];
  const calls = [];
  const declarationsByName = Object.create(null);
  const classMethods = Object.create(null);
  const functionStack = [];
  const classStack = [];
  const identityCounts = new Map();
  const topId = `file:${file}`;
  const exported = new Set();
  const addDecl = (node, name, type, className) => {
    if (!name) return null;
    const parent = functionStack.at(-1);
    const qualified = [...classStack, ...functionStack.map((scope) => scope.name), name].filter(Boolean).join('.');
    const identityKey = `${type}:${file}:${qualified}`;
    const occurrence = identityCounts.get(identityKey) ?? 0;
    identityCounts.set(identityKey, occurrence + 1);
    const id = `${identityKey}${occurrence ? `#${occurrence + 1}` : ''}`;
    const record = { id, name, type, file, line: posLine(sf, node.getStart(sf)), endLine: posLine(sf, node.end), ...(className ? { className } : {}) };
    declarations.push({ node: record, name, exportName: exported.has(node) ? name : null });
    (declarationsByName[name] ??= []).push(id);
    if (className) ((classMethods[className] ??= Object.create(null))[name] ??= []).push(id);
    return { id, className: className ?? null, parent: parent?.id ?? topId };
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = [];
      const clause = node.importClause;
      if (clause?.name) bindings.push({ local: clause.name.text, imported: 'default' });
      const nb = clause?.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) bindings.push({ local: nb.name.text, imported: '*' });
      if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) bindings.push({ local: el.name.text, imported: el.propertyName?.text ?? el.name.text });
      imports.push({ specifier: node.moduleSpecifier.text, bindings });
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) for (const e of clause.elements) reExports.push({ specifier: node.moduleSpecifier.text, imported: e.propertyName?.text ?? e.name.text });
      else if (!clause) reExports.push({ specifier: node.moduleSpecifier.text, imported: '*' });
    }
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const e of node.exportClause.elements) {
        if (node.moduleSpecifier) exported.add(e);
        else localExports.push({ local: e.propertyName?.text ?? e.name.text, exported: e.name.text });
      }
    }
    const isDefault = !!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default);
    if (ts.isFunctionLike(node) && ((node.name && ts.isIdentifier(node.name)) || (ts.isFunctionDeclaration(node) && isDefault))) {
      const name = node.name?.text ?? 'default';
      const decl = addDecl(node, name, 'function', classStack.at(-1));
      if (decl) {
        functionStack.push({ ...decl, name });
        if (isDefault) declarations.at(-1).exportName = 'default';
      }
    } else if (ts.isClassDeclaration(node) && (node.name || isDefault)) {
      const name = node.name?.text ?? 'default';
      const decl = addDecl(node, name, 'class');
      if (decl && isDefault) declarations.at(-1).exportName = 'default';
      if (decl) classStack.push(name);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      const decl = addDecl(node, node.name.text, 'function', classStack.at(-1));
      if (decl) functionStack.push({ ...decl, name: node.name.text });
    }
    if (ts.isCallExpression(node)) {
      const from = functionStack.at(-1)?.id ?? topId;
      const callee = callPath(node.expression);
      if (callee) calls.push({ from, callee, ownerClass: functionStack.at(-1)?.className ?? null });
    }
    if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
      localExports.push({ local: node.expression.text, exported: 'default' });
    }
    ts.forEachChild(node, visit);
    if (ts.isFunctionLike(node) && ((node.name && ts.isIdentifier(node.name)) || (ts.isFunctionDeclaration(node) && isDefault))) functionStack.pop();
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) functionStack.pop();
    if (ts.isClassDeclaration(node) && node.name) classStack.pop();
  };
  visit(sf);

  // Mark declarations exported, including `export function`, `export class`, and `export const`.
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) continue;
    const isExport = !!(ts.getCombinedModifierFlags(stmt) & ts.ModifierFlags.Export);
    if (!isExport) continue;
    const name = stmt.name?.text;
    if (name) for (const decl of declarations) if (decl.name === name && decl.node.line === posLine(sf, stmt.getStart(sf))) decl.exportName = isExport && (ts.getCombinedModifierFlags(stmt) & ts.ModifierFlags.Default) ? 'default' : name;
    if ((ts.isVariableStatement(stmt) || ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) exported.add(stmt);
    if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) if (ts.isIdentifier(d.name)) {
      const decl = declarations.find((x) => x.name === d.name.text && x.node.line >= posLine(sf, stmt.getStart(sf)) && x.node.line <= posLine(sf, stmt.end));
      if (decl) decl.exportName = d.name.text;
    }
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      const decl = declarations.find((x) => x.name === stmt.name.text && x.node.line === posLine(sf, stmt.getStart(sf)));
      if (decl) decl.exportName = (ts.getCombinedModifierFlags(stmt) & ts.ModifierFlags.Default) ? 'default' : stmt.name.text;
    }
  }
  for (const entry of localExports) {
    const decl = declarations.find((candidate) => candidate.name === entry.local);
    if (decl) decl.exportName = entry.exported;
  }
  return { declarations, imports, reExports, calls, declarationsByName, classMethods };
}

function callPath(expr) {
  if (ts.isIdentifier(expr)) return [expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    const left = callPath(expr.expression);
    return left ? [...left, expr.name.text] : null;
  }
  if (ts.isElementAccessExpression(expr) && expr.argumentExpression && ts.isStringLiteral(expr.argumentExpression)) {
    const left = callPath(expr.expression);
    return left ? [...left, expr.argumentExpression.text] : null;
  }
  return null;
}
