import path from 'node:path';
import ts from 'typescript';

// Keep compiler objects out of serialized graph snapshots.
const programs = new WeakMap();
export function programFor(graph) {
  return programs.get(graph);
}
export function attachProgram(graph, program) {
  if (graph && program) programs.set(graph, program);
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
    let name = decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name) ? decl.name.text : null);
    if (ts.isConstructorDeclaration(decl)) name = 'constructor';
    if (!name && ts.isClassLike(decl)) name = 'default';
    if (!name && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) name = decl.name.text;
    if (!name && (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
      const parent = decl.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) name = parent.name.text;
      else if (ts.isBinaryExpression(parent) && parent.right === decl && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        // Structural extraction records function-valued assignments as the
        // assigned property/function name (for example `app.listen = () =>`).
        // Map the checker declaration back to that same graph node.
        const left = parent.left;
        if (ts.isPropertyAccessExpression(left)) name = left.name.text;
        else if (ts.isElementAccessExpression(left) && left.argumentExpression &&
          (ts.isStringLiteral(left.argumentExpression) || ts.isNumericLiteral(left.argumentExpression))) {
          name = left.argumentExpression.text;
        }
      }
    }
    if (!name) return null;
    const mappedDecl = (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) &&
      (ts.isVariableDeclaration(decl.parent) || (ts.isBinaryExpression(decl.parent) && decl.parent.right === decl))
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
  for (const sf of moduleFiles) {
    const aliases = exportAliasesByFile.get(sf.fileName) ?? new Set();
    const scan = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === 'require' && node.initializer.arguments.length === 1 &&
        ts.isStringLiteral(node.initializer.arguments[0])) {
        const binding = checker.getSymbolAtLocation(node.name);
        const targetFile = localFileForSpecifier(sf.fileName, node.initializer.arguments[0].text);
        if (binding && targetFile) commonJsModuleByBinding.set(binding, targetFile);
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
        if (moduleExportsExpression(node.left)) addExport(sf.fileName, 'default', target);
        if (ts.isPropertyAccessExpression(node.left)) {
          const owner = node.left.expression;
          const isExported = exportObject(owner, aliases);
          if (isExported) addExport(sf.fileName, node.left.name.text, target);
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(sf);
  }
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
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const symbol = ts.isCallExpression(node) ? checker.getSymbolAtLocation(node.expression) : null;
      const targets = symbol && assignedFunctionTargets.get(symbol);
      if (targets?.size === 1) return targets.values().next().value;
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
