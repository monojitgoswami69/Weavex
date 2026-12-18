import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { Language, Parser } from 'web-tree-sitter';
import { extractPythonStructural } from './structural-python.mjs';
import { extractJsStructural } from './structural-js.mjs';
import { sanitizeFileFacts } from './sanitize.mjs';
import { extraLanguageFor, extraConfig, detectLanguage, buildCallHeritage } from './multilang.mjs';

const require = createRequire(import.meta.url);
const WASM_ROOT = path.dirname(require.resolve('tree-sitter-wasms/package.json'));
const EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];
const VERSION = 6;
const TREE_CACHE_LIMIT = 48;
const disposeTrees = new FinalizationRegistry(tree => tree.delete());
const hash = (source) => createHash('sha256').update(source).digest('hex');
const cleanPath = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
const isPython = (file) => file.toLowerCase().endsWith('.py');
const languageFor = (file) => {
  const lower = file.toLowerCase();
  const extra = extraLanguageFor(file);
  if (extra) return extra;
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'tsx';
  if (/\.(ts|mts|cts)$/.test(lower)) return 'typescript';
  if (isPython(file)) return 'python';
  if (/\.(js|mjs|cjs)$/.test(lower)) return 'javascript';
  return null;
};

function scriptKindFor(file) {
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(ts|mts|cts)$/.test(lower)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function recoverWithTypeScript(file, source, rawErrors) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  if ((sf.parseDiagnostics ?? []).length > 0) return null;
  const definitions = [];
  const imports = [];
  const identities = new Map();
  const fileId = `file:${file}`;
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const propName = (node) => {
    if (!node) return null;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
    return node.getText(sf).replace(/^['"]|['"]$/g, '') || null;
  };
  const visit = (node, parentId, scopeNames, className) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, python: false });
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if ((callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) &&
          node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
        imports.push({ specifier: node.arguments[0].text, python: false });
      }
    }

    let declName = null;
    let declType = null;
    let declNode = node;
    let assigned = null;

    const hasDefaultModifier = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
    if (ts.isFunctionDeclaration(node) && (node.name || hasDefaultModifier)) {
      declName = node.name?.text ?? 'default';
      declType = 'function';
    } else if (ts.isClassDeclaration(node) && (node.name || hasDefaultModifier)) {
      declName = node.name?.text ?? 'default';
      declType = 'class';
    } else if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && node.body) {
      declName = propName(node.name);
      declType = 'function';
    } else if (ts.isConstructorDeclaration(node) && node.body) {
      declName = 'constructor';
      declType = 'function';
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      declName = node.name.text;
      declType = 'function';
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        (ts.isArrowFunction(node.right) || ts.isFunctionExpression(node.right))) {
      const leftText = node.left.getText(sf).trim();
      if (/^(?:[\w$]+\.)*[\w$]+$/.test(leftText)) {
        assigned = leftText;
        declName = leftText.split('.').at(-1);
        declType = 'function';
      }
    } else if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && ts.isExportAssignment(node.parent)) {
      declName = 'default';
      declType = 'function';
    }

    let currentId = parentId;
    let nextScopes = scopeNames;
    let nextClass = className;
    if (declName && declType) {
      const qualified = [...scopeNames, assigned ?? declName].filter(Boolean).join('.');
      const key = `${declType}:${file}:${qualified}`;
      const count = identities.get(key) ?? 0;
      identities.set(key, count + 1);
      const id = `${key}${count ? `#${count + 1}` : ''}`;
      const record = {
        id, name: declName, type: declType, file,
        line: lineOf(declNode.getStart(sf)),
        endLine: lineOf(declNode.getEnd()),
        _parent: parentId,
      };
      if (className && declType === 'function') record.className = className;
      definitions.push(record);
      currentId = id;
      nextScopes = [...scopeNames, assigned ?? declName];
      if (declType === 'class') nextClass = declName;
    }
    ts.forEachChild(node, (child) => visit(child, currentId, nextScopes, nextClass));
  };
  visit(sf, fileId, [], null);
  return {
    facts: { definitions, imports },
    errors: [{
      line: rawErrors[0]?.line ?? 1,
      column: rawErrors[0]?.column ?? 1,
      kind: 'recovered',
      severity: 'info',
      engine: 'typescript-fallback',
      grammarErrors: rawErrors.length,
      recoveredDefinitions: definitions.length,
      recoveredImports: imports.length,
      message: 'Tree-sitter grammar failed; syntax verified and AST recovered via TypeScript parser',
    }],
  };
}

let runtimePromise;
const parsers = new Map();
async function getParser(language) {
  if (!runtimePromise) runtimePromise = Parser.init();
  await runtimePromise;
  if (!parsers.has(language)) {
    const wasm = path.join(WASM_ROOT, 'out', `tree-sitter-${language}.wasm`);
    const parser = new Parser();
    parser.setLanguage(await Language.load(wasm));
    parsers.set(language, parser);
  }
  return parsers.get(language);
}

/**
 * Build a syntax-only graph from a map of repo-relative paths to source text.
 * A previous result can be passed to reuse unchanged facts and incrementally
 * edit a retained syntax tree for changed files.
 */
export async function structural(files, previous) {
  const input = Object.fromEntries(Object.entries(files ?? {}).map(([file, source]) => [cleanPath(file), String(source)]));
  const paths = Object.keys(input).sort();
  const priorHashes = previous?.files ?? {};
  const priorFacts = previous?._fileFacts ?? {};
  const priorTrees = previous?._trees ?? {};
  const facts = {};
  const hashes = {};
  const retained = {};
  const cachePaths = new Set(paths.slice(-TREE_CACHE_LIMIT));

  const diagnostics = [];

  for (const file of paths) {
    const source = input[file];
    const digest = hash(source);
    hashes[file] = digest;
    // Content-aware routing for ambiguous extensions (.h -> C or C++).
    const language = detectLanguage(file, source) || languageFor(file);
    if (!language) continue;
    if (previous?._structuralVersion === VERSION && priorHashes[file] === digest && priorFacts[file]) {
      facts[file] = priorFacts[file];
      if (cachePaths.has(file) && priorTrees[file]) retained[file] = priorTrees[file];
      continue;
    }
    const parser = await getParser(language);
    let oldEntry = priorTrees[file];
    let oldTree;
    if (oldEntry?.language === language) {
      oldTree = typeof oldEntry.tree.copy === 'function' ? oldEntry.tree.copy() : oldEntry.tree;
      editTree(oldTree, oldEntry.source, source);
    }
    const tree = parser.parse(source, oldTree);
    oldTree?.delete?.();
    const parsed = extract(file, source, tree.rootNode, language);
    const richFacts = extraConfig(language)
      ? {}
      : language === 'python'
        ? { py: extractPythonStructural(file, source, tree.rootNode) }
        : { js: extractJsStructural(file, source, tree.rootNode, language) };
    facts[file] = { ...parsed.facts, ...richFacts, errors: parsed.errors };
    if (extraConfig(language)) facts[file].language = language;
    // Free uncached WASM trees immediately, even on very large snapshots.
    if (cachePaths.has(file)) {
      retained[file] = { language, source, tree };
      disposeTrees.register(retained[file], tree, retained[file]);
    } else tree.delete();
  }
  // Cached facts also carry diagnostics, so cache hits produce the same report.
  for (const file of paths) if (facts[file]?.errors) {
    for (const issue of facts[file].errors) diagnostics.push({ file, ...issue });
  }

  // I-SEC-01: redact credentials/tokens inside module specifiers at the
  // production point so raw secrets never enter the in-memory graph, the
  // structural preview, or any persistence path. Legitimate specifiers are
  // byte-identical, so import resolution below is unaffected. In-place and
  // idempotent, so reused prior facts keep their identity.
  sanitizeFileFacts(facts);

  const nodes = [];
  const edges = [];
  const fileIds = new Map();
  for (const file of paths) {
    const id = `file:${file}`;
    fileIds.set(file, id);
    nodes.push({ id, name: file.split('/').at(-1), type: 'file', file, line: 1, endLine: Math.max(1, input[file].split('\n').length) });
  }
  for (const file of paths) {
    for (const node of facts[file]?.definitions ?? []) {
      const { _parent, ...publicNode } = node;
      nodes.push(publicNode);
    }
    for (const definition of facts[file]?.definitions ?? []) {
      const parent = definition._parent ?? fileIds.get(file);
      edges.push({ source: parent, target: definition.id, label: 'contains', provenance: 'EXTRACTED' });
    }
  }
  const resolve = (from, specifier, python = false) => {
    if (python) {
      const module = specifier.replace(/^\.+/, '').replace(/\./g, '/');
      if (!module) return null;
      const dots = specifier.length - specifier.replace(/^\.+/, '').length;
      const baseParts = dots ? from.split('/').slice(0, -dots) : [];
      if (dots && !baseParts.length) return null;
      const base = [...baseParts, module].filter(Boolean).join('/');
      const candidates = [base, `${base}.py`, `${base}/__init__.py`];
      return candidates.find((candidate) => Object.hasOwn(input, candidate)) ?? null;
    }
    if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return null;
    const base = path.posix.join(path.posix.dirname(from), specifier);
    if (base === '..' || base.startsWith('../')) return null;
    const suffix = path.posix.extname(base);
    const substitutions = {
      '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.cjs': ['.cts'], '.mjs': ['.mts'],
    };
    const targets = (substitutions[suffix] ?? []).map(ext => base.slice(0, -suffix.length) + ext);
    if (/\.[cm]?tsx?$/i.test(from)) targets.push(base);
    else targets.unshift(base);
    for (const ext of EXTENSIONS) targets.push(base + ext);
    for (const ext of EXTENSIONS) targets.push(path.posix.join(base, 'index' + ext));
    return targets.find(candidate => Object.hasOwn(input, candidate)) ?? null;
  };
  for (const file of paths) for (const imp of facts[file]?.imports ?? []) {
    const extra = extraConfig(extraLanguageFor(file));
    const target = extra ? extra.resolveImport(file, imp.specifier, input) : resolve(file, imp.specifier, imp.python);
    if (target && target !== file) edges.push({ source: fileIds.get(file), target: fileIds.get(target), label: 'imports', provenance: 'EXTRACTED' });
  }
  const built = buildCallHeritage(facts, input);
  edges.push(...built.edges);
  nodes.push(...built.nodes);

  const uniqueEdges = [...new Map(edges.map((edge) => [JSON.stringify(edge), edge])).values()];
  const result = { nodes, edges: uniqueEdges, unresolved: built.unresolved, files: hashes, diagnostics, _fileFacts: facts, _structuralVersion: VERSION };
  Object.defineProperty(result, '_trees', { value: retained, enumerable: false });
  return result;
}

function extract(file, source, root, language) {
  const extra = extraConfig(language);
  if (extra) return { facts: extra.extract(file, source, root), errors: [] };
  const python = language === 'python';
  const definitions = [];
  const imports = [];
  const errors = [];
  const identities = new Map();
  const fileId = `file:${file}`;
  const definitionKinds = python
    ? new Set(['function_definition', 'class_definition'])
    : new Set(['function_declaration', 'generator_function_declaration', 'class_declaration', 'method_definition']);
  const getField = (node, name) => node.childForFieldName(name);
  const textOf = (node) => node?.text ?? '';
  const line = (node) => node.startPosition.row + 1;
  const endLine = (node) => node.endPosition.row + 1;
  const childByType = (node, type) => node.namedChildren.find((child) => child.type === type);
  const nameOf = (node) => {
    const field = getField(node, 'name');
    if (field) return textOf(field).replace(/^['"]|['"]$/g, '');
    if (node.type === 'method_definition') {
      const property = getField(node, 'name') ?? node.namedChildren[0];
      return textOf(property).replace(/^['"]|['"]$/g, '') || null;
    }
    if (node.type === 'field_definition' || node.type === 'public_field_definition') {
      const property = node.namedChildren.find((c) => c.type === 'property_identifier' || c.type === 'identifier');
      return textOf(property).replace(/^['"]|['"]$/g, '') || null;
    }
    return null;
  };
  const isFunctionValueDeclaration = (node) => {
    if (python || node.type !== 'variable_declarator') return false;
    const value = getField(node, 'value');
    return value && ['arrow_function', 'function_expression', 'generator_function'].includes(value.type);
  };
  // AN-08: a class field initialized with a function/arrow is a method symbol
  // (e.g. `handler = () => {}`), not just a property. Extract it so calls resolve.
  const isClassFunctionField = (node) => {
    if (python || (node.type !== 'public_field_definition' && node.type !== 'field_definition')) return false;
    const fnTypes = ['arrow_function', 'function_expression', 'generator_function'];
    const value = getField(node, 'value') ?? node.namedChildren.find((c) => fnTypes.includes(c.type));
    return !!value && fnTypes.includes(value.type);
  };
  const isErrorNode = (node) => node.isError || node.isMissing;
  const visit = (node, parentId, scopeNames, className) => {
    // The bundled grammar predates TS 5.0 type-only wildcard re-exports.
    const typeStar = node.isError && (language === 'typescript' || language === 'tsx') && node.text === 'type' &&
      node.parent?.type === 'export_statement' && /^export\s+type\s+\*\s+from\s+['"]/.test(node.parent.text);
    if (isErrorNode(node) && !typeStar) {
      errors.push({ line: line(node), column: node.startPosition.column + 1, message: node.isMissing ? 'Missing syntax element' : 'Unrecognized syntax', kind: node.type === 'ERROR' ? 'ERROR' : 'MISSING' });
    }
    if (!python && (node.type === 'import_statement' || node.type === 'export_statement')) {
      const specifier = getField(node, 'source');
      if (specifier) imports.push({ specifier: unquote(specifier.text), python: false });
    }
    if (!python && node.type === 'call_expression') {
      const callee = getField(node, 'function');
      if (callee?.type === 'import' || (callee?.type === 'identifier' && callee.text === 'require')) {
        const arg = getField(node, 'arguments')?.namedChild(0);
        if (arg?.type === 'string') imports.push({ specifier: unquote(arg.text), python: false });
      }
    }
    if (python && node.type === 'import_statement') {
      const match = textOf(node).match(/^\s*import\s+([\w.]+)/);
      if (match) imports.push({ specifier: match[1], python: true });
    }
    if (python && node.type === 'import_from_statement') {
      const match = textOf(node).match(/^\s*from\s+([.\w]+)\s+import\b/);
      if (match) imports.push({ specifier: match[1], python: true });
    }

    let currentId = parentId;
    let nextScopes = scopeNames;
    let nextClass = className;
    const defaultExport = node.parent?.type === 'export_statement' && /^\s*export\s+default\b/.test(node.parent.text ?? '');
    const anonymousDefault = defaultExport && ['function_expression', 'arrow_function', 'class'].includes(node.type);
    const assignment = !python && node.type === 'assignment_expression' &&
      ['arrow_function', 'function_expression', 'generator_function'].includes(getField(node, 'right')?.type);
    const left = assignment ? getField(node, 'left') : null;
    const assigned = left && /^(?:[\w$]+\.)*[\w$]+$/.test(left.text) ? left.text : null;
    const declaration = assigned || definitionKinds.has(node.type) || isFunctionValueDeclaration(node) || isClassFunctionField(node) || anonymousDefault;
    if (declaration) {
      const name = assigned ? assigned.split('.').at(-1) : nameOf(node) ?? (node.type === 'variable_declarator' ? textOf(getField(node, 'name')) : defaultExport ? 'default' : null);
      if (name) {
        const type = node.type.includes('class') ? 'class' : 'function';
        const qualified = [...scopeNames, assigned ?? name].filter(Boolean).join('.');
        const key = `${type}:${file}:${qualified}`;
        const count = identities.get(key) ?? 0;
        identities.set(key, count + 1);
        const id = `${key}${count ? `#${count + 1}` : ''}`;
        const record = { id, name, type, file, line: line(node), endLine: endLine(node), _parent: parentId };
        if (className && type === 'function') record.className = className;
        definitions.push(record);
        currentId = id;
        nextScopes = [...scopeNames, assigned ?? name];
        if (type === 'class') nextClass = name;
      }
    }
    for (const child of node.namedChildren) visit(child, currentId, nextScopes, nextClass);
  };
  visit(root, fileId, [], null);
  if (errors.length && !python) {
    const recovered = recoverWithTypeScript(file, source, errors);
    if (recovered) return recovered;
  }
  return { facts: { definitions, imports }, errors };
}

function unquote(value) {
  return value.length >= 2 ? value.slice(1, -1) : value;
}

function editTree(tree, oldSource, newSource) {
  let prefix = 0;
  const max = Math.min(oldSource.length, newSource.length);
  while (prefix < max && oldSource.charCodeAt(prefix) === newSource.charCodeAt(prefix)) prefix++;
  if (prefix > 0 && prefix < oldSource.length && /[\uD800-\uDBFF]/.test(oldSource[prefix - 1])) prefix--;
  let suffix = 0;
  while (suffix < oldSource.length - prefix && suffix < newSource.length - prefix &&
    oldSource.charCodeAt(oldSource.length - suffix - 1) === newSource.charCodeAt(newSource.length - suffix - 1)) suffix++;
  const oldEnd = oldSource.length - suffix;
  const newEnd = newSource.length - suffix;
  const startIndex = prefix;
  const oldEndIndex = oldEnd;
  const newEndIndex = newEnd;
  tree.edit({
    startIndex, oldEndIndex, newEndIndex,
    startPosition: positionAt(oldSource, prefix),
    oldEndPosition: positionAt(oldSource, oldEnd),
    newEndPosition: positionAt(newSource, newEnd),
  });
}

function positionAt(source, offset) {
  const before = source.slice(0, offset);
  const row = (before.match(/\n/g) ?? []).length;
  const lastNewline = before.lastIndexOf('\n');
  const columnText = before.slice(lastNewline + 1);
  return { row, column: columnText.length };
}
