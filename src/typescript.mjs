import path from 'node:path';
import ts from 'typescript';

// Keep compiler objects out of serialized graph snapshots.
const programs = new WeakMap();
export function programFor(graph) {
  return programs.get(graph);
}

const clean = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
const isFunctionLike = (node) => ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);

/**
 * Resolve calls in an analyze() graph with TypeScript's project-wide checker.
 * All project source is served from `files`; the compiler never reads project
 * source from disk. The supplied graph is updated in place and returned.
 */
export function resolveTypeScript(files, graph, previous) {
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
    let name = decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name) ? decl.name.text : null);
    if (ts.isConstructorDeclaration(decl)) name = 'constructor';
    if (!name && ts.isClassLike(decl)) name = 'default';
    if (!name && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) name = decl.name.text;
    if (!name && (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
      const parent = decl.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) name = parent.name.text;
    }
    if (!name) return null;
    const mappedDecl = (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) && ts.isVariableDeclaration(decl.parent)
      ? decl.parent : decl;
    const line = sf.getLineAndCharacterOfPosition(mappedDecl.getStart(sf)).line + 1;
    const candidates = graphDecls.get(`${fileName}\0${line}\0${name}`) ?? [];
    if (!candidates.length) return null;
    if (ts.isClassLike(decl)) return candidates.find((n) => n.type === 'class') ?? candidates[0];
    if (decl.parent && ts.isClassLike(decl.parent) && decl.parent.name) {
      const method = candidates.find((n) => n.className === decl.parent.name.text);
      if (method) return method;
    }
    return candidates.find((n) => n.type === 'function') ?? candidates[0];
  };
  const resolveTarget = (node) => {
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
    if (decl) {
      const target = nodeForDeclaration(decl);
      if (target) return target;
      // Overload signatures and inherited declarations can point at a signature
      // without a graph node; use its owning class declaration when available.
      if (decl.parent && ts.isClassLike(decl.parent)) return nodeForDeclaration(decl.parent);
    }
    return null;
  };

  const resolvedEdges = [];
  const unresolved = [];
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
        const target = resolveTarget(node);
        const source = callerStack.at(-1)?.id ?? `file:${file}`;
        if (target && source !== target.id) {
          resolvedEdges.push({ source, target: target.id, label: 'calls', provenance: 'RESOLVED' });
        } else if (!target) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const expr = node.expression ?? node.tagName;
          unresolved.push({ source, file, line, callee: expr.getText(sf) });
        }
      }
      ts.forEachChild(node, walk);
      if (declaration) callerStack.pop();
    };
    walk(sf);
  }
  const nonCalls = graph.edges.filter((edge) => edge.label !== 'calls');
  const unique = new Map([...nonCalls, ...resolvedEdges].map((edge) => [JSON.stringify(edge), edge]));
  graph.edges = [...unique.values()];
  graph.unresolved = unresolved;
  return graph;
}
