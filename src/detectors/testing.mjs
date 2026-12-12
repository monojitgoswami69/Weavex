/**
 * Testing, fixture, mock, and architectural documentation detector for Weavex.
 *
 * Detects:
 *   - JS/TS test files (`*.test.*`, `*.spec.*`, `__tests__/**`) and Python test
 *     files (`test_*.py`, `*_test.py`, `tests/**.py`)
 *   - Test frameworks (`jest`, `vitest`, `node:test`, `mocha`, `pytest`, `unittest`)
 *   - `test_suite` and `test_case` nodes (capped at 50 test cases per file)
 *   - `tests` edges from `test_suite` to imported/called/inferred project modules
 *   - `mock` nodes and `mocks` edges (`jest.mock`, `vi.mock`, `mock.module`,
 *     `unittest.mock.patch`, `@patch`)
 *   - `fixture` nodes and `uses_fixture` edges (`@pytest.fixture`, `fixtures/`,
 *     `__fixtures__/`)
 *   - Documentation (`document`) and ADR (`architectural_decision`) nodes with
 *     `documents` edges to referenced repository files (capped per document)
 */

import path from 'node:path';
import ts from 'typescript';
import { isProductionFile } from '../contexts.mjs';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { linkTestOverrides, programFor } from '../typescript.mjs';

const DETECTOR = 'testing';
const MAX_TESTS_PER_FILE = 50;
const MAX_DOC_EDGES_PER_FILE = 25;

const JS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);
const RESOLVE_JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const JS_TEST_FILE_RE = /(?:^|\/)(?:__tests__\/.+\.(?:[cm]?js|jsx|tsx?)|[^/]+\.(?:test|spec)\.(?:[cm]?js|jsx|tsx?))$/i;
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|tests\/.+\.py)$/i;
const FIXTURE_FILE_RE = /(?:^|\/)(?:fixtures|__fixtures__)\//i;
const DOC_FILE_RE = /(?:^|\/)(?:README[^/]*\.md|docs\/.+\.md|ARCHITECTURE\.md|CONTRIBUTING\.md|adr\/[^/]+\.md|ADR-[^/]+\.md)$/i;
const ADR_PATH_RE = /(?:^|\/)(?:docs\/adr\/[^/]+\.md|adr\/[^/]+\.md|ADR-[^/]+\.md)$/i;
const ADR_TITLE_RE = /^#\s*ADR[- ]?\d+/i;

const cleanPath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

const isEnvFile = (file) => /(?:^|\/)\.env(?:\.|$)/i.test(file);

const isJsFile = (file) => JS_EXTS.has(path.posix.extname(file).toLowerCase());
const isPyFile = (file) => path.posix.extname(file).toLowerCase() === '.py';

function isJsTestFile(file) {
  return JS_TEST_FILE_RE.test(file);
}

function isPyTestFile(file) {
  if (!PY_TEST_FILE_RE.test(file)) return false;
  const base = path.posix.basename(file);
  // conftest.py defines fixtures rather than being a test suite itself
  if (base === '__init__.py' || base === 'conftest.py') return false;
  return true;
}

function isTestFile(file) {
  return isJsTestFile(file) || isPyTestFile(file);
}

function addEdge(builder, { source, target, label, provenance, file, line, method, detail, confidence, metadata }) {
  const ev = makeEvidence({
    file,
    line,
    detector: DETECTOR,
    method,
    provenance,
    confidence,
    detail,
  });
  return builder.addEdge({
    source,
    target,
    label,
    provenance,
    detector: DETECTOR,
    file,
    line,
    confidence,
    metadata,
    evidence: [ev],
  });
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function stringLiteralText(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function calleeParts(expr) {
  if (ts.isIdentifier(expr)) {
    return { object: null, method: expr.text, sub: null };
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const inner = expr.expression;
    if (ts.isIdentifier(inner)) {
      return { object: inner.text, method: expr.name.text, sub: null };
    }
    if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.expression)) {
      return { object: inner.expression.text, method: inner.name.text, sub: expr.name.text };
    }
  }
  return { object: null, method: null, sub: null };
}

function getJsSourceFile(file, source, programMap) {
  const cached = programMap.get(file);
  if (cached) return cached;
  const ext = path.posix.extname(file).toLowerCase();
  const kind = ext === '.tsx' || ext === '.jsx'
    ? ts.ScriptKind.TSX
    : ['.js', '.jsx', '.mjs', '.cjs'].includes(ext)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

function resolveJsRelativeFile(fromFile, specifier, allFiles) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const baseDir = path.posix.dirname(fromFile);
  const resolved = cleanPath(path.posix.normalize(path.posix.join(baseDir, specifier)));
  const candidates = [resolved];
  if (/\.js$/i.test(resolved)) {
    const stem = resolved.slice(0, -3);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      candidates.push(`${stem}${ext}`);
    }
  }
  for (const ext of RESOLVE_JS_EXTS) {
    candidates.push(`${resolved}${ext}`);
  }
  for (const ext of RESOLVE_JS_EXTS) {
    candidates.push(`${resolved}/index${ext}`);
  }
  for (const candidate of candidates) {
    if (allFiles.has(candidate)) return candidate;
  }
  return null;
}

function resolvePyModuleTarget(target, allFiles, builder) {
  if (!target) return null;
  const parts = target.split('.').filter(Boolean);
  if (!parts.length) return null;

  // Try full dotted path as file, then parent module + trailing symbol name
  const candidates = [];
  const fullPath = parts.join('/');
  candidates.push({ file: `${fullPath}.py`, symbol: null });
  candidates.push({ file: `${fullPath}/__init__.py`, symbol: null });
  candidates.push({ file: `src/${fullPath}.py`, symbol: null });
  candidates.push({ file: `src/${fullPath}/__init__.py`, symbol: null });

  if (parts.length > 1) {
    const modPath = parts.slice(0, -1).join('/');
    const sym = parts.at(-1);
    candidates.push({ file: `${modPath}.py`, symbol: sym });
    candidates.push({ file: `${modPath}/__init__.py`, symbol: sym });
    candidates.push({ file: `src/${modPath}.py`, symbol: sym });
    candidates.push({ file: `src/${modPath}/__init__.py`, symbol: sym });
  }

  for (const { file, symbol } of candidates) {
    if (!allFiles.has(file)) continue;
    if (symbol) {
      const symNode = builder.nodesInFile(file).find(
        (n) => n.name === symbol && (n.type === 'function' || n.type === 'class' || n.type === 'method')
      );
      if (symNode) return { nodeId: symNode.id, file };
    }
    const fileId = `file:${file}`;
    if (builder.hasNode(fileId)) return { nodeId: fileId, file };
  }
  return null;
}

// --- substitutes -------------------------------------------------------------
// A mock with a real implementation replaces a module or a declaration of the
// project. The replaced side is identified from the import that carries it, so
// only relationships the source states are emitted; everything else is reported.
const REGISTER_METHODS = new Set(['register', 'registerInstance', 'registerSingleton']);
const MANUAL_MOCK_RE = /(?:^|\/)__mocks__\/(.+)$/;
const MAPPER_FIELD_RE = /\b(?:moduleNameMapper|alias)\s*:\s*\{/g;
const MAPPER_PAIR_RE = /'([^'\n]*)'\s*:\s*'([^'\n]*)'|"([^"\n]*)"\s*:\s*"([^"\n]*)"|\[\s*'([^'\n]*)'\s*,\s*'([^'\n]*)'\s*\]/g;
const PLAIN_MODULE_RE = /^[\w@/*.-]+$/;
const TSCONFIG_RE = /(?:^|\/)[jt]sconfig(?:\.[^/]+)?[.]json$/;

/** Text between the braces of the object literal whose opening brace is at `open`. */
function balancedObject(text, open) {
  let depth = 0;
  let quote = null;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = null;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(open + 1, index);
  }
  return '';
}

/** `paths` aliases of every TypeScript configuration, keyed by the directory holding it. */
function compilerAliasConfigs(files) {
  const configs = new Map();
  for (const [file, text] of files) {
    if (!TSCONFIG_RE.test(file)) continue;
    const options = ts.parseConfigFileTextToJson(file, text).config?.compilerOptions;
    if (!options?.paths || typeof options.paths !== 'object' || Array.isArray(options.paths)) continue;
    const dir = path.posix.dirname(file);
    configs.set(dir, { dir, baseUrl: typeof options.baseUrl === 'string' ? cleanPath(path.posix.join(dir, options.baseUrl)) : dir, paths: options.paths });
  }
  return configs;
}

/** Resolve a module specifier written in `fromFile`: a relative path, or an alias of the nearest configuration. */
function resolveJsModule(fromFile, specifier, allFiles, configs) {
  const relative = resolveJsRelativeFile(fromFile, specifier, allFiles);
  if (relative || specifier.startsWith('.') || !configs.size) return relative;
  let dir = path.posix.dirname(fromFile);
  while (!configs.has(dir) && dir !== '.' && dir !== '/') dir = path.posix.dirname(dir);
  const config = configs.get(dir);
  if (!config) return null;
  for (const [pattern, targets] of Object.entries(config.paths)) {
    const star = pattern.indexOf('*');
    const prefix = pattern.slice(0, star < 0 ? pattern.length : star);
    const suffix = star < 0 ? '' : pattern.slice(star + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
    for (const target of Array.isArray(targets) ? targets : []) {
      if (typeof target !== 'string') continue;
      const base = cleanPath(path.posix.normalize(path.posix.join(config.baseUrl, target.replace('*', wildcard))));
      const candidates = [base, ...RESOLVE_JS_EXTS.map((ext) => `${base}${ext}`), ...RESOLVE_JS_EXTS.map((ext) => `${base}/index${ext}`)];
      const found = candidates.find((candidate) => allFiles.has(candidate));
      if (found) return found;
    }
  }
  return null;
}

/** The import or `require` that binds `local` in a file, if any. */
function importedAs(sf, local) {
  const specifierOf = (node) => (node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) ? node.arguments[0].text : null);
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (clause?.name && clause.name.text === local) found = { specifier: node.moduleSpecifier.text };
      else if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === local) found = { specifier: node.moduleSpecifier.text };
      else if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.name.text === local) found = { specifier: node.moduleSpecifier.text, imported: (element.propertyName ?? element.name).text };
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === 'require' && specifierOf(node.initializer)) {
      const specifier = specifierOf(node.initializer);
      if (ts.isIdentifier(node.name) && node.name.text === local) found = { specifier };
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name) && element.name.text === local) found = { specifier, imported: element.propertyName?.getText(sf) ?? local };
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Graph node of a project file, of its declaration `member`, or of the module itself. */
function moduleMemberNode(builder, file, member) {
  if (!builder.hasNode(`file:${file}`)) return null;
  const nodes = builder.nodesInFile(file).filter((node) => node.name === member && node.type !== 'file');
  // A name declared in several scopes is ambiguous; a member of an object or class
  // is qualified in its id and wins only when it is the unique such declaration.
  const qualified = nodes.filter((node) => node.id !== `function:${file}:${member}`);
  if (nodes.length === 1 || (nodes.length > 1 && qualified.length === 1)) return (qualified.length === 1 ? qualified : nodes)[0].id;
  return nodes.length ? null : `file:${file}`;
}

/**
 * Where a spy or a registered dependency comes from. With the checker the
 * declaration is read from the type of the binding; otherwise the import of the
 * test file is followed. `member` selects a declaration inside that module.
 */
function replacedDeclaration(expression, member, sf, file, checker, builder, allFiles, configs) {
  let root = expression;
  while (ts.isPropertyAccessExpression(root) || ts.isParenthesizedExpression(root) ||
      (ts.isElementAccessExpression(root) && root.argumentExpression && ts.isStringLiteral(root.argumentExpression))) {
    root = root.expression;
  }
  if (!ts.isIdentifier(root)) return { reason: 'target-not-a-module' };
  let targetFile = null;
  let provenance = PROVENANCE.EXTRACTED;
  if (checker) {
    // An instance declared in the test file takes the shape of its type, so a
    // declaration in the test file itself is never the replaced one.
    const symbol = checker.getSymbolAtLocation(root);
    const resolved = symbol ? ((symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol) : null;
    const type = resolved ? checker.getTypeOfSymbolAtLocation(resolved, root) : null;
    const declaration = [type?.symbol?.valueDeclaration, resolved?.valueDeclaration, resolved?.declarations?.[0]]
      .find((decl) => decl && decl.getSourceFile().fileName !== sf.fileName) ?? null;
    const declFile = declaration ? cleanPath(path.relative(process.cwd(), declaration.getSourceFile().fileName)) : null;
    if (declFile && allFiles.has(declFile)) {
      targetFile = declFile;
      provenance = PROVENANCE.RESOLVED;
    }
  }
  if (!targetFile) {
    const binding = importedAs(sf, root.text);
    if (!binding) return { reason: checker ? 'target-not-in-project' : 'target-not-imported' };
    const resolved = resolveJsModule(file, binding.specifier, allFiles, configs);
    if (!resolved) return { reason: 'target-not-in-project', specifier: binding.specifier };
    targetFile = resolved;
    member = member ?? binding.imported;
  }
  const nodeId = moduleMemberNode(builder, targetFile, member);
  return nodeId ? { nodeId, file: targetFile, provenance } : { reason: 'declaration-not-in-project', file: targetFile };
}

/** The `obj, 'member'` pair of a `spyOn(...)` call that `node` gives a real implementation. */
function spyImplementationOf(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'mockImplementation') return null;
  let inner = node.expression.expression;
  while (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
    const parts = calleeParts(inner.expression);
    if ((parts.object === 'vi' || parts.object === 'jest') && parts.method === 'spyOn') break;
    inner = inner.expression.expression;
  }
  if (!ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression)) return null;
  const { object, method } = calleeParts(inner.expression);
  if (!((object === 'vi' || object === 'jest') && method === 'spyOn') || inner.arguments.length < 2) return null;
  const [target, member] = inner.arguments;
  if (!member || !(ts.isStringLiteral(member) || ts.isNoSubstitutionTemplateLiteral(member))) return null;
  return { target, member: member.text };
}

function detectJsFramework(sf) {
  const imports = new Set();
  let hasVi = false;
  let hasJest = false;
  let hasDescribeOrIt = false;
  let hasMochaHooks = false;

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const { object, method } = calleeParts(node.expression);
      if (object === null && method === 'require' && node.arguments.length === 1) {
        const spec = stringLiteralText(node.arguments[0]);
        if (spec) imports.add(spec);
      } else if (object === 'vi' && (method === 'mock' || method === 'fn' || method === 'spyOn' || method === 'doMock')) {
        hasVi = true;
      } else if (object === 'jest' && (method === 'mock' || method === 'fn' || method === 'spyOn' || method === 'doMock')) {
        hasJest = true;
      } else if (object === null && (method === 'describe' || method === 'it')) {
        hasDescribeOrIt = true;
      } else if (object === null && (method === 'suite' || method === 'setup' || method === 'teardown')) {
        hasMochaHooks = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (imports.has('vitest')) return 'vitest';
  if (imports.has('node:test')) return 'node:test';
  if (imports.has('@jest/globals') || imports.has('jest')) return 'jest';
  if (imports.has('mocha') || imports.has('chai')) return 'mocha';
  if (hasVi) return 'vitest';
  if (hasJest) return 'jest';
  if (hasMochaHooks) return 'mocha';
  if (hasDescribeOrIt) return 'jest';
  return null;
}

function detectPyFramework(source) {
  if (/(?:^|\n)\s*(?:import\s+pytest\b|from\s+pytest\b|@pytest\.)/.test(source)) {
    return 'pytest';
  }
  if (/(?:^|\n)\s*(?:import\s+unittest\b|from\s+unittest\b|class\s+\w+\([^)]*TestCase[^)]*\))/.test(source)) {
    return 'unittest';
  }
  return null;
}

function findInferredSourceTargets(testFile, allFiles, fileByBasename) {
  const results = [];
  const dir = path.posix.dirname(testFile);
  const base = path.posix.basename(testFile);

  if (isJsFile(testFile)) {
    const stem = base.replace(/\.(?:test|spec)\.(?:[cm]?js|jsx|tsx?)$/i, '');
    if (stem !== base) {
      const dirs = [dir];
      if (path.posix.basename(dir) === '__tests__') {
        dirs.push(path.posix.dirname(dir));
      }
      for (const candidateDir of dirs) {
        for (const ext of RESOLVE_JS_EXTS) {
          const candidate = cleanPath(path.posix.join(candidateDir, `${stem}${ext}`));
          if (candidate !== testFile && allFiles.has(candidate) && !isTestFile(candidate)) {
            results.push(candidate);
          }
        }
      }
    }
  } else if (isPyFile(testFile)) {
    let stem = null;
    if (base.startsWith('test_') && base.endsWith('.py')) {
      stem = base.slice('test_'.length, -3);
    } else if (base.endsWith('_test.py')) {
      stem = base.slice(0, -'_test.py'.length);
    }
    if (stem) {
      const targetName = `${stem}.py`;
      const sibling = cleanPath(path.posix.join(dir, targetName));
      if (sibling !== testFile && allFiles.has(sibling) && !isTestFile(sibling)) {
        results.push(sibling);
      } else {
        const matches = (fileByBasename.get(targetName) ?? []).filter((f) => f !== testFile && !isTestFile(f));
        if (matches.length === 1) {
          results.push(matches[0]);
        }
      }
    }
  }

  return [...new Set(results)];
}

function extractTitle(content, file) {
  const lines = content.split(/\r?\n/);
  const limit = Math.min(lines.length, 25);
  for (let i = 0; i < limit; i++) {
    const match = lines[i].match(/^#\s+(.+?)\s*$/);
    if (match) return { title: match[1], line: i + 1 };
  }
  return { title: path.posix.basename(file), line: 1 };
}

function isAdrDoc(file, title) {
  return ADR_PATH_RE.test(file) || ADR_TITLE_RE.test(`# ${title}`);
}

/**
 * Detect tests, mocks, fixtures, and architectural docs/ADRs.
 *
 * @param {Record<string, string>} files Map of relative file path -> source text
 * @param {object} graph Weavex graph snapshot
 * @param {import('../schema.mjs').GraphBuilder} builder Live GraphBuilder
 * @param {object} [options] Optional detector configuration
 * @returns {{ testSuites: number, testCases: number, mocks: number, fixtures: number, documents: number, adrs: number }}
 */
export function detectTesting(files, graph, builder, options = {}) {
  const counts = {
    testSuites: 0,
    testCases: 0,
    mocks: 0,
    fixtures: 0,
    documents: 0,
    adrs: 0,
    patches: 0,
    substitutes: 0,
  };

  if (!files || !builder) return counts;

  const normalizedFiles = new Map();
  const fileByBasename = new Map();
  for (const [rawPath, source] of Object.entries(files)) {
    const file = cleanPath(rawPath);
    if (!file || isEnvFile(file)) continue;
    normalizedFiles.set(file, String(source ?? ''));
    const base = path.posix.basename(file);
    let list = fileByBasename.get(base);
    if (!list) fileByBasename.set(base, list = []);
    list.push(file);
  }
  const allFiles = new Set(normalizedFiles.keys());

  const program = programFor(graph);
  const checker = program?.getTypeChecker() ?? null;
  const aliasConfigs = compilerAliasConfigs(normalizedFiles);
  const programMap = new Map();
  if (program) {
    const cwd = process.cwd();
    for (const file of allFiles) {
      if (!isJsFile(file)) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (sf) programMap.set(file, sf);
    }
  }

  // Snapshot existing import/call edges once for fast per-file lookups
  const importsByFile = new Map();
  const callsByFile = new Map();
  const fileByNodeId = new Map();
  for (const node of builder.nodes.values()) {
    if (node.file) fileByNodeId.set(node.id, node.file);
  }
  for (const edge of builder.edges.values()) {
    if (edge.label === 'imports' && edge.source.startsWith('file:')) {
      const fromFile = edge.source.slice('file:'.length);
      let list = importsByFile.get(fromFile);
      if (!list) importsByFile.set(fromFile, list = []);
      list.push(edge);
    } else if (edge.label === 'calls') {
      const fromFile = edge.source.startsWith('file:')
        ? edge.source.slice('file:'.length)
        : fileByNodeId.get(edge.source);
      if (fromFile) {
        let list = callsByFile.get(fromFile);
        if (!list) callsByFile.set(fromFile, list = []);
        list.push(edge);
      }
    }
  }

  // Substitutes: manual __mocks__/ modules & Jest/Vitest moduleNameMapper/alias configs
  for (const file of allFiles) {
    const mm = MANUAL_MOCK_RE.exec(file);
    if (mm && isJsFile(file)) {
      const mockParent = cleanPath(file.slice(0, mm.index).replace(/\/$/, ''));
      const targetRel = mm[1];
      let targetFile = null;
      let cur = mockParent;
      while (true) {
        const prefix = cur && cur !== '.' ? `${cur}/` : '';
        const stem = `${prefix}${targetRel}`.replace(/\.[^/.]+$/, '');
        const hit = [prefix + targetRel, ...RESOLVE_JS_EXTS.map((ext) => `${stem}${ext}`)].find((c) => allFiles.has(c) && c !== file && !MANUAL_MOCK_RE.test(c));
        if (hit) { targetFile = hit; break; }
        if (!cur || cur === '.') break;
        const next = path.posix.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
      if (targetFile && builder.hasNode(`file:${file}`) && builder.hasNode(`file:${targetFile}`)) {
        addEdge(builder, {
          source: `file:${file}`,
          target: `file:${targetFile}`,
          label: 'substitutes',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line: 1,
          method: 'manual_mock',
          detail: `${file} substitutes ${targetFile}`,
        });
        counts.substitutes += 1;
      }
    }
    if (/(?:^|\/)(?:jest|vitest|vite)\.config\.[cm]?[jt]s$/i.test(file)) {
      const sourceText = normalizedFiles.get(file) ?? '';
      MAPPER_FIELD_RE.lastIndex = 0;
      for (const m of sourceText.matchAll(MAPPER_FIELD_RE)) {
        const block = balancedObject(sourceText, m.index + m[0].length - 1);
        if (!block) continue;
        MAPPER_PAIR_RE.lastIndex = 0;
        for (const pair of block.matchAll(MAPPER_PAIR_RE)) {
          const fromSpec = (pair[1] ?? pair[3] ?? pair[5] ?? '').replace(/^\^|\$$/g, '');
          const toSpec = (pair[2] ?? pair[4] ?? pair[6] ?? '').replace(/^<rootDir>\//, './');
          if (!fromSpec || !toSpec || !PLAIN_MODULE_RE.test(fromSpec)) continue;
          const origFile = resolveJsModule(file, fromSpec, allFiles, aliasConfigs);
          const subFile = resolveJsModule(file, toSpec, allFiles, aliasConfigs);
          if (origFile && subFile && origFile !== subFile && builder.hasNode(`file:${origFile}`) && builder.hasNode(`file:${subFile}`)) {
            addEdge(builder, {
              source: `file:${subFile}`,
              target: `file:${origFile}`,
              label: 'substitutes',
              provenance: PROVENANCE.RESOLVED,
              file,
              line: 1,
              method: 'config_module_mapper',
              detail: `${fromSpec} -> ${subFile}`,
            });
            counts.substitutes += 1;
          }
        }
      }
    }
  }

  // A replacement that lives in a test, fixture or script never stands in for the
  // function it replaces. With every manifest and the final contexts at hand, link
  // it to the callers an entry process lets it reach.
  counts.patches = linkTestOverrides(graph, normalizedFiles, builder).patches;

  // Track fixture files under fixtures/ or __fixtures__/
  const fixtureFileIds = new Map();
  for (const file of allFiles) {
    if (!FIXTURE_FILE_RE.test(file)) continue;
    const id = `fixture:${file}`;
    builder.addNode({
      id,
      type: 'fixture',
      name: path.posix.basename(file),
      file,
      metadata: { kind: 'fixture_file' },
    });
    fixtureFileIds.set(file, id);
    counts.fixtures += 1;
    if (builder.hasNode(`file:${file}`)) {
      addEdge(builder, {
        source: `file:${file}`,
        target: id,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        file,
        line: 1,
        method: 'fixture_path',
        detail: file,
      });
    }
  }

  // First pass: collect @pytest.fixture definitions across all Python files
  // (including conftest.py) so test functions can resolve them accurately.
  const pytestFixturesByFile = new Map();
  for (const [file, source] of normalizedFiles) {
    if (!isPyFile(file)) continue;
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const decMatch = lines[i].match(/^\s*@pytest\.fixture(?:\s*\(([^)]*)\))?/);
      if (!decMatch) continue;
      const scopeMatch = decMatch[1]?.match(/scope\s*=\s*['"]([^'"]+)['"]/);
      // Look ahead past optional decorators / blank lines / comments for `def`
      let defLineIdx = -1;
      let fixtureName = null;
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const t = lines[j].trim();
        if (!t || t.startsWith('#') || t.startsWith('@')) continue;
        const fnMatch = t.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
        if (fnMatch) {
          defLineIdx = j;
          fixtureName = fnMatch[1];
        }
        break;
      }
      if (!fixtureName) continue;
      const line = defLineIdx + 1;
      const id = `fixture:${file}:${fixtureName}`;
      builder.addNode({
        id,
        type: 'fixture',
        name: fixtureName,
        file,
        line,
        metadata: {
          kind: 'pytest_fixture',
          ...(scopeMatch ? { scope: scopeMatch[1] } : {}),
        },
      });
      counts.fixtures += 1;
      if (builder.hasNode(`file:${file}`)) {
        addEdge(builder, {
          source: `file:${file}`,
          target: id,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line,
          method: 'pytest_fixture',
          detail: `@pytest.fixture ${fixtureName}`,
        });
      }
      let byName = pytestFixturesByFile.get(file);
      if (!byName) pytestFixturesByFile.set(file, byName = new Map());
      byName.set(fixtureName, { id, file });
    }
  }

  // Helper to resolve a pytest fixture name visible to `testFile`
  function resolvePytestFixture(testFile, paramName) {
    const local = pytestFixturesByFile.get(testFile)?.get(paramName);
    if (local) return { ...local, provenance: PROVENANCE.RESOLVED };
    // Walk up directories looking for conftest.py
    let dir = path.posix.dirname(testFile);
    while (true) {
      const conftest = cleanPath(dir === '.' ? 'conftest.py' : path.posix.join(dir, 'conftest.py'));
      const found = pytestFixturesByFile.get(conftest)?.get(paramName);
      if (found) return { ...found, provenance: PROVENANCE.INFERRED };
      if (dir === '.' || dir === '/') break;
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }

  // Second pass: test files (JS/TS and Python)
  for (const [file, source] of normalizedFiles) {
    if (!isTestFile(file)) continue;

    const suiteId = `test_suite:${file}`;
    let framework = null;
    let testCount = 0;

    if (isJsTestFile(file)) {
      const sf = getJsSourceFile(file, source, programMap);
      framework = detectJsFramework(sf);

      builder.addNode({
        id: suiteId,
        type: 'test_suite',
        name: path.posix.basename(file),
        file,
        metadata: {
          language: 'js',
          ...(framework ? { framework } : {}),
        },
      });
      counts.testSuites += 1;

      if (builder.hasNode(`file:${file}`)) {
        addEdge(builder, {
          source: `file:${file}`,
          target: suiteId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line: 1,
          method: 'test_file',
          detail: framework ? `${framework} suite` : 'test suite',
        });
      }

      const describeStack = [];
      const seenMocks = new Set();

      const visit = (node) => {
        if (ts.isCallExpression(node)) {
          const { object, method } = calleeParts(node.expression);
          const isDescribe = (object === null && (method === 'describe' || method === 'suite')) ||
            ((object === 'describe' || object === 'suite') && (method === 'only' || method === 'skip' || method === 'concurrent'));
          const isTestCall = (object === null && (method === 'it' || method === 'test')) ||
            ((object === 'it' || object === 'test') && (method === 'only' || method === 'skip' || method === 'todo' || method === 'concurrent'));
          const isMockCall = (object === 'jest' && (method === 'mock' || method === 'doMock')) ||
            (object === 'vi' && (method === 'mock' || method === 'doMock')) ||
            (object === 'mock' && method === 'module');

          if (isDescribe) {
            const suiteName = stringLiteralText(node.arguments[0]);
            if (suiteName) {
              describeStack.push(suiteName);
              ts.forEachChild(node, visit);
              describeStack.pop();
              return;
            }
          } else if (isTestCall && testCount < MAX_TESTS_PER_FILE) {
            const name = stringLiteralText(node.arguments[0]);
            if (name) {
              const line = getLine(sf, node);
              const testId = `test:${file}:${line}:${name}`;
              builder.addNode({
                id: testId,
                type: 'test_case',
                name,
                file,
                line,
                metadata: {
                  ...(framework ? { framework } : {}),
                  ...(describeStack.length ? { suite: describeStack.join(' > ') } : {}),
                },
              });
              addEdge(builder, {
                source: suiteId,
                target: testId,
                label: 'contains',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `${object ? `${object}.${method}` : method}`,
                detail: name,
              });
              testCount += 1;
              counts.testCases += 1;
            }
          } else if (isMockCall) {
            const spec = stringLiteralText(node.arguments[0]);
            if (spec && !seenMocks.has(spec)) {
              seenMocks.add(spec);
              const line = getLine(sf, node);
              const mockId = `mock:${file}:${spec}`;
              builder.addNode({
                id: mockId,
                type: 'mock',
                name: spec,
                file,
                line,
                metadata: {
                  target: spec,
                  kind: `${object}.${method}`,
                },
              });
              counts.mocks += 1;
              addEdge(builder, {
                source: suiteId,
                target: mockId,
                label: 'contains',
                provenance: PROVENANCE.EXTRACTED,
                file,
                line,
                method: `${object}.${method}`,
                detail: spec,
              });
              const resolvedFile = resolveJsModule(file, spec, allFiles, aliasConfigs);
              if (resolvedFile && builder.hasNode(`file:${resolvedFile}`)) {
                addEdge(builder, {
                  source: mockId,
                  target: `file:${resolvedFile}`,
                  label: 'mocks',
                  provenance: PROVENANCE.RESOLVED,
                  file,
                  line,
                  method: `${object}.${method}`,
                  detail: `${spec} -> ${resolvedFile}`,
                });
                if (node.arguments.length >= 2) {
                  addEdge(builder, {
                    source: mockId,
                    target: `file:${resolvedFile}`,
                    label: 'substitutes',
                    provenance: PROVENANCE.RESOLVED,
                    file,
                    line,
                    method: `${object}.${method}_factory`,
                    detail: `${spec} factory -> ${resolvedFile}`,
                  });
                  counts.substitutes += 1;
                }
              }
            }
          } else {
            const spy = spyImplementationOf(node);
            if (spy) {
              const rep = replacedDeclaration(spy.target, spy.member, sf, file, checker, builder, allFiles, aliasConfigs);
              if (rep?.nodeId) {
                addEdge(builder, {
                  source: suiteId,
                  target: rep.nodeId,
                  label: 'substitutes',
                  provenance: rep.provenance ?? PROVENANCE.RESOLVED,
                  file,
                  line: getLine(sf, node),
                  method: 'spyOn_mockImplementation',
                  detail: `spyOn(${spy.member}).mockImplementation`,
                });
                counts.substitutes += 1;
              }
            } else if (method && REGISTER_METHODS.has(method) && node.arguments.length >= 2 && !isProductionFile(graph, file)) {
              const tokenMember = ts.isIdentifier(node.arguments[0]) ? node.arguments[0].text : null;
              const targetRep = replacedDeclaration(node.arguments[0], tokenMember, sf, file, checker, builder, allFiles, aliasConfigs);
              const subExpr = node.arguments[1];
              let subNodeId = null;
              if (ts.isIdentifier(subExpr) && builder.nodesInFile(file).some((n) => n.name === subExpr.text)) {
                subNodeId = builder.nodesInFile(file).find((n) => n.name === subExpr.text)?.id ?? null;
              }
              if (targetRep?.nodeId && (subNodeId || builder.hasNode(`file:${file}`))) {
                addEdge(builder, {
                  source: subNodeId ?? `file:${file}`,
                  target: targetRep.nodeId,
                  label: 'substitutes',
                  provenance: PROVENANCE.RESOLVED,
                  file,
                  line: getLine(sf, node),
                  method: `di_${method}`,
                  detail: `${method} replacement`,
                });
                counts.substitutes += 1;
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    } else if (isPyTestFile(file)) {
      framework = detectPyFramework(source);

      builder.addNode({
        id: suiteId,
        type: 'test_suite',
        name: path.posix.basename(file),
        file,
        metadata: {
          language: 'python',
          ...(framework ? { framework } : {}),
        },
      });
      counts.testSuites += 1;

      if (builder.hasNode(`file:${file}`)) {
        addEdge(builder, {
          source: `file:${file}`,
          target: suiteId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line: 1,
          method: 'test_file',
          detail: framework ? `${framework} suite` : 'test suite',
        });
      }

      const hasMockImport = /(?:^|\n)\s*(?:from\s+unittest(?:\.mock)?\s+import\b.*\bpatch\b|import\s+unittest\.mock\b|from\s+unittest\s+import\s+mock\b|import\s+mock\b)/.test(source);
      const seenMocks = new Set();
      const lines = source.split(/\r?\n/);
      let currentClass = null;

      for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const lineNum = i + 1;

        const clsMatch = rawLine.match(/^class\s+(Test[A-Za-z0-9_]*)\b/);
        if (clsMatch) {
          currentClass = clsMatch[1];
        } else if (/^\S/.test(rawLine) && !rawLine.startsWith('#') && !rawLine.startsWith('@')) {
          currentClass = null;
        }

        // Test function detection
        const fnMatch = rawLine.match(/^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(([^)]*)\)/);
        if (fnMatch) {
          const testName = fnMatch[1];
          const rawParams = fnMatch[2];
          let sourceForFixture = suiteId;
          if (testCount < MAX_TESTS_PER_FILE) {
            const testId = `test:${file}:${lineNum}:${testName}`;
            builder.addNode({
              id: testId,
              type: 'test_case',
              name: testName,
              file,
              line: lineNum,
              metadata: {
                ...(framework ? { framework } : {}),
                ...(currentClass ? { suite: currentClass } : {}),
              },
            });
            addEdge(builder, {
              source: suiteId,
              target: testId,
              label: 'contains',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: 'def_test',
              detail: testName,
            });
            sourceForFixture = testId;
            testCount += 1;
            counts.testCases += 1;
          }

          // Match test function parameters against known pytest fixtures
          for (const part of rawParams.split(',')) {
            const param = part.split(':')[0].split('=')[0].trim();
            if (!param || param === 'self' || param === 'cls' || param.startsWith('*')) continue;
            const resolved = resolvePytestFixture(file, param);
            if (resolved) {
              addEdge(builder, {
                source: sourceForFixture,
                target: resolved.id,
                label: 'uses_fixture',
                provenance: resolved.provenance,
                file,
                line: lineNum,
                method: 'pytest_fixture_param',
                detail: param,
              });
            }
          }
        }

        // Python mock.patch / @patch detection
        const explicitPatch = rawLine.match(/\b(?:unittest\.mock|mock)\.patch(?:\.object)?\s*\(\s*['"]([^'"]+)['"]/);
        const barePatch = !explicitPatch && hasMockImport
          ? rawLine.match(/(?:^|[\s@])patch(?:\.object)?\s*\(\s*['"]([^'"]+)['"]/)
          : null;
        const patchMatch = explicitPatch ?? barePatch;
        if (patchMatch) {
          const target = patchMatch[1];
          if (target && !seenMocks.has(target)) {
            seenMocks.add(target);
            const mockId = `mock:${file}:${target}`;
            builder.addNode({
              id: mockId,
              type: 'mock',
              name: target,
              file,
              line: lineNum,
              metadata: {
                target,
                kind: explicitPatch ? 'unittest.mock.patch' : 'patch',
              },
            });
            counts.mocks += 1;
            addEdge(builder, {
              source: suiteId,
              target: mockId,
              label: 'contains',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line: lineNum,
              method: explicitPatch ? 'unittest.mock.patch' : 'patch',
              detail: target,
            });
            const resolvedTarget = resolvePyModuleTarget(target, allFiles, builder);
            if (resolvedTarget) {
              addEdge(builder, {
                source: mockId,
                target: resolvedTarget.nodeId,
                label: 'mocks',
                provenance: PROVENANCE.RESOLVED,
                file,
                line: lineNum,
                method: 'patch',
                detail: `${target} -> ${resolvedTarget.file}`,
              });
            }
          }
        }
      }
    }

    // Link test_suite -> imported/called project source files and symbols
    const linkedTargets = new Set();
    const linkedFiles = new Set();

    for (const imp of importsByFile.get(file) ?? []) {
      const targetId = imp.target;
      const targetFile = targetId.startsWith('file:') ? targetId.slice('file:'.length) : fileByNodeId.get(targetId);
      if (!targetFile || targetFile === file || isTestFile(targetFile)) continue;
      if (fixtureFileIds.has(targetFile)) {
        addEdge(builder, {
          source: suiteId,
          target: fixtureFileIds.get(targetFile),
          label: 'uses_fixture',
          provenance: PROVENANCE.RESOLVED,
          file,
          line: imp.line ?? 1,
          method: 'fixture_import',
          detail: targetFile,
        });
        continue;
      }
      if (!builder.hasNode(targetId) || linkedTargets.has(targetId)) continue;
      linkedTargets.add(targetId);
      linkedFiles.add(targetFile);
      addEdge(builder, {
        source: suiteId,
        target: targetId,
        label: 'tests',
        provenance: PROVENANCE.RESOLVED,
        file,
        line: imp.line ?? 1,
        method: 'import',
        detail: targetFile,
      });
    }

    for (const call of callsByFile.get(file) ?? []) {
      const targetId = call.target;
      const targetFile = targetId.startsWith('file:') ? targetId.slice('file:'.length) : fileByNodeId.get(targetId);
      if (!targetFile || targetFile === file || isTestFile(targetFile)) continue;
      if (!builder.hasNode(targetId) || linkedTargets.has(targetId)) continue;
      linkedTargets.add(targetId);
      linkedFiles.add(targetFile);
      addEdge(builder, {
        source: suiteId,
        target: targetId,
        label: 'tests',
        provenance: PROVENANCE.RESOLVED,
        file,
        line: call.line ?? 1,
        method: 'call',
        detail: targetFile,
      });
    }

    // Naming-convention fallback when not already linked via import/call
    for (const candidate of findInferredSourceTargets(file, allFiles, fileByBasename)) {
      const targetId = `file:${candidate}`;
      if (linkedFiles.has(candidate) || linkedTargets.has(targetId)) continue;
      if (!builder.hasNode(targetId)) continue;
      linkedTargets.add(targetId);
      linkedFiles.add(candidate);
      addEdge(builder, {
        source: suiteId,
        target: targetId,
        label: 'tests',
        provenance: PROVENANCE.INFERRED,
        file,
        line: 1,
        method: 'naming_convention',
        detail: `${file} -> ${candidate}`,
      });
    }

    // Detect literal fixture file references inside test source
    for (const [fixtureFile, fixtureId] of fixtureFileIds) {
      if (source.includes(fixtureFile) || (
        path.posix.basename(fixtureFile).length >= 5 &&
        source.includes(`fixtures/${path.posix.basename(fixtureFile)}`)
      )) {
        addEdge(builder, {
          source: suiteId,
          target: fixtureId,
          label: 'uses_fixture',
          provenance: PROVENANCE.INFERRED,
          file,
          line: 1,
          method: 'fixture_reference',
          detail: fixtureFile,
        });
      }
    }
  }

  // Third pass: documentation and ADRs
  for (const [file, content] of normalizedFiles) {
    if (!DOC_FILE_RE.test(file)) continue;
    const { title, line: titleLine } = extractTitle(content, file);
    const isAdr = isAdrDoc(file, title);
    const docId = isAdr ? `adr:${file}` : `doc:${file}`;

    builder.addNode({
      id: docId,
      type: isAdr ? 'architectural_decision' : 'document',
      name: title,
      file,
      line: titleLine,
      metadata: {
        kind: isAdr ? 'adr' : 'document',
      },
    });
    if (isAdr) counts.adrs += 1;
    else counts.documents += 1;

    const docDir = path.posix.dirname(file);
    const lines = content.split(/\r?\n/);
    const seenTargets = new Set();
    let edgeCount = 0;

    const tryLink = (rawRef, lineNum, method) => {
      if (edgeCount >= MAX_DOC_EDGES_PER_FILE) return;
      let ref = String(rawRef ?? '').trim();
      if (!ref || ref.startsWith('http://') || ref.startsWith('https://') || ref.startsWith('mailto:') || ref.startsWith('#')) {
        return;
      }
      ref = ref.split('#')[0].replace(/:\d+(?::\d+)?$/, '');
      ref = cleanPath(ref);
      if (!ref || ref.length < 3) return;

      let resolved = null;
      let provenance = PROVENANCE.EXTRACTED;

      if (allFiles.has(ref)) {
        resolved = ref;
      } else {
        const relative = cleanPath(path.posix.normalize(path.posix.join(docDir, ref)));
        if (allFiles.has(relative)) {
          resolved = relative;
        }
      }

      if (!resolved || resolved === file || seenTargets.has(resolved)) return;
      const targetId = `file:${resolved}`;
      if (!builder.hasNode(targetId)) return;

      seenTargets.add(resolved);
      edgeCount += 1;
      addEdge(builder, {
        source: docId,
        target: targetId,
        label: 'documents',
        provenance,
        file,
        line: lineNum,
        method,
        detail: ref,
      });
    };

    for (let i = 0; i < lines.length && edgeCount < MAX_DOC_EDGES_PER_FILE; i++) {
      const line = lines[i];
      const lineNum = i + 1;
      for (const match of line.matchAll(/`([^`\n]+)`/g)) {
        tryLink(match[1], lineNum, 'backtick_ref');
      }
      for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        tryLink(match[1], lineNum, 'markdown_link');
      }
    }
  }

  return counts;
}
