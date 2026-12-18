import path from 'node:path';
import ts from 'typescript';
import { makeEvidence, mergeEdge } from './schema.mjs';
import { computeContexts, contextsOf, entryReach, runtimeCompatible } from './contexts.mjs';
import { applicationModel } from './applications.mjs';

// Keep compiler objects out of serialized graph snapshots.
const programs = new WeakMap();
const syntaxPrograms = new WeakMap();
const AST_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const scriptKindFor = (file) => {
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
};

export function programFor(graph) {
  return programs.get(graph);
}
export function attachProgram(graph, program) {
  if (graph && program) programs.set(graph, program);
}

/**
 * Return the full TypeScript Program if semantic analysis attached one, or
 * lazily build a lightweight syntax-only SourceFile facade (`ts.createSourceFile`,
 * NO `ts.createProgram`, NO `TypeChecker`) so structural detectors operate
 * cleanly without requiring semantic compilation.
 */
export function syntaxProgramFor(files, graph) {
  const full = programFor(graph);
  if (full) return full;
  if (!graph || !files) return null;
  let cached = syntaxPrograms.get(graph);
  if (cached) return cached;
  const cwd = process.cwd();
  const byAbsPath = new Map();
  for (const [rawPath, source] of Object.entries(files)) {
    const rel = clean(rawPath);
    const ext = path.posix.extname(rel).toLowerCase();
    if (!AST_EXTS.has(ext) || rel.toLowerCase().endsWith('.d.ts')) continue;
    const abs = path.resolve(cwd, rel);
    const sf = ts.createSourceFile(abs, String(source ?? ''), ts.ScriptTarget.Latest, true, scriptKindFor(rel));
    byAbsPath.set(abs, sf);
  }
  if (!byAbsPath.size) return null;
  cached = {
    isSyntaxOnly: true,
    getSourceFile: (fileName) => byAbsPath.get(path.resolve(cwd, fileName)) ?? null,
    getSourceFiles: () => [...byAbsPath.values()],
    getTypeChecker: () => null,
    getCompilerOptions: () => ({}),
  };
  syntaxPrograms.set(graph, cached);
  return cached;
}

const OVERRIDE_DETECTOR = 'typescript';
const OVERRIDE_KIND = 'test-override';
const MAX_OVERRIDE_CANDIDATES = 50;
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'global', 'self', 'top', 'frames', 'parent']);
const MODULE_OBJECTS = new Set(['module', 'exports']);
const GLOBAL_CALLEE_RE = /^(?:globalThis|window|global|self)[.](\w+)$/;

// Names the runtime provides itself: a call rooted at one of these is a builtin,
// not an actionable project-internal miss. Kept lexical so classification is
// deterministic and does not depend on lib.d.ts being served.
const BUILTIN_GLOBALS = new Set(('console JSON Object Array Math Promise Number String Boolean Symbol Reflect Proxy Date RegExp Map Set WeakMap WeakSet ' +
  'Error TypeError RangeError SyntaxError EvalError ReferenceError URIError AggregateError Intl URL URLSearchParams TextEncoder TextDecoder Buffer process ' +
  'globalThis window document navigator location history localStorage sessionStorage fetch setTimeout setInterval clearTimeout clearInterval setImmediate ' +
  'queueMicrotask structuredClone parseInt parseFloat isNaN isFinite encodeURI encodeURIComponent decodeURI decodeURIComponent escape unescape atob btoa ' +
  'requestAnimationFrame cancelAnimationFrame performance crypto alert confirm prompt Function ArrayBuffer SharedArrayBuffer DataView BigInt WeakRef ' +
  'FinalizationRegistry Atomics WebAssembly Event CustomEvent EventTarget AbortController AbortSignal Headers Request Response FormData Blob File FileReader ' +
  'WebSocket MutationObserver IntersectionObserver ResizeObserver DOMParser XMLSerializer Node Element HTMLElement getComputedStyle matchMedia ' +
  'module exports require __dirname __filename global self top frames parent ' +
  'Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array BigUint64Array').split(/\s+/));
// Test-runner globals (vitest/jest/mocha globals mode). They are external test
// framework surface, not actionable project work, even when not imported.
const TEST_GLOBALS = new Set(('it describe test expect beforeEach afterEach beforeAll afterAll before after vi jest chai sinon spy stub mock fn ' +
  'suite setup teardown bench xit xdescribe fit fdescribe context specify rerender screen fireEvent waitFor act cleanup ' +
  'assert should request supertest agent').split(/\s+/));
const NODE_BUILTINS = new Set(('fs path os crypto http https http2 url util child_process events stream buffer assert zlib net tls dns dgram querystring ' +
  'readline repl worker_threads perf_hooks async_hooks v8 vm module process string_decoder timers tty cluster domain punycode constants trace_hooks ' +
  'inspector wasi diagnostics_channel sea sqlite test mock').split(/\s+/));
const packageNameOf = (specifier) => {
  const parts = String(specifier).split('/');
  return specifier.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
};

// A clean, single-line identifier/member name for a callee expression. Raw
// `getText` leaks multi-line function bodies (`users.map(function(user){\n…}).join`);
// this collapses sub-expressions to compact tokens so the unresolved list stays a
// usable diagnostic. Never returns raw multi-line source.
const calleeText = (expr) => {
  const name = (n) => {
    if (!n) return '?';
    if (ts.isIdentifier(n)) return n.text;
    if (ts.isPropertyAccessExpression(n)) return `${name(n.expression)}.${n.name.text}`;
    if (ts.isElementAccessExpression(n)) {
      const key = n.argumentExpression;
      const literal = key && (ts.isStringLiteral(key) || ts.isNumericLiteral(key)) ? key.text : '?';
      return `${name(n.expression)}[${literal}]`;
    }
    if (ts.isCallExpression(n)) return `${name(n.expression)}(...)`;
    if (ts.isNewExpression(n)) return `new ${name(n.expression)}(...)`;
    if (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n) || ts.isAwaitExpression(n)) return name(n.expression);
    if (n.kind === ts.SyntaxKind.TypeAssertionExpression) return name(n.expression);
    if (ts.isTaggedTemplateExpression(n)) return name(n.tag);
    if (n.kind === ts.SyntaxKind.ThisKeyword) return 'this';
    if (n.kind === ts.SyntaxKind.SuperKeyword) return 'super';
    if (ts.isFunctionExpression(n) || ts.isArrowFunction(n)) return '(fn)';
    if (ts.isClassExpression(n)) return '(class)';
    if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) return '(template)';
    return '(expr)';
  };
  const out = name(expr).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return out.length > 200 ? `${out.slice(0, 200)}…` : out;
};

// True when a call is an inner link of a member/call chain (`a.b().c()`): its
// value feeds the callee of an enclosing call. Only the outermost call of a chain
// is listed as unresolved so member-chain inflation (1.29×/1.35×) collapses.
// Argument calls (`foo(bar())`) are independent sites and are kept.
const isInnerCall = (node) => {
  let child = node;
  let parent = node.parent;
  while (parent) {
    if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ||
        ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)) {
      child = parent;
      parent = parent.parent;
      continue;
    }
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.expression === child;
    return false;
  }
  return false;
};

const clean = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
const isFunctionLike = (node) => ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);

/**
 * Resolve calls in an analyze() graph with TypeScript's project-wide checker.
 * All project source is served from `files`; the compiler never reads project
 * source from disk. The supplied graph is updated in place and returned.
 */
export function resolveTypeScript(files, graph, previous, configs = {}) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return graph;
  const input = Object.fromEntries(Object.entries(files ?? {}).map(([file, source]) => [clean(file), String(source)]));
  const cwd = process.cwd();
  const absolute = (file) => path.resolve(cwd, file);
  const virtualFiles = new Map(Object.entries(input).map(([file, text]) => [absolute(file), text]));
  const normalize = (file) => path.resolve(file);
  const options = {
    allowJs: true, checkJs: false, jsx: ts.JsxEmit.Preserve, noEmit: true,
    skipLibCheck: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, allowImportingTsExtensions: true,
  };
  let prior = previous && programs.get(previous);
  const samePaths = prior && prior.getRootFileNames().length === virtualFiles.size &&
    prior.getRootFileNames().every(file => virtualFiles.has(file));
  const host = ts.createCompilerHost(options, true);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const libDir = path.dirname(ts.getDefaultLibFilePath(options));
  const isCompilerLib = (file) => {
    const relative = path.relative(libDir, normalize(file));
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  const virtualDirs = new Set();
  for (const file of virtualFiles.keys()) {
    let dir = path.dirname(file);
    while (dir !== path.dirname(dir)) { virtualDirs.add(dir); dir = path.dirname(dir); }
  }
  host.getCurrentDirectory = () => cwd;
  host.getCanonicalFileName = (file) => normalize(file);
  host.useCaseSensitiveFileNames = () => true;
  host.directoryExists = (dir) => virtualDirs.has(normalize(dir)) || isCompilerLib(dir);
  host.fileExists = (file) => virtualFiles.has(normalize(file)) || (isCompilerLib(file) && originalFileExists(file));
  host.readFile = (file) => virtualFiles.get(normalize(file)) ?? (isCompilerLib(file) ? originalReadFile(file) : undefined);
  host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) => {
    const text = virtualFiles.get(normalize(file));
    const old = prior?.getSourceFile(file);
    if (old && !shouldCreateNewSourceFile && (old.text === text || isCompilerLib(file))) return old;
    if (text !== undefined) {
      const ext = path.extname(file).toLowerCase();
      const kind = ext === '.tsx' || ext === '.jsx' ? ts.ScriptKind.TSX :
        ['.js', '.jsx', '.mjs', '.cjs'].includes(ext) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      return ts.createSourceFile(file, text, languageVersion, true, kind);
    }
    return isCompilerLib(file) ? originalGetSourceFile(file, languageVersion, onError, shouldCreateNewSourceFile) : undefined;
  };
  // Read only path options from snapshot JSONC. Never load plugins or disk configs.
  const byDirectory = new Map();
  for (const file of Object.keys(configs).sort()) {
    const dir = path.dirname(absolute(file));
    const { config, error } = ts.parseConfigFileTextToJson(file, configs[file]);
    if (error) graph.diagnostics.push({ file, message: 'Invalid compiler configuration' });
    const { paths, baseUrl } = config?.compilerOptions ?? {};
    const validPaths = paths && typeof paths === 'object' && !Array.isArray(paths) &&
      Object.values(paths).every(list => Array.isArray(list) && list.every(v => typeof v === 'string'));
    byDirectory.set(dir, { ...options, paths: validPaths ? paths : undefined, pathsBasePath: dir,
      baseUrl: typeof baseUrl === 'string' ? path.resolve(dir, baseUrl) : undefined });
  }
  if (byDirectory.size) {
    const resolve = (name, from) => {
      let dir = path.dirname(from);
      while (!byDirectory.has(dir) && dir !== cwd && dir !== path.dirname(dir)) dir = path.dirname(dir);
      return ts.resolveModuleName(name, from, byDirectory.get(dir) ?? options, host);
    };
    host.resolveModuleNameLiterals = (names, from) => names.map(n => resolve(n.text, from));
    for (const [file, facts] of Object.entries(graph._fileFacts ?? {})) {
      if (!Object.hasOwn(input, file)) continue;
      for (const { specifier } of facts.imports) {
        if (specifier.startsWith('.')) continue;
        const target = resolve(specifier, absolute(file)).resolvedModule?.resolvedFileName;
        if (virtualFiles.has(target)) graph.edges.push({ source: 'file:' + file,
          target: 'file:' + clean(path.relative(cwd, target)), label: 'imports', provenance: 'RESOLVED' });
      }
    }
    // A config-only edit can invalidate every cached compiler resolution.
    const key = JSON.stringify(configs);
    Object.defineProperty(graph, '_configKey', { value: key });
    if (previous?._configKey !== key) prior = undefined;
  } else if (previous?._configKey) prior = undefined;
  const program = ts.createProgram([...virtualFiles.keys()], options, host, samePaths ? prior : undefined);
  prior = undefined; // Release the previous compiler host after rebuilding.
  programs.set(graph, program);
  const checker = program.getTypeChecker();

  const graphDecls = new Map();
  for (const node of graph.nodes) {
    if (node.file && node.type !== 'file' && node.line != null) {
      const key = `${clean(node.file)}\0${node.line}\0${node.name}`;
      const list = graphDecls.get(key) ?? [];
      list.push(node);
      graphDecls.set(key, list);
    }
  }
  const nodeForDeclaration = (decl, file) => {
    if (!decl || !decl.getSourceFile) return null;
    const sf = decl.getSourceFile();
    const fileName = clean(path.relative(cwd, sf.fileName));
    if (!input[fileName]) return null;
    const assignedName = () => {
      const parent = decl.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
      if (ts.isPropertyDeclaration(parent) && parent.initializer === decl && ts.isIdentifier(parent.name)) return parent.name.text;
      if (ts.isPropertyAssignment(parent) && parent.initializer === decl &&
        (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))) return parent.name.text;
      if (ts.isBinaryExpression(parent) && parent.right === decl && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = parent.left;
        if (ts.isPropertyAccessExpression(left)) return left.name.text;
        if (ts.isIdentifier(left)) return left.text;
        if (ts.isElementAccessExpression(left) && left.argumentExpression &&
          (ts.isStringLiteral(left.argumentExpression) || ts.isNumericLiteral(left.argumentExpression))) {
          return left.argumentExpression.text;
        }
      }
      return null;
    };
    let name = decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name) ? decl.name.text : null);
    if (ts.isConstructorDeclaration(decl)) name = 'constructor';
    if (!name && ts.isClassLike(decl)) name = 'default';
    if (!name && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) name = decl.name.text;
    if (!name && (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
      name = assignedName();
    }
    if (!name) return null;
    const mappedDecl = (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) &&
      (ts.isVariableDeclaration(decl.parent) || ts.isPropertyDeclaration(decl.parent) ||
        (ts.isPropertyAssignment(decl.parent) && decl.parent.initializer === decl) ||
        (ts.isBinaryExpression(decl.parent) && decl.parent.right === decl))
      ? decl.parent : decl;
    const line = sf.getLineAndCharacterOfPosition(mappedDecl.getStart(sf)).line + 1;
    let candidates = graphDecls.get(`${fileName}\0${line}\0${name}`) ?? [];
    if (!candidates.length && ts.isFunctionExpression(decl)) {
      const lhsName = assignedName();
      if (lhsName && lhsName !== name) candidates = graphDecls.get(`${fileName}\0${line}\0${lhsName}`) ?? [];
    }
    if (!candidates.length) return null;
    if (ts.isClassLike(decl)) return candidates.find((n) => n.type === 'class') ?? candidates[0];
    const classParent = decl.parent && ts.isPropertyDeclaration(decl.parent) ? decl.parent.parent : decl.parent;
    if (classParent && ts.isClassLike(classParent) && classParent.name) {
      const method = candidates.find((n) => n.className === classParent.name.text);
      if (method) return method;
    }
    return candidates.find((n) => n.type === 'function') ?? candidates[0];
  };
  // A typed property call can resolve to its interface/property signature
  // instead of the function assigned to it. Keep a source-symbol index for
  // uniquely assigned project functions so those calls still reach the body.
  const assignedFunctionTargets = new Map();
  const commonJsModuleByBinding = new Map();
  const commonJsExportByBinding = new Map();
  const exportedFunctionsByFile = new Map();
  const exportAliasesByFile = new Map();
  const moduleExportsExpression = (node) => ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) && node.expression.text === 'module' && node.name.text === 'exports';
  const lineOf = (node, sf) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const fileOf = (sf) => clean(path.relative(cwd, sf.fileName));
  // A local binding initialised from another module (`const mod = require('./x')`,
  // `import('./x')`) exposes that module's surface.
  const requiresModule = (decl) => {
    for (let node = decl; node && !ts.isSourceFile(node); node = node.parent) {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
        const callee = node.initializer.expression;
        return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require');
      }
      if (!ts.isBindingElement(node) && !ts.isObjectBindingPattern(node)) break;
    }
    return false;
  };
  // Where the root object of a replaced member comes from: 'global' for an ambient
  // or undeclared name, 'imported' for another module's export, null for an object
  // the file declares itself (`exports` included). Only binding declarations count:
  // in JavaScript files the checker also records the assignment itself as one.
  const BINDING_KINDS = new Set([
    ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.Parameter, ts.SyntaxKind.BindingElement, ts.SyntaxKind.FunctionDeclaration,
    ts.SyntaxKind.ClassDeclaration, ts.SyntaxKind.ImportClause, ts.SyntaxKind.ImportSpecifier, ts.SyntaxKind.NamespaceImport,
    ts.SyntaxKind.ImportEqualsDeclaration, ts.SyntaxKind.ModuleDeclaration, ts.SyntaxKind.EnumDeclaration,
  ]);
  const originOf = (identifier, expr, sf, aliases) => {
    const symbol = identifier ? checker.getSymbolAtLocation(identifier) : checker.getSymbolAtLocation(expr);
    const bindings = (symbol?.getDeclarations() ?? []).filter((decl) => BINDING_KINDS.has(decl.kind));
    if (identifier && MODULE_OBJECTS.has(identifier.text) && !bindings.some((decl) => decl.getSourceFile() === sf)) return null;
    if (symbol && aliases.has(symbol)) return null;
    if (!symbol) return 'global';
    if (symbol.flags & ts.SymbolFlags.Alias) return 'imported';
    const local = bindings.filter((decl) => decl.getSourceFile() === sf);
    if (!local.length) return bindings.some((decl) => virtualFiles.has(normalize(decl.getSourceFile().fileName))) ? 'imported' : 'global';
    return local.some(requiresModule) ? 'imported' : null;
  };
  // Describes a replacement of a function the assigning file does not own: an
  // ambient or global function, a member of an imported object, or a method reached
  // through a prototype. `member` is given for Object.defineProperty-style forms.
  const replacedSurface = (expr, sf, aliases, member = null) => {
    let object = expr;
    let name = member;
    if (!name) {
      if (ts.isPropertyAccessExpression(expr)) { name = expr.name.text; object = expr.expression; }
      else if (ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression)) { name = expr.argumentExpression.text; object = expr.expression; }
      else if (ts.isIdentifier(expr)) { name = expr.text; object = null; }
      else return null;
    }
    const chain = [];
    while (object && !ts.isIdentifier(object)) {
      if (ts.isPropertyAccessExpression(object)) { chain.push(object.name.text); object = object.expression; }
      else if (ts.isElementAccessExpression(object) || ts.isParenthesizedExpression(object)) object = object.expression;
      else return null;
    }
    if (object && !ts.isIdentifier(object)) return null;
    const origin = originOf(object, expr, sf, aliases);
    if (!origin) return null;
    return { name, form: chain.includes('prototype') ? 'prototype' : origin, symbol: member ? null : checker.getSymbolAtLocation(expr) };
  };
  const localFileForSpecifier = (fromFile, specifier) => {
    if (!specifier.startsWith('.')) return null;
    const resolved = ts.resolveModuleName(specifier, fromFile, options, host).resolvedModule?.resolvedFileName;
    if (resolved && virtualFiles.has(normalize(resolved))) return clean(path.relative(cwd, resolved));
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [base];
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) candidates.push(`${base}${ext}`);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) candidates.push(path.join(base, `index${ext}`));
    // NodeNext JavaScript sources commonly import the emitted .js path while
    // the in-memory project contains its TypeScript source counterpart.
    if (/\.js$/.test(base)) {
      const stem = base.slice(0, -3);
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) candidates.unshift(`${stem}${ext}`);
    }
    return candidates.map((candidate) => clean(path.relative(cwd, candidate))).find((candidate) => Object.hasOwn(input, candidate)) ?? null;
  };
  const moduleFiles = [...program.getSourceFiles()].filter((sf) => Object.hasOwn(input, clean(path.relative(cwd, sf.fileName))));
  const aliasContains = (node, aliases) => {
    if (moduleExportsExpression(node)) return true;
    if (ts.isIdentifier(node)) return node.text === 'exports' || aliases.has(checker.getSymbolAtLocation(node));
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return aliasContains(node.left, aliases) || aliasContains(node.right, aliases);
    }
    if (ts.isParenthesizedExpression(node)) return aliasContains(node.expression, aliases);
    return false;
  };
  for (const sf of moduleFiles) {
    const aliases = new Set();
    const declarations = [];
    const collect = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.push(node);
      ts.forEachChild(node, collect);
    };
    collect(sf);
    let changed = true;
    while (changed) {
      changed = false;
      for (const declaration of declarations) {
        const symbol = checker.getSymbolAtLocation(declaration.name);
        if (symbol && !aliases.has(symbol) && aliasContains(declaration.initializer, aliases)) {
          aliases.add(symbol);
          changed = true;
        }
      }
    }
    exportAliasesByFile.set(sf.fileName, aliases);
  }
  const addExport = (file, name, target) => {
    if (!target) return;
    const byName = exportedFunctionsByFile.get(file) ?? new Map();
    const targets = byName.get(name) ?? new Set();
    targets.add(target);
    byName.set(name, targets);
    exportedFunctionsByFile.set(file, byName);
  };
  const exportObject = (node, aliases) => {
    if (moduleExportsExpression(node)) return true;
    if (ts.isIdentifier(node)) return node.text === 'exports' || aliases.has(checker.getSymbolAtLocation(node));
    return false;
  };
  const assignedFunctions = [];
  const definedReplacements = [];
  for (const sf of moduleFiles) {
    const aliases = exportAliasesByFile.get(sf.fileName) ?? new Set();
    const scan = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length === 3 && ts.isStringLiteral(node.arguments[1]) &&
          ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        const object = node.expression.expression.text;
        const method = node.expression.name.text;
        const descriptor = ts.isObjectLiteralExpression(node.arguments[2]) ? node.arguments[2] : null;
        const value = descriptor
          ? descriptor.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText(sf).replace(/['"]/g, '') === 'value')?.initializer
          : node.arguments[2];
        if (value && ((method === 'defineProperty' && (object === 'Object' || object === 'Reflect')) || (method === 'set' && object === 'Reflect'))) {
          definedReplacements.push({ object: node.arguments[0], name: node.arguments[1].text, value, sf });
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === 'require' && node.initializer.arguments.length === 1 &&
        ts.isStringLiteral(node.initializer.arguments[0])) {
        const binding = checker.getSymbolAtLocation(node.name);
        const targetFile = localFileForSpecifier(sf.fileName, node.initializer.arguments[0].text);
        if (binding && targetFile) commonJsModuleByBinding.set(binding, targetFile);
      }
      // Destructured require (`const { foo } = require('./lib')`) binds each
      // element to the named export of the required module.
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer &&
        ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === 'require' && node.initializer.arguments.length === 1 &&
        ts.isStringLiteral(node.initializer.arguments[0])) {
        const targetFile = localFileForSpecifier(sf.fileName, node.initializer.arguments[0].text);
        if (targetFile) {
          for (const element of node.name.elements) {
            if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue;
            const binding = checker.getSymbolAtLocation(element.name);
            const importedName = element.propertyName
              ? (ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName) ? element.propertyName.text : null)
              : element.name.text;
            if (binding && importedName) commonJsExportByBinding.set(binding, { file: targetFile, name: importedName });
          }
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isPropertyAccessExpression(node.initializer) && ts.isCallExpression(node.initializer.expression) &&
        ts.isIdentifier(node.initializer.expression.expression) && node.initializer.expression.expression.text === 'require' &&
        node.initializer.expression.arguments.length === 1 && ts.isStringLiteral(node.initializer.expression.arguments[0])) {
        const binding = checker.getSymbolAtLocation(node.name);
        const targetFile = localFileForSpecifier(sf.fileName, node.initializer.expression.arguments[0].text);
        if (binding && targetFile) commonJsExportByBinding.set(binding, { file: targetFile, name: node.initializer.name.text });
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = (ts.isFunctionExpression(node.right) || ts.isArrowFunction(node.right))
          ? nodeForDeclaration(node.right)
          : ts.isIdentifier(node.right)
            ? nodeForDeclaration(checker.getSymbolAtLocation(node.right)?.valueDeclaration)
            : null;
        if ((ts.isFunctionExpression(node.right) || ts.isArrowFunction(node.right))) {
          const symbol = checker.getSymbolAtLocation(node.left);
          if (symbol && target) {
            const targets = assignedFunctionTargets.get(symbol) ?? new Set();
            targets.add(target);
            assignedFunctionTargets.set(symbol, targets);
          }
        }
        if (target) assignedFunctions.push({ node, sf, target });
        else if (ts.isIdentifier(node.left) && (ts.isFunctionExpression(node.right) || ts.isArrowFunction(node.right))) assignedFunctions.push({ node, sf, target });
        if (moduleExportsExpression(node.left)) addExport(sf.fileName, 'default', target);
        if (ts.isPropertyAccessExpression(node.left)) {
          const owner = node.left.expression;
          const isExported = exportObject(owner, aliases);
          if (isExported) addExport(sf.fileName, node.left.name.text, target);
        }
        // Object-literal export surface: `module.exports = { foo: function(){},
        // bar: () => {}, baz }` exports each member under its key.
        if (ts.isObjectLiteralExpression(node.right) &&
          (moduleExportsExpression(node.left) || exportObject(node.left, aliases))) {
          for (const property of node.right.properties) {
            if (ts.isPropertyAssignment(property)) {
              const key = property.name;
              const propName = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : null;
              if (!propName) continue;
              const init = property.initializer;
              const memberTarget = (ts.isFunctionExpression(init) || ts.isArrowFunction(init))
                ? nodeForDeclaration(init)
                : ts.isIdentifier(init)
                  ? nodeForDeclaration(checker.getSymbolAtLocation(init)?.valueDeclaration)
                  : null;
              addExport(sf.fileName, propName, memberTarget);
            } else if (ts.isShorthandPropertyAssignment(property)) {
              const symbol = checker.getSymbolAtLocation(property.name);
              addExport(sf.fileName, property.name.text, nodeForDeclaration(symbol?.valueDeclaration));
            } else if (ts.isMethodDeclaration(property)) {
              const key = property.name;
              const propName = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : null;
              if (propName) addExport(sf.fileName, propName, nodeForDeclaration(property));
            }
          }
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(sf);
  }

  // A replacement that lives outside production — in a test, fixture, mock or
  // script — never stands in for the function it replaces on behalf of production
  // callers. Each one is recorded together with the call sites it would have
  // captured; linkTestOverrides decides which callers an entry process lets it reach.
  const contexts = contextsOf(graph);
  if (!Object.keys(contexts).length) {
    Object.defineProperty(graph, '_contexts', { value: computeContexts(input, graph), configurable: true, writable: true });
  }
  const categories = contextsOf(graph);
  const excludedOverrides = new Map();
  const overrideTargets = new Map();
  const overrideRecords = new Map();
  const addOverride = (record) => {
    const key = record.id ?? `${record.file}\0${record.line}\0${record.name}`;
    if (overrideRecords.has(key)) return;
    overrideRecords.set(key, record);
    if (!record.id) return;
    excludedOverrides.set(record.id, record);
    if (record.symbol) {
      const targets = overrideTargets.get(record.symbol) ?? new Set();
      targets.add(record);
      overrideTargets.set(record.symbol, targets);
    }
  };
  for (const { node, sf, target } of assignedFunctions) {
    const file = fileOf(sf);
    const context = categories[file];
    if (!context || context.category === 'production') continue;
    const surface = replacedSurface(node.left, sf, exportAliasesByFile.get(sf.fileName) ?? new Set());
    if (!surface) continue;
    const line = lineOf(node.left, sf);
    // The structural pass records a bare assignment to a global (`fetch = function () {}`)
    // under the assigned name.
    const own = !target && ts.isIdentifier(node.left)
      ? graphDecls.get(`${file}\0${line}\0${node.left.text}`)?.find((candidate) => candidate.type === 'function') : null;
    addOverride({ id: target?.id ?? own?.id ?? null, file, line, name: surface.name, form: surface.form, symbol: surface.symbol });
  }
  for (const { object, name, value, sf } of definedReplacements) {
    const file = fileOf(sf);
    const context = categories[file];
    if (!context || context.category === 'production') continue;
    const surface = replacedSurface(object, sf, exportAliasesByFile.get(sf.fileName) ?? new Set(), name);
    if (!surface) continue;
    const target = ts.isIdentifier(value) ? nodeForDeclaration(checker.getSymbolAtLocation(value)?.valueDeclaration) : null;
    addOverride({ id: target?.id ?? null, file, line: lineOf(object, sf), name, form: surface.form, symbol: null });
  }

  // Execution-context gate for assigned-function targets. A hook-slot assignment
  // (`options.vnode = …`) made by a downstream application (a demo, a consumer)
  // must not stand in for the library's own production callers: the slot is null
  // in production core. Only same-file mutations and same-application,
  // runtime-compatible customizations resolve a call; cross-application hook
  // assignments stay dynamic instead of becoming a single wrong RESOLVED target.
  const appModel = applicationModel(input, graph);
  const selfPackageNames = new Set((appModel.applications ?? []).map((app) => app.name).filter((name) => typeof name === 'string' && name));
  const reach = entryReach(input, graph, categories);
  const contextAllows = (assignFile, callerFile) => {
    if (!assignFile || assignFile === callerFile) return true;
    if (reach.unitOf(assignFile) !== reach.unitOf(callerFile)) return false;
    return runtimeCompatible(categories[assignFile]?.runtime, categories[callerFile]?.runtime);
  };

  // Classify an unresolved call site so the list is a usable diagnostic: only
  // `internal-miss` is actionable project work; builtin/external-import/
  // self-package/dynamic are legitimate non-project noise.
  const importSpecByFile = new Map();
  const importSpecs = (file) => {
    if (importSpecByFile.has(file)) return importSpecByFile.get(file);
    const map = new Map();
    for (const imp of graph._fileFacts?.[file]?.js?.imports ?? []) {
      if (!imp.isTypeOnly && imp.local) map.set(imp.local, imp.source);
    }
    importSpecByFile.set(file, map);
    return map;
  };
  // Project file an imported binding ultimately points at (resolves tsconfig path
  // aliases too), or null. Lets `@/lib/...` count as project, not external.
  const importTargetFile = (rootId) => {
    if (!rootId || !ts.isIdentifier(rootId)) return null;
    const symbol = checker.getSymbolAtLocation(rootId);
    if (!symbol) return null;
    const resolved = (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
    const decl = resolved.valueDeclaration ?? resolved.declarations?.[0];
    if (!decl?.getSourceFile) return null;
    return clean(path.relative(cwd, decl.getSourceFile().fileName));
  };
  const isProjectFunctionDecl = (symbol) => {
    if (!symbol) return false;
    const resolved = (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
    const decl = resolved.valueDeclaration;
    if (!decl?.getSourceFile) return false;
    if (!Object.hasOwn(input, clean(path.relative(cwd, decl.getSourceFile().fileName)))) return false;
    if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) return true;
    return ts.isVariableDeclaration(decl) && !!decl.initializer &&
      (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
  };
  const classifyUnresolved = (node, file, callee) => {
    if (callee === 'require' || callee === 'import' || callee === 'require(...)' || callee === 'import(...)') return 'builtin';
    const root = /^(?:new\s+)?([A-Za-z_$][\w$]*)/.exec(callee)?.[1] ?? null;
    if (root === 'this' || root === 'super') return 'dynamic';
    if (root && BUILTIN_GLOBALS.has(root)) return 'builtin';
    const isMember = callee.includes('.') || callee.includes('[');
    let rootId = node.expression ?? node.tagName;
    while (rootId && (ts.isPropertyAccessExpression(rootId) || ts.isElementAccessExpression(rootId) ||
      ts.isParenthesizedExpression(rootId) || ts.isNonNullExpression(rootId))) rootId = rootId.expression;
    const specs = importSpecs(file);
    if (root && specs.has(root)) {
      const spec = specs.get(root);
      if (selfPackageNames.has(packageNameOf(spec))) return 'self-package';
      if (spec.startsWith('node:') || NODE_BUILTINS.has(packageNameOf(spec))) return 'builtin';
      if (spec.startsWith('.') || spec.startsWith('/')) return 'internal-miss';
      // Bare specifier: a tsconfig alias into the project is internal, not external.
      const target = importTargetFile(rootId);
      if (target && Object.hasOwn(input, target)) return 'internal-miss';
      if (target && isCompilerLib(target)) return 'builtin';
      return 'external-import';
    }
    const decl = (ts.isCallExpression(node) || ts.isNewExpression(node)) ? checker.getResolvedSignature(node)?.declaration : null;
    if (decl?.getSourceFile && isCompilerLib(decl.getSourceFile().fileName)) return 'builtin';
    if (rootId && ts.isIdentifier(rootId)) {
      const symbol = checker.getSymbolAtLocation(rootId);
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
        const target = importTargetFile(rootId);
        if (target && Object.hasOwn(input, target)) return 'internal-miss';
        if (target && isCompilerLib(target)) return 'builtin';
        let spec = null;
        for (let p = symbol.declarations?.[0]; p && !ts.isSourceFile(p); p = p.parent) {
          if (ts.isImportDeclaration(p) && ts.isStringLiteral(p.moduleSpecifier)) { spec = p.moduleSpecifier.text; break; }
        }
        if (spec) {
          if (selfPackageNames.has(packageNameOf(spec))) return 'self-package';
          if (spec.startsWith('.') || spec.startsWith('/')) return 'internal-miss';
          if (spec.startsWith('node:') || NODE_BUILTINS.has(packageNameOf(spec))) return 'builtin';
        }
        return 'external-import';
      }
      // A bare project function that failed to map is a genuine internal miss;
      // parameters, state setters and hook returns are opaque indirection.
      if (!isMember && isProjectFunctionDecl(symbol)) return 'internal-miss';
    }
    if (root && TEST_GLOBALS.has(root)) return 'external-import';
    return 'dynamic';
  };

  // Set when the callee of the call expression being resolved is a function that a
  // file outside production replaces.
  let overrideHit = null;
  const resolveTarget = (node, callerFile) => {
    let decl = null;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      decl = checker.getResolvedSignature(node)?.declaration ?? null;
      if (decl && ts.isConstructorDeclaration(decl)) {
        const target = nodeForDeclaration(decl);
        if (target) return target;
        const clazz = decl.parent;
        const classTarget = nodeForDeclaration(clazz);
        if (classTarget) return classTarget;
      }
      if (!decl && ts.isNewExpression(node)) {
        const symbol = checker.getSymbolAtLocation(node.expression);
        decl = symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol).valueDeclaration : symbol?.valueDeclaration;
      }
    } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      if (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)) return null;
      const symbol = checker.getSymbolAtLocation(tag);
      if (symbol) {
        const resolved = (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
        decl = resolved.valueDeclaration ?? resolved.declarations?.find((d) => ts.isFunctionLike(d) || ts.isClassLike(d));
        if (decl && ts.isClassLike(decl)) return nodeForDeclaration(decl);
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const symbol = ts.isCallExpression(node) ? checker.getSymbolAtLocation(node.expression) : null;
      const targets = symbol && assignedFunctionTargets.get(symbol);
      const real = targets && [...targets].filter((target) => !excludedOverrides.has(target.id) && contextAllows(target.file, callerFile));
      const replacements = symbol && overrideTargets.get(symbol);
      overrideHit = replacements?.size ? [...replacements] : null;
      if (real?.length === 1) return real[0];
      let bindingNode = null;
      let exportName = null;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) bindingNode = node.expression;
      else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        bindingNode = node.expression.expression;
        exportName = node.expression.name.text;
      } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) bindingNode = node.expression;
      if (bindingNode) {
        const binding = checker.getSymbolAtLocation(bindingNode);
        const directExport = binding && commonJsExportByBinding.get(binding);
        if (directExport && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const targets = exportedFunctionsByFile.get(absolute(directExport.file))?.get(directExport.name);
          if (targets?.size === 1) return targets.values().next().value;
        }
        const targetFile = binding && commonJsModuleByBinding.get(binding);
        if (targetFile) {
          exportName ??= 'default';
          const targets = exportedFunctionsByFile.get(absolute(targetFile))?.get(exportName);
          if (targets?.size === 1) return targets.values().next().value;
        }
      }
    }
    if (decl) {
      const target = nodeForDeclaration(decl);
      if (target) return target;
      // Overload signatures and inherited declarations can point at a signature
      // without a graph node; use its owning class declaration when available.
      if (decl.parent && ts.isClassLike(decl.parent)) return nodeForDeclaration(decl.parent);
      // Binding-level fallback: a call whose signature resolves only into a
      // compiler lib (`export const assign = Object.assign` then `assign()`)
      // still invokes the project binding it was assigned to. Link that binding
      // rather than dropping the site as unresolved.
      if (ts.isCallExpression(node) && decl.getSourceFile && isCompilerLib(decl.getSourceFile().fileName)) {
        let bindingSymbol = checker.getSymbolAtLocation(node.expression);
        if (bindingSymbol && (bindingSymbol.flags & ts.SymbolFlags.Alias)) bindingSymbol = checker.getAliasedSymbol(bindingSymbol);
        const valueDecl = bindingSymbol?.valueDeclaration;
        let bindingTarget = nodeForDeclaration(valueDecl);
        if (!bindingTarget && valueDecl && ts.isVariableDeclaration(valueDecl) && ts.isIdentifier(valueDecl.name)) {
          // The exported-constant node is emitted by a later detector; create the
          // binding node now so the alias call links (the detector merges it by id).
          const bsf = valueDecl.getSourceFile();
          const bfile = clean(path.relative(cwd, bsf.fileName));
          if (Object.hasOwn(input, bfile)) {
            const bline = bsf.getLineAndCharacterOfPosition(valueDecl.getStart(bsf)).line + 1;
            const id = `const:${bfile}:${valueDecl.name.text}`;
            bindingTarget = graph.nodes.find((n) => n.id === id) ?? null;
            if (!bindingTarget) {
              bindingTarget = { id, name: valueDecl.name.text, type: 'exported_constant', file: bfile, line: bline };
              graph.nodes.push(bindingTarget);
              const key = `${bfile}\0${bline}\0${valueDecl.name.text}`;
              graphDecls.set(key, [...(graphDecls.get(key) ?? []), bindingTarget]);
            }
          }
        }
        if (bindingTarget) return bindingTarget;
      }
    }
    return null;
  };

  const resolvedEdges = [];
  const unresolved = [];
  // Sites the structural pass already linked (e.g. same-file `this.*` prototype
  // dispatch). The compiler cannot type them, but they are not unresolved graph
  // gaps, so do not also list them as actionable unresolved diagnostics.
  const structuralCallSites = new Set();
  for (const edge of graph.edges) {
    if (edge.label === 'calls' && edge.file && edge.line != null) structuralCallSites.add(`${edge.source}\0${edge.file}\0${edge.line}`);
  }
  for (const [file, text] of Object.entries(input)) {
    const sf = program.getSourceFile(absolute(file));
    if (!sf) continue;
    const callerStack = [];
    const walk = (node) => {
      const declaration = isFunctionLike(node) ? nodeForDeclaration(node, file) : null;
      if (declaration) callerStack.push(declaration);
      const isCall = ts.isCallExpression(node) || ts.isNewExpression(node) ||
        ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
      const isIntrinsicJsx = (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text);
      if (isCall && !isIntrinsicJsx) {
        overrideHit = null;
        const target = resolveTarget(node, file);
        const source = callerStack.at(-1)?.id ?? `file:${file}`;
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const callee = calleeText(node.expression ?? node.tagName);
        const describe = () => ({ source, file, line, callee, category: classifyUnresolved(node, file, callee) });
        // A call site that a replacement outside production would have resolved to
        // is listed against that replacement so that nothing is dropped silently.
        const sites = (overrideHit ?? []).filter((override) => override.id !== source)
          .map((override) => ({ ...describe(), kind: OVERRIDE_KIND, override: override.id }));
        if (target) {
          // Keep genuine self-recursion (consistent with the Python pass) and carry
          // the call-site file/line so RESOLVED edges are traceable like pyright's.
          resolvedEdges.push({ source, target: target.id, label: 'calls', provenance: 'RESOLVED', file, line });
          unresolved.push(...sites);
        } else if (sites.length) {
          unresolved.push(...sites);
        } else if (!isInnerCall(node) && !structuralCallSites.has(`${source}\0${file}\0${line}`)) {
          unresolved.push(describe());
        }
      }
      ts.forEachChild(node, walk);
      if (declaration) callerStack.pop();
    };
    walk(sf);
  }
  const overrideTargetIds = new Set(overrideRecords.keys());
  const jsFileForNode = new Map();
  for (const node of graph.nodes) {
    if (node.file && Object.hasOwn(input, clean(node.file))) jsFileForNode.set(node.id, clean(node.file));
  }
  const edgeMap = new Map();
  const putEdge = (edge) => {
    const key = `${edge.source}\0${edge.target}\0${edge.label}`;
    const existing = edgeMap.get(key);
    edgeMap.set(key, existing ? mergeEdge(existing, edge) : edge);
  };
  for (const edge of graph.edges) {
    if (edge.label === 'calls' && jsFileForNode.has(edge.source)) {
      if (overrideTargetIds.has(edge.target)) continue;
      // Suppress structural calls at sites that hit a non-production test override
      const callerFile = jsFileForNode.get(edge.source);
      const suppressedAtSite = unresolved.some((u) => u.kind === OVERRIDE_KIND && u.source === edge.source && u.file === callerFile && (!edge.line || u.line === edge.line));
      if (suppressedAtSite) continue;
    }
    putEdge(edge);
  }
  for (const edge of resolvedEdges) putEdge(edge);
  graph.edges = [...edgeMap.values()];
  // Preserve non-JS unresolved records (e.g. Python import scope/ambiguity) while updating JS entries.
  const nonJsUnresolved = (graph.unresolved ?? []).filter((entry) => !entry.file || !Object.hasOwn(input, clean(entry.file)));
  // Collapse exact duplicate sites (same caller/file/line/callee) left after chain dedup.
  const seenUnresolved = new Set();
  const dedupedUnresolved = [];
  for (const entry of unresolved) {
    const key = `${entry.source ?? ''}\0${entry.file ?? ''}\0${entry.line ?? ''}\0${entry.callee ?? ''}\0${entry.kind ?? ''}\0${entry.override ?? ''}`;
    if (seenUnresolved.has(key)) continue;
    seenUnresolved.add(key);
    dedupedUnresolved.push(entry);
  }
  // The replacement records lead the list so that clients showing the first entries see them.
  graph.unresolved = [...overrideRecords.values()].map((record) => ({
    kind: OVERRIDE_KIND, category: OVERRIDE_KIND, source: record.id, file: record.file, line: record.line, callee: record.name, form: record.form,
  })).concat(dedupedUnresolved, nonJsUnresolved);
  linkTestOverrides(graph, input);
  return graph;
}

/**
 * Link replacements outside production to the callers they can provably affect.
 *
 * Every replacement and each call site it would have captured is listed in
 * `graph.unresolved` as a `test-override` entry. A caller that runs in the same
 * runtime and that one entry process can load together with the replacement
 * receives a `patches` edge from it; the remaining call sites stay counted on the
 * replacement's entry. Running this again replaces earlier output, so a later
 * call with fuller information (every manifest, the final contexts) wins.
 *
 * @param {object} graph Graph holding the `test-override` entries and contexts
 * @param {Record<string, string>} files Map of repo-relative file path to text content
 * @param {object} [builder] Live GraphBuilder; without one the graph's edges are edited directly
 * @returns {{ patches: number, unlinked: number }}
 */
export function linkTestOverrides(graph, files, builder = null) {
  const entries = Array.isArray(graph?.unresolved) ? graph.unresolved : [];
  const records = entries.filter((entry) => entry.kind === OVERRIDE_KIND && typeof entry.override !== 'string');
  if (!records.length) return { patches: 0, unlinked: 0 };
  const isPatch = (edge) => edge.label === 'patches' && edge.detector === OVERRIDE_DETECTOR;
  if (builder) {
    for (const key of [...builder.edges.keys()]) if (isPatch(builder.edges.get(key))) builder.edges.delete(key);
  } else graph.edges = graph.edges.filter((edge) => !isPatch(edge));

  const contexts = contextsOf(graph);
  const reach = entryReach(files, graph, contexts, builder ? [...builder.edges.values()] : graph.edges);
  const sitesByOverride = new Map();
  for (const entry of entries) {
    if (entry.kind === OVERRIDE_KIND && typeof entry.override === 'string') {
      if (!sitesByOverride.has(entry.override)) sitesByOverride.set(entry.override, []);
      sitesByOverride.get(entry.override).push(entry);
    }
  }
  const namedCalls = entries.filter((entry) => entry.kind !== OVERRIDE_KIND && typeof entry.callee === 'string');
  let patches = 0;
  let unlinked = 0;
  for (const record of records) {
    const unit = reach.unitOf(record.file);
    const sites = record.source ? sitesByOverride.get(record.source) ?? [] : [];
    delete record.match;
    // Without a compiler match (a stub built by a call, Object.defineProperty) the
    // calls to the replaced global are known by name only.
    if (!sites.length && record.form === 'global') {
      for (const call of namedCalls) {
        const global = GLOBAL_CALLEE_RE.exec(call.callee)?.[1];
        if (call.callee !== record.callee && global !== record.callee) continue;
        sites.push({ ...call, override: null });
      }
      if (sites.length) record.match = 'name';
    }
    const reasons = {};
    const linked = new Map();
    const candidates = new Set();
    let linkedCalls = 0;
    for (const site of sites) {
      if (reach.unitOf(site.file) !== unit) continue;
      candidates.add(site.source);
      const result = reach.link(record.file, site.file);
      if (!record.source || !result.ok) {
        const reason = record.source ? result.reason : 'replacement-without-function';
        reasons[reason] = (reasons[reason] ?? 0) + 1;
      } else {
        const info = linked.get(site.source) ?? { calls: 0, via: result.via, file: site.file, line: site.line };
        info.calls += 1;
        linked.set(site.source, info);
        linkedCalls += 1;
      }
    }
    // Call sites, the callers that contain them, and how many of each remain unexplained.
    record.sites = sites.length;
    record.callers = candidates.size;
    record.linked = linkedCalls;
    record.candidateCount = candidates.size - linked.size;
    for (const caller of linked.keys()) candidates.delete(caller);
    if (candidates.size) record.candidates = [...candidates].sort().slice(0, MAX_OVERRIDE_CANDIDATES);
    else delete record.candidates;
    if (Object.keys(reasons).length) record.reasons = reasons;
    else delete record.reasons;
    unlinked += record.candidateCount;    for (const [caller, info] of linked) {
      // One module is certain; across modules the shared entry process is a convention.
      const provenance = info.via === 'same-file' ? 'RESOLVED' : 'INFERRED';
      const edge = {
        source: record.source, target: caller, label: 'patches', provenance, detector: OVERRIDE_DETECTOR,
        file: record.file, line: record.line, confidence: provenance === 'RESOLVED' ? 0.9 : 0.6,
        metadata: { name: record.callee, link: info.via, calls: info.calls },
        evidence: [makeEvidence({
          file: info.file, line: info.line, detector: OVERRIDE_DETECTOR, method: `override-${info.via}`, provenance,
          detail: `replaces ${record.callee} for ${info.calls} call${info.calls === 1 ? '' : 's'}`,
        })],
      };
      if (builder) builder.addEdge(edge);
      else graph.edges.push(edge);
      patches += 1;
    }
  }
  return { patches, unlinked };
}
