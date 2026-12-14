import path from 'node:path';
import ts from 'typescript';
import { PROVENANCE } from '../schema.mjs';
import { syntaxProgramFor } from '../typescript.mjs';

const DETECTOR = 'semantics';
const VALIDATE_METHODS = new Set([
  'parse',
  'safeParse',
  'parseAsync',
  'safeParseAsync',
  'validate',
  'validateSync',
  'validateAsync',
]);
const SCHEMA_LIBS = new Map([
  ['z', 'zod'],
  ['yup', 'yup'],
  ['Yup', 'yup'],
  ['Joi', 'joi'],
  ['joi', 'joi'],
]);
const STORE_CALLS = new Set([
  'create',
  'createStore',
  'defineStore',
  'configureStore',
  'createSlice',
  'createContext',
  'atom',
  'selector',
]);
const PY_EXT_RE = /\.py$/i;
const clean = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');

const isFunctionLike = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

function hasModifier(node, kind) {
  return ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));
}

function getNodeDecorators(node) {
  return ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
}

function unwrapExpr(expr) {
  let current = expr;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function isFunctionInitializer(init) {
  const expr = unwrapExpr(init);
  return Boolean(expr && (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)));
}

function rootIdentifierName(expr) {
  let current = unwrapExpr(expr);
  while (current) {
    if (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isIdentifier(current)) return current.text;
    return null;
  }
  return null;
}

function detectSchemaLibrary(init) {
  const expr = unwrapExpr(init);
  if (!expr || (!ts.isCallExpression(expr) && !ts.isPropertyAccessExpression(expr))) return null;
  const root = rootIdentifierName(expr);
  return root ? (SCHEMA_LIBS.get(root) ?? null) : null;
}

function isStoreOrContextInit(init) {
  const expr = unwrapExpr(init);
  if (!expr || !ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  if (ts.isIdentifier(callee)) return STORE_CALLS.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) return STORE_CALLS.has(callee.name.text);
  return false;
}

function decoratorBaseExpr(decorator) {
  const expr = decorator.expression;
  return ts.isCallExpression(expr) ? expr.expression : expr;
}

function decoratorNameFromExpr(expr) {
  if (!expr) return null;
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function endLineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

function collectTypeReferenceNames(typeNode, out) {
  if (!typeNode) return;
  if (ts.isTypeReferenceNode(typeNode)) {
    out.push(typeNode.typeName);
    if (typeNode.typeArguments) {
      for (const arg of typeNode.typeArguments) collectTypeReferenceNames(arg, out);
    }
    return;
  }
  if (ts.isExpressionWithTypeArguments(typeNode)) {
    out.push(typeNode.expression);
    if (typeNode.typeArguments) {
      for (const arg of typeNode.typeArguments) collectTypeReferenceNames(arg, out);
    }
    return;
  }
  ts.forEachChild(typeNode, (child) => collectTypeReferenceNames(child, out));
}

function entityNameText(entity) {
  if (ts.isIdentifier(entity)) return entity.text;
  if (ts.isQualifiedName(entity)) return entity.right.text;
  if (ts.isPropertyAccessExpression(entity)) return entity.name.text;
  return null;
}

/**
 * Detect TypeScript/JavaScript and Python language-level semantic nodes and
 * relationships using the existing TypeScript Program (`programFor(graph)`) and
 * optional Python metadata (`graph._pythonMeta`).
 *
 * @param {Record<string, string>} files
 * @param {object} graph
 * @param {import('../schema.mjs').GraphBuilder} builder
 * @param {object} [options]
 * @returns {{ interfaces: number, typeAliases: number, enums: number, constants: number, schemas: number, decorators: number, edges: number }}
 */
export function detectSemantics(files, graph, builder, options = {}) {
  void options;
  const counts = {
    interfaces: 0,
    typeAliases: 0,
    enums: 0,
    constants: 0,
    schemas: 0,
    decorators: 0,
    edges: 0,
  };
  if (!graph || !builder) return counts;

  const input = Object.fromEntries(
    Object.entries(files ?? {}).map(([file, source]) => [clean(file), String(source)]),
  );

  const emitEdge = (edge) => {
    if (!edge?.source || !edge?.target || !edge?.label) return null;
    if (edge.source === edge.target && edge.label !== 'reexports') return null;
    const result = builder.addEdge({
      detector: DETECTOR,
      ...edge,
    });
    if (result) counts.edges += 1;
    return result;
  };

  // Tag existing class method nodes cleanly without duplicating or changing type.
  for (const node of builder.nodes.values()) {
    if (node.type === 'function' && node.className) {
      node.metadata = { ...(node.metadata ?? {}), isMethod: true };
    }
  }

  // Shared lookup indexes over existing graph nodes.
  const declIndex = new Map();
  const classByName = new Map();
  const functionByName = new Map();
  const classMethods = new Map(); // classId -> Map(methodName -> node)

  const indexExistingNode = (node) => {
    if (!node?.file || node.type === 'file') return;
    if (node.line != null && node.name) {
      const key = `${clean(node.file)}\0${node.line}\0${node.name}`;
      let list = declIndex.get(key);
      if (!list) declIndex.set(key, list = []);
      list.push(node);
    }
    if (node.type === 'class' && node.name) {
      let list = classByName.get(node.name);
      if (!list) classByName.set(node.name, list = []);
      list.push(node);
    } else if (node.type === 'function' && node.name) {
      let list = functionByName.get(node.name);
      if (!list) functionByName.set(node.name, list = []);
      list.push(node);
    }
  };

  for (const node of builder.nodes.values()) indexExistingNode(node);

  // Map class method nodes by owning class node.
  for (const node of builder.nodes.values()) {
    if (node.type === 'function' && node.className && node.file) {
      const owner = (classByName.get(node.className) ?? []).find((c) => clean(c.file) === clean(node.file));
      if (owner) {
        let methods = classMethods.get(owner.id);
        if (!methods) classMethods.set(owner.id, methods = new Map());
        methods.set(node.name, node);
      }
    }
  }

  const program = syntaxProgramFor(input, graph);
  if (program) {
    analyzeTypeScript(program, input, builder, counts, emitEdge, {
      declIndex,
      classByName,
      functionByName,
      classMethods,
    });
  }

  analyzePython(input, graph, builder, counts, emitEdge, {
    classByName,
    functionByName,
  });

  return counts;
}

function analyzeTypeScript(program, input, builder, counts, emitEdge, indexes) {
  const { declIndex, classByName, functionByName, classMethods } = indexes;
  const checker = program.getTypeChecker?.() ?? null;
  const cwd = process.cwd();
  const fileSet = new Set(Object.keys(input));
  const compilerOptions = program.getCompilerOptions();

  const relFile = (sf) => {
    if (!sf) return null;
    const rel = clean(path.relative(cwd, sf.fileName));
    return fileSet.has(rel) ? rel : null;
  };

  const moduleFiles = program.getSourceFiles().filter((sf) => relFile(sf) !== null);

  const semanticNodes = new Map(); // id -> node
  const typeNodesByName = new Map(); // name -> node[]
  const schemaNodesByName = new Map(); // name -> node[]
  const schemaNodesBySymbol = new Map(); // ts.Symbol -> node
  const decoratorNodesById = new Map(); // id -> node
  const classBases = new Map(); // classNode.id -> classNode[]

  const registerTypeNode = (node) => {
    if (!node?.name) return;
    let list = typeNodesByName.get(node.name);
    if (!list) typeNodesByName.set(node.name, list = []);
    list.push(node);
  };

  for (const list of classByName.values()) {
    for (const cls of list) registerTypeNode(cls);
  }

  const nodeForDeclaration = (decl) => {
    if (!decl || !decl.getSourceFile) return null;
    const file = relFile(decl.getSourceFile());
    if (!file) return null;
    const sf = decl.getSourceFile();
    let name =
      decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name))
        ? decl.name.text
        : null;
    if (ts.isConstructorDeclaration(decl)) name = 'constructor';
    if (!name && ts.isClassLike(decl)) name = 'default';
    if (!name && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) name = decl.name.text;
    if (!name && (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
      const parent = decl.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        name = parent.name.text;
      } else if (
        ts.isBinaryExpression(parent) &&
        parent.right === decl &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        if (ts.isPropertyAccessExpression(parent.left)) name = parent.left.name.text;
      }
    }
    if (!name) return null;

    if (ts.isInterfaceDeclaration(decl)) return semanticNodes.get(`interface:${file}:${name}`) ?? null;
    if (ts.isTypeAliasDeclaration(decl)) return semanticNodes.get(`type:${file}:${name}`) ?? null;
    if (ts.isEnumDeclaration(decl)) return semanticNodes.get(`enum:${file}:${name}`) ?? null;
    if (ts.isVariableDeclaration(decl)) {
      return (
        semanticNodes.get(`schema:${file}:${name}`) ??
        semanticNodes.get(`const:${file}:${name}`) ??
        null
      );
    }

    const mappedDecl =
      (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) &&
      (ts.isVariableDeclaration(decl.parent) ||
        (ts.isBinaryExpression(decl.parent) && decl.parent.right === decl))
        ? decl.parent
        : decl;
    const line = lineOf(sf, mappedDecl);
    const candidates = declIndex.get(`${file}\0${line}\0${name}`) ?? [];
    if (!candidates.length) {
      if (ts.isClassLike(decl)) {
        return (classByName.get(name) ?? []).find((n) => clean(n.file) === file) ?? null;
      }
      return null;
    }
    if (ts.isClassLike(decl)) return candidates.find((n) => n.type === 'class') ?? candidates[0];
    if (decl.parent && ts.isClassLike(decl.parent) && decl.parent.name) {
      const method = candidates.find((n) => n.className === decl.parent.name.text);
      if (method) return method;
    }
    return candidates.find((n) => n.type === 'function') ?? candidates[0];
  };

  const resolveSymbol = (node) => {
    if (!checker) return null;
    const raw = checker.getSymbolAtLocation(node);
    if (!raw) return null;
    const resolved = raw.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(raw) : raw;
    return resolved ?? raw;
  };

  const resolveTargetNode = (node, allowedTypes = null) => {
    const sym = resolveSymbol(node);
    if (!sym) return null;
    const decls = sym.declarations ?? (sym.valueDeclaration ? [sym.valueDeclaration] : []);
    for (const decl of decls) {
      const target = nodeForDeclaration(decl);
      if (target && (!allowedTypes || allowedTypes.has(target.type))) return target;
    }
    return null;
  };

  const resolveLocalModule = (fromSf, specifier) => {
    if (!specifier || !specifier.startsWith('.')) return null;
    const fromDir = path.dirname(fromSf.fileName);
    const base = path.resolve(fromDir, specifier);
    const exts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
    const candidates = [base];
    if (/\.js$/.test(base)) {
      const stem = base.slice(0, -3);
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(`${stem}${ext}`);
    }
    for (const ext of exts) candidates.push(`${base}${ext}`);
    for (const ext of exts) candidates.push(path.join(base, `index${ext}`));
    for (const candidate of candidates) {
      const rel = clean(path.relative(cwd, candidate));
      if (fileSet.has(rel)) return rel;
    }
    const mod = ts.resolveModuleName(specifier, fromSf.fileName, compilerOptions, {
      fileExists: (f) => fileSet.has(clean(path.relative(cwd, f))),
      readFile: (f) => input[clean(path.relative(cwd, f))],
    }).resolvedModule?.resolvedFileName;
    if (mod) {
      const rel = clean(path.relative(cwd, mod));
      if (fileSet.has(rel)) return rel;
    }
    return null;
  };

  const ensureDecoratorNode = (decExpr, fallbackFile, fallbackLine) => {
    const name = decoratorNameFromExpr(decExpr);
    if (!name) return null;
    const resolvedTarget = resolveTargetNode(decExpr);
    const decFile = resolvedTarget?.file ? clean(resolvedTarget.file) : fallbackFile;
    const decLine = resolvedTarget?.line ?? fallbackLine;
    const id = `decorator:${decFile}:${name}`;
    if (decoratorNodesById.has(id)) return { node: decoratorNodesById.get(id), provenance: resolvedTarget ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED };
    const node = builder.addNode({
      id,
      name,
      type: 'decorator',
      file: decFile,
      line: decLine,
      metadata: resolvedTarget ? { targetId: resolvedTarget.id } : undefined,
    });
    if (node) {
      decoratorNodesById.set(id, node);
      counts.decorators += 1;
      emitEdge({
        source: `file:${decFile}`,
        target: id,
        label: 'contains',
        provenance: PROVENANCE.EXTRACTED,
        file: decFile,
        line: decLine,
      });
    }
    return { node, provenance: resolvedTarget ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED };
  };

  // Pass 2A: extract interfaces, type aliases, enums, validation schemas, exported constants.
  for (const sf of moduleFiles) {
    const file = relFile(sf);
    const fileId = `file:${file}`;
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        const id = `interface:${file}:${name}`;
        const extNames = [];
        for (const clause of stmt.heritageClauses ?? []) {
          if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
            for (const type of clause.types) {
              const tName = entityNameText(type.expression);
              if (tName) extNames.push(tName);
            }
          }
        }
        const properties = stmt.members.length;
        const line = lineOf(sf, stmt);
        const node = builder.addNode({
          id,
          name,
          type: 'interface',
          file,
          line,
          endLine: endLineOf(sf, stmt),
          metadata: { properties, extends: extNames },
        });
        if (node) {
          semanticNodes.set(id, node);
          registerTypeNode(node);
          counts.interfaces += 1;
          emitEdge({ source: fileId, target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, file, line });
        }
      } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        const id = `type:${file}:${name}`;
        const line = lineOf(sf, stmt);
        const node = builder.addNode({
          id,
          name,
          type: 'type_alias',
          file,
          line,
          endLine: endLineOf(sf, stmt),
        });
        if (node) {
          semanticNodes.set(id, node);
          registerTypeNode(node);
          counts.typeAliases += 1;
          emitEdge({ source: fileId, target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, file, line });
        }
      } else if (ts.isEnumDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        const id = `enum:${file}:${name}`;
        const line = lineOf(sf, stmt);
        const members = stmt.members
          .map((m) => (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : null))
          .filter(Boolean);
        const node = builder.addNode({
          id,
          name,
          type: 'enum',
          file,
          line,
          endLine: endLineOf(sf, stmt),
          metadata: { members },
        });
        if (node) {
          semanticNodes.set(id, node);
          registerTypeNode(node);
          counts.enums += 1;
          emitEdge({ source: fileId, target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, file, line });
        }
      } else if (ts.isVariableStatement(stmt)) {
        const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
        const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
        if (!isConst) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const name = decl.name.text;
          const line = lineOf(sf, decl);
          const library = detectSchemaLibrary(decl.initializer);
          if (library) {
            const id = `schema:${file}:${name}`;
            const node = builder.addNode({
              id,
              name,
              type: 'validation_schema',
              file,
              line,
              endLine: endLineOf(sf, decl),
              metadata: { library },
            });
            if (node) {
              semanticNodes.set(id, node);
              let list = schemaNodesByName.get(name);
              if (!list) schemaNodesByName.set(name, list = []);
              list.push(node);
              const sym = checker ? checker.getSymbolAtLocation(decl.name) : null;
              if (sym) schemaNodesBySymbol.set(sym, node);
              counts.schemas += 1;
              emitEdge({ source: fileId, target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, file, line });
              if (isExported) {
                emitEdge({ source: fileId, target: id, label: 'exports', provenance: PROVENANCE.EXTRACTED, file, line });
              }
            }
          } else if (
            isExported &&
            !isFunctionInitializer(decl.initializer) &&
            !isStoreOrContextInit(decl.initializer)
          ) {
            const id = `const:${file}:${name}`;
            const node = builder.addNode({
              id,
              name,
              type: 'exported_constant',
              file,
              line,
              endLine: endLineOf(sf, decl),
            });
            if (node) {
              semanticNodes.set(id, node);
              counts.constants += 1;
              emitEdge({ source: fileId, target: id, label: 'contains', provenance: PROVENANCE.EXTRACTED, file, line });
              emitEdge({ source: fileId, target: id, label: 'exports', provenance: PROVENANCE.EXTRACTED, file, line });
            }
          }
        }
      }
    }
  }

  const projectTypeTypes = new Set(['interface', 'type_alias', 'enum', 'class']);

  const resolveTypeTarget = (exprOrName) => {
    const target = resolveTargetNode(exprOrName, projectTypeTypes);
    if (target) return { node: target, provenance: PROVENANCE.RESOLVED };
    const name = entityNameText(exprOrName);
    if (!name) return null;
    const candidates = typeNodesByName.get(name) ?? [];
    if (candidates.length === 1) return { node: candidates[0], provenance: PROVENANCE.INFERRED };
    return null;
  };

  const emitTypeRefs = (sourceId, typeNode, label, file, line) => {
    if (!typeNode) return;
    const refs = [];
    collectTypeReferenceNames(typeNode, refs);
    const seen = new Set();
    for (const ref of refs) {
      const hit = resolveTypeTarget(ref);
      if (!hit || hit.node.id === sourceId || seen.has(hit.node.id)) continue;
      seen.add(hit.node.id);
      emitEdge({
        source: sourceId,
        target: hit.node.id,
        label,
        provenance: hit.provenance,
        file,
        line,
      });
    }
  };

  // Pass 2B: heritage, decorators, exports/reexports, types, instantiations, validations, callbacks.
  for (const sf of moduleFiles) {
    const file = relFile(sf);
    const fileId = `file:${file}`;

    // Top-level exports / re-exports
    for (const stmt of sf.statements) {
      const line = lineOf(sf, stmt);
      if (ts.isExportDeclaration(stmt)) {
        if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const targetFile = resolveLocalModule(sf, stmt.moduleSpecifier.text);
          if (targetFile) {
            const names =
              stmt.exportClause && ts.isNamedExports(stmt.exportClause)
                ? stmt.exportClause.elements.map((el) => el.name.text)
                : ['*'];
            emitEdge({
              source: fileId,
              target: `file:${targetFile}`,
              label: 'reexports',
              provenance: PROVENANCE.RESOLVED,
              file,
              line,
              metadata: { names },
            });
          }
        } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const target = resolveTargetNode(el.propertyName ?? el.name);
            if (target) {
              emitEdge({
                source: fileId,
                target: target.id,
                label: 'exports',
                provenance: PROVENANCE.RESOLVED,
                file,
                line,
              });
            }
          }
        }
      } else if (ts.isExportAssignment(stmt)) {
        const target = resolveTargetNode(stmt.expression);
        if (target) {
          emitEdge({
            source: fileId,
            target: target.id,
            label: 'exports',
            provenance: PROVENANCE.RESOLVED,
            file,
            line,
            metadata: { default: true },
          });
        }
      } else if (hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        if (
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isFunctionDeclaration(stmt)
        ) {
          const target = nodeForDeclaration(stmt);
          if (target) {
            emitEdge({
              source: fileId,
              target: target.id,
              label: 'exports',
              provenance: PROVENANCE.EXTRACTED,
              file,
              line,
              metadata: hasModifier(stmt, ts.SyntaxKind.DefaultKeyword) ? { default: true } : undefined,
            });
          }
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
            if (isFunctionInitializer(decl.initializer)) {
              const target = nodeForDeclaration(decl.initializer);
              if (target) {
                emitEdge({
                  source: fileId,
                  target: target.id,
                  label: 'exports',
                  provenance: PROVENANCE.EXTRACTED,
                  file,
                  line: lineOf(sf, decl),
                });
              }
            }
          }
        }
      }
    }

    const callerStack = [];
    const walk = (node) => {
      const declNode = isFunctionLike(node) ? nodeForDeclaration(node) : null;
      if (declNode) callerStack.push(declNode);
      const currentCaller = callerStack.at(-1)?.id ?? fileId;
      const line = lineOf(sf, node);

      // Class heritage & decorators
      if (ts.isClassLike(node)) {
        const clsNode = nodeForDeclaration(node);
        if (clsNode) {
          for (const dec of getNodeDecorators(node)) {
            const hit = ensureDecoratorNode(decoratorBaseExpr(dec), file, lineOf(sf, dec));
            if (hit?.node) {
              emitEdge({
                source: clsNode.id,
                target: hit.node.id,
                label: 'decorated_by',
                provenance: hit.provenance,
                file,
                line: lineOf(sf, dec),
              });
            }
          }
          for (const clause of node.heritageClauses ?? []) {
            const isExtends = clause.token === ts.SyntaxKind.ExtendsKeyword;
            const label = isExtends ? 'extends' : 'implements';
            for (const type of clause.types) {
              const resolved = resolveTargetNode(
                type.expression,
                new Set(isExtends ? ['class'] : ['interface', 'class']),
              );
              let target = resolved;
              let provenance = PROVENANCE.RESOLVED;
              if (!target) {
                const name = entityNameText(type.expression);
                if (name) {
                  const pool = isExtends
                    ? (classByName.get(name) ?? [])
                    : (typeNodesByName.get(name) ?? []).filter((n) => n.type === 'interface');
                  if (pool.length === 1) {
                    target = pool[0];
                    provenance = PROVENANCE.INFERRED;
                  }
                }
              }
              if (target) {
                emitEdge({
                  source: clsNode.id,
                  target: target.id,
                  label,
                  provenance,
                  file,
                  line: lineOf(sf, type),
                });
                if (isExtends && target.type === 'class') {
                  let bases = classBases.get(clsNode.id);
                  if (!bases) classBases.set(clsNode.id, bases = []);
                  bases.push(target);
                }
              }
            }
          }
        }
      }

      // Interface heritage
      if (ts.isInterfaceDeclaration(node) && node.name) {
        const ifaceNode = semanticNodes.get(`interface:${file}:${node.name.text}`);
        if (ifaceNode) {
          for (const clause of node.heritageClauses ?? []) {
            if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
            for (const type of clause.types) {
              const hit = resolveTypeTarget(type.expression);
              if (hit) {
                emitEdge({
                  source: ifaceNode.id,
                  target: hit.node.id,
                  label: 'extends',
                  provenance: hit.provenance,
                  file,
                  line: lineOf(sf, type),
                });
              }
            }
          }
        }
      }

      // Property declarations on classes/interfaces -> uses_type
      if (ts.isPropertyDeclaration(node) && node.type && node.parent && ts.isClassLike(node.parent)) {
        const owner = nodeForDeclaration(node.parent);
        if (owner) emitTypeRefs(owner.id, node.type, 'uses_type', file, line);
      } else if (ts.isPropertySignature(node) && node.type && node.parent && ts.isInterfaceDeclaration(node.parent) && node.parent.name) {
        const owner = semanticNodes.get(`interface:${file}:${node.parent.name.text}`);
        if (owner) emitTypeRefs(owner.id, node.type, 'uses_type', file, line);
      }

      // Type alias body -> uses_type
      if (ts.isTypeAliasDeclaration(node) && node.name && node.type) {
        const owner = semanticNodes.get(`type:${file}:${node.name.text}`);
        if (owner) emitTypeRefs(owner.id, node.type, 'uses_type', file, line);
      }

      // Method decorators & parameter/return types
      if (ts.isMethodDeclaration(node) && declNode) {
        for (const dec of getNodeDecorators(node)) {
          const hit = ensureDecoratorNode(decoratorBaseExpr(dec), file, lineOf(sf, dec));
          if (hit?.node) {
            emitEdge({
              source: declNode.id,
              target: hit.node.id,
              label: 'decorated_by',
              provenance: hit.provenance,
              file,
              line: lineOf(sf, dec),
            });
          }
        }
      }

      if (isFunctionLike(node) && declNode) {
        for (const param of node.parameters ?? []) {
          if (param.type) emitTypeRefs(declNode.id, param.type, 'accepts_type', file, lineOf(sf, param));
        }
        if (node.type) {
          emitTypeRefs(declNode.id, node.type, 'returns_type', file, lineOf(sf, node.type));
        }
      }

      // NewExpression -> instantiates
      if (ts.isNewExpression(node)) {
        const target = resolveTargetNode(node.expression, new Set(['class']));
        let resolvedTarget = target;
        let provenance = PROVENANCE.RESOLVED;
        if (!resolvedTarget && ts.isIdentifier(node.expression)) {
          const candidates = classByName.get(node.expression.text) ?? [];
          if (candidates.length === 1) {
            resolvedTarget = candidates[0];
            provenance = PROVENANCE.INFERRED;
          }
        }
        if (resolvedTarget && resolvedTarget.id !== currentCaller) {
          emitEdge({
            source: currentCaller,
            target: resolvedTarget.id,
            label: 'instantiates',
            provenance,
            file,
            line,
          });
        }
      }

      // CallExpression -> validates_with / invokes_callback
      if (ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression) && VALIDATE_METHODS.has(node.expression.name.text)) {
          const obj = node.expression.expression;
          const sym = resolveSymbol(obj);
          let schema = sym ? schemaNodesBySymbol.get(sym) : null;
          let provenance = PROVENANCE.RESOLVED;
          if (!schema && ts.isIdentifier(obj)) {
            const candidates = schemaNodesByName.get(obj.text) ?? [];
            if (candidates.length === 1) {
              schema = candidates[0];
              provenance = PROVENANCE.INFERRED;
            }
          }
          if (schema) {
            emitEdge({
              source: currentCaller,
              target: schema.id,
              label: 'validates_with',
              provenance,
              file,
              line,
              metadata: { method: node.expression.name.text },
            });
          }
        }

        // Higher-order callbacks passed as function identifier arguments
        for (const arg of node.arguments) {
          if (!ts.isIdentifier(arg) && !ts.isPropertyAccessExpression(arg)) continue;
          const cbTarget = resolveTargetNode(arg, new Set(['function']));
          if (cbTarget && cbTarget.id !== currentCaller) {
            emitEdge({
              source: currentCaller,
              target: cbTarget.id,
              label: 'invokes_callback',
              provenance: PROVENANCE.RESOLVED,
              file,
              line: lineOf(sf, arg),
            });
          } else if (!cbTarget && ts.isIdentifier(arg)) {
            const candidates = (functionByName.get(arg.text) ?? []).filter(
              (n) => clean(n.file) === file && n.id !== currentCaller,
            );
            if (candidates.length === 1) {
              emitEdge({
                source: currentCaller,
                target: candidates[0].id,
                label: 'invokes_callback',
                provenance: PROVENANCE.INFERRED,
                file,
                line: lineOf(sf, arg),
              });
            }
          }
        }
      }

      ts.forEachChild(node, walk);
      if (declNode) callerStack.pop();
    };
    walk(sf);
  }

  // Pass 2C: method overrides (after all class heritage links are collected).
  for (const sf of moduleFiles) {
    const file = relFile(sf);
    const visitOverrides = (node) => {
      if (ts.isMethodDeclaration(node) && node.parent && ts.isClassLike(node.parent)) {
        const clsNode = nodeForDeclaration(node.parent);
        const methodNode = nodeForDeclaration(node);
        if (clsNode && methodNode) {
          const explicitOverride = hasModifier(node, ts.SyntaxKind.OverrideKeyword);
          const bases = classBases.get(clsNode.id) ?? [];
          let matchedBaseMethod = null;
          const visited = new Set();
          const queue = [...bases];
          while (queue.length && !matchedBaseMethod) {
            const base = queue.shift();
            if (visited.has(base.id)) continue;
            visited.add(base.id);
            const baseMethod = classMethods.get(base.id)?.get(methodNode.name);
            if (baseMethod) {
              matchedBaseMethod = baseMethod;
              break;
            }
            for (const nextBase of classBases.get(base.id) ?? []) queue.push(nextBase);
          }
          if (matchedBaseMethod) {
            emitEdge({
              source: methodNode.id,
              target: matchedBaseMethod.id,
              label: 'overrides',
              provenance: explicitOverride ? PROVENANCE.RESOLVED : PROVENANCE.INFERRED,
              file,
              line: lineOf(sf, node),
            });
          } else if (explicitOverride && bases.length === 1) {
            emitEdge({
              source: methodNode.id,
              target: bases[0].id,
              label: 'overrides',
              provenance: PROVENANCE.INFERRED,
              file,
              line: lineOf(sf, node),
            });
          }
        }
      }
      ts.forEachChild(node, visitOverrides);
    };
    visitOverrides(sf);
  }
}

function analyzePython(input, graph, builder, counts, emitEdge, indexes) {
  const { classByName, functionByName } = indexes;
  const meta = graph._pythonMeta;
  const classes = [];
  const functions = [];
  const decoratorNames = (decorators) => (Array.isArray(decorators) ? decorators : [])
    .map((d) => (typeof d === 'string' ? d : d?.name))
    .filter((d) => typeof d === 'string' && d);

  // AN-04: _pythonMeta is a per-file map of AST-extracted classes/functions. Prefer it over a
  // line scan, which misreads decorators inside string literals and resolves names globally.
  const perFileEntries = meta && typeof meta === 'object' && !Array.isArray(meta)
    ? Object.entries(meta).filter(([, m]) => m && typeof m === 'object' && (Array.isArray(m.classes) || Array.isArray(m.functions)))
    : [];

  if (meta && (Array.isArray(meta.classes) || Array.isArray(meta.functions))) {
    for (const cls of meta.classes ?? []) classes.push({ ...cls, decorators: decoratorNames(cls.decorators) });
    for (const fn of meta.functions ?? []) functions.push({ ...fn, decorators: decoratorNames(fn.decorators) });
  } else if (perFileEntries.length) {
    for (const [file, m] of perFileEntries) {
      for (const cls of m.classes ?? []) classes.push({ ...cls, file: cls.file ?? file, decorators: decoratorNames(cls.decorators) });
      for (const fn of m.functions ?? []) functions.push({ ...fn, file: fn.file ?? file, decorators: decoratorNames(fn.decorators) });
    }
  } else {
    // Lightweight line-scan fallback ONLY when _pythonMeta is absent (no Python execution).
    for (const [file, source] of Object.entries(input)) {
      if (!PY_EXT_RE.test(file)) continue;
      const lines = source.split('\n');
      let pendingDecorators = [];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (trimmed.startsWith('@')) {
          const m = trimmed.match(/^@([A-Za-z_][\w.]*)/);
          if (m) pendingDecorators.push(m[1].split('.').at(-1));
          continue;
        }
        const clsMatch = trimmed.match(/^class\s+([A-Za-z_]\w*)(?:\(([^)]*)\))?\s*:/);
        if (clsMatch) {
          const name = clsMatch[1];
          const bases = (clsMatch[2] ?? '')
            .split(',')
            .map((s) => s.trim().split('[')[0].trim())
            .filter(Boolean);
          const isPydantic = bases.some((b) => b === 'BaseModel' || b.endsWith('.BaseModel'));
          classes.push({
            file,
            name,
            line: i + 1,
            bases,
            decorators: pendingDecorators,
            is_pydantic: isPydantic,
          });
          pendingDecorators = [];
          continue;
        }
        const fnMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
        if (fnMatch) {
          functions.push({
            file,
            name: fnMatch[1],
            line: i + 1,
            decorators: pendingDecorators,
          });
          pendingDecorators = [];
          continue;
        }
        pendingDecorators = [];
      }
    }
  }

  const pyClassId = (cls) => {
    if (cls.id && builder.hasNode(cls.id)) return cls.id;
    const file = clean(cls.file ?? '');
    const candidates = (classByName.get(cls.name) ?? []).filter((n) => clean(n.file) === file);
    return candidates[0]?.id ?? null;
  };

  const pyFnId = (fn) => {
    if (fn.id && builder.hasNode(fn.id)) return fn.id;
    const file = clean(fn.file ?? '');
    const candidates = (functionByName.get(fn.name) ?? []).filter((n) => clean(n.file) === file);
    return candidates[0]?.id ?? null;
  };

  const emitPyDecorators = (sourceId, decorators, file, line) => {
    if (!sourceId || !Array.isArray(decorators)) return;
    // AN-04: resolve a decorator to a definition in the SAME file, or in a file this file
    // imports that name from — never to an unrelated same-named definition in another file.
    const importedFilesFor = (name, prefix) => {
      const out = new Set();
      for (const imp of meta?.[file]?.imports ?? []) {
        const names = Array.isArray(imp.names) ? imp.names : [];
        for (const n of names) {
          const local = n.asname ?? n.name;
          const direct = local === name || n.name === name;
          const qualified = Boolean(prefix) && local === prefix;
          if (!(direct || qualified)) continue;
          // Per-name member module: a multi-name `from pkg import deco, other` must add
          // the MEMBER module (n.resolvedFile) for the matched name, not the entry-level
          // package, so a decorator defined in that member is a candidate. Mirror
          // backend-python.mjs's per-name resolvedFile ?? imp.resolvedFile.
          const resolved = n.resolvedFile ?? imp.resolvedFile;
          if (resolved) out.add(clean(resolved));
        }
      }
      return out;
    };
    for (const raw of decorators) {
      const dotted = (typeof raw === 'string' ? raw : String(raw?.name ?? '')).split('(')[0].trim();
      const name = dotted.split('.').at(-1)?.trim();
      if (!name) continue;
      const prefix = dotted.includes('.') ? dotted.split('.').slice(0, -1).join('.') : null;
      const candidates = [...(functionByName.get(name) ?? []), ...(classByName.get(name) ?? [])];
      const importedFiles = importedFilesFor(name, prefix);
      const target = candidates.find((n) => clean(n.file) === file)
        ?? candidates.find((n) => importedFiles.has(clean(n.file)));
      if (!target) continue;
      const decFile = clean(target.file);
      const decId = `decorator:${decFile}:${name}`;
      if (!builder.hasNode(decId)) {
        builder.addNode({
          id: decId,
          name,
          type: 'decorator',
          file: decFile,
          line: target.line,
          metadata: { targetId: target.id },
        });
        counts.decorators += 1;
        emitEdge({
          source: `file:${decFile}`,
          target: decId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          file: decFile,
          line: target.line,
        });
      }
      emitEdge({
        source: sourceId,
        target: decId,
        label: 'decorated_by',
        provenance: PROVENANCE.INFERRED,
        file,
        line,
      });
    }
  };

  for (const cls of classes) {
    const file = clean(cls.file ?? '');
    const classId = pyClassId(cls);
    const bases = Array.isArray(cls.bases) ? cls.bases : [];
    const isPydantic =
      Boolean(cls.is_pydantic) ||
      bases.some((b) => String(b) === 'BaseModel' || String(b).endsWith('.BaseModel'));

    if (isPydantic && file && cls.name) {
      const schemaId = `schema:${file}:${cls.name}`;
      const node = builder.addNode({
        id: schemaId,
        name: cls.name,
        type: 'validation_schema',
        file,
        line: cls.line,
        metadata: { library: 'pydantic' },
      });
      if (node) {
        counts.schemas += 1;
        emitEdge({
          source: `file:${file}`,
          target: schemaId,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          file,
          line: cls.line,
        });
      }
    }

    if (classId) {
      for (const rawBase of bases) {
        const baseName = String(rawBase).split('[').at(0).split('.').at(-1).trim();
        if (!baseName) continue;
        const candidates = classByName.get(baseName) ?? [];
        const baseNode = candidates.find((c) => clean(c.file) === file) ?? (candidates.length === 1 ? candidates[0] : null);
        if (baseNode && baseNode.id !== classId) {
          emitEdge({
            source: classId,
            target: baseNode.id,
            label: 'extends',
            provenance: candidates.length === 1 ? PROVENANCE.RESOLVED : PROVENANCE.INFERRED,
            file,
            line: cls.line,
          });
        }
      }
      emitPyDecorators(classId, cls.decorators, file, cls.line);
    }
  }

  for (const fn of functions) {
    const file = clean(fn.file ?? '');
    const fnId = pyFnId(fn);
    if (fnId) emitPyDecorators(fnId, fn.decorators, file, fn.line);
  }
}
