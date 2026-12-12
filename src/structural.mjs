import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser } from 'web-tree-sitter';

const require = createRequire(import.meta.url);
const WASM_ROOT = path.dirname(require.resolve('tree-sitter-wasms/package.json'));
const EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.py'];
const VERSION = 1;
const TREE_CACHE_LIMIT = 48;
const disposeTrees = new FinalizationRegistry(tree => tree.delete());
const hash = (source) => createHash('sha256').update(source).digest('hex');
const cleanPath = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
const isPython = (file) => file.toLowerCase().endsWith('.py');
const languageFor = (file) => {
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (/\.(ts|mts|cts)$/.test(lower)) return 'typescript';
  if (isPython(file)) return 'python';
  if (/\.(js|jsx|mjs|cjs)$/.test(lower)) return 'javascript';
  return null;
};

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
  const trees = {};

  const diagnostics = [];

  for (const file of paths) {
    const source = input[file];
    const digest = hash(source);
    hashes[file] = digest;
    const language = languageFor(file);
    if (!language) continue;
    if (previous?._structuralVersion === VERSION && priorHashes[file] === digest && priorFacts[file]) {
      facts[file] = priorFacts[file];
      if (priorTrees[file]) trees[file] = priorTrees[file];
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
    facts[file] = { ...parsed.facts, errors: parsed.errors };
    trees[file] = { language, source, tree };
    disposeTrees.register(trees[file], tree, trees[file]);

  }

  // Retain only a bounded number of syntax trees; compact extracted facts can
  // still be reused for every unchanged file in the next graph build.
  const retained = {};
  for (const file of paths) if (trees[file]) retained[file] = trees[file];
  const retainedPaths = Object.keys(retained);
  for (const file of retainedPaths.slice(0, Math.max(0, retainedPaths.length - TREE_CACHE_LIMIT))) {
    if (retained[file] !== priorTrees[file]) {
      disposeTrees.unregister(retained[file]);
      retained[file].tree.delete();
    }
    delete retained[file];
  }
  // Cached facts also carry diagnostics, so cache hits produce the same report.
  for (const file of paths) if (facts[file]?.errors) {
    for (const issue of facts[file].errors) diagnostics.push({ file, ...issue });
  }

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
      const baseParts = from.split('/'); baseParts.pop();
      const dots = specifier.length - specifier.replace(/^\.+/, '').length;
      for (let i = 1; i < dots; i++) baseParts.pop();
      const base = [...baseParts, module].filter(Boolean).join('/');
      const candidates = [base, `${base}.py`, `${base}/__init__.py`];
      return candidates.find((candidate) => Object.hasOwn(input, candidate)) ?? null;
    }
    if (!specifier.startsWith('.')) return null;
    const parts = from.split('/'); parts.pop();
    for (const part of specifier.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop(); else parts.push(part);
    }
    const base = parts.join('/');
    return [base, ...EXTENSIONS.map((ext) => `${base}${ext}`), ...EXTENSIONS.map((ext) => `${base}/index${ext}`)]
      .find((candidate) => Object.hasOwn(input, candidate)) ?? null;
  };
  for (const file of paths) for (const imp of facts[file]?.imports ?? []) {
    const target = resolve(file, imp.specifier, imp.python);
    if (target) edges.push({ source: fileIds.get(file), target: fileIds.get(target), label: 'imports', provenance: 'EXTRACTED' });
  }

  const uniqueEdges = [...new Map(edges.map((edge) => [JSON.stringify(edge), edge])).values()];
  const result = { nodes, edges: uniqueEdges, files: hashes, diagnostics, _fileFacts: facts, _structuralVersion: VERSION };
  Object.defineProperty(result, '_trees', { value: retained, enumerable: false });
  return result;
}

function extract(file, source, root, language) {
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
    return null;
  };
  const isFunctionValueDeclaration = (node) => {
    if (python || node.type !== 'variable_declarator') return false;
    const value = getField(node, 'value');
    return value && ['arrow_function', 'function_expression', 'generator_function'].includes(value.type);
  };
  const isErrorNode = (node) => node.isError || node.isMissing;
  const visit = (node, parentId, scopeNames, className) => {
    if (isErrorNode(node)) {
      errors.push({ line: line(node), column: node.startPosition.column + 1, message: node.isMissing ? 'Missing syntax element' : 'Unrecognized syntax', kind: node.type === 'ERROR' ? 'ERROR' : 'MISSING' });
    }
    if (!python && (node.type === 'import_statement' || node.type === 'export_statement')) {
      if (node.type === 'import_statement') {
        const sourceNode = getField(node, 'source') ?? node.namedChildren.find((child) => child.type === 'string');
        const raw = textOf(sourceNode);
        if (raw) imports.push({ specifier: unquote(raw), python: false });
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
    const declaration = definitionKinds.has(node.type) || isFunctionValueDeclaration(node) || anonymousDefault;
    if (declaration) {
      const name = nameOf(node) ?? (node.type === 'variable_declarator' ? textOf(getField(node, 'name')) : defaultExport ? 'default' : null);
      if (name) {
        const type = node.type.includes('class') ? 'class' : 'function';
        const qualified = [...scopeNames, name].filter(Boolean).join('.');
        const key = `${type}:${file}:${qualified}`;
        const count = identities.get(key) ?? 0;
        identities.set(key, count + 1);
        const id = `${key}${count ? `#${count + 1}` : ''}`;
        const record = { id, name, type, file, line: line(node), endLine: endLine(node), _parent: parentId };
        if (className && type === 'function') record.className = className;
        definitions.push(record);
        currentId = id;
        nextScopes = [...scopeNames, name];
        if (type === 'class') nextClass = name;
      }
    }
    for (const child of node.namedChildren) visit(child, currentId, nextScopes, nextClass);
  };
  visit(root, fileId, [], null);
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
