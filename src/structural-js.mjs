import path from 'node:path';
import ts from 'typescript';
import { mergeEdge } from './schema.mjs';

const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_TO_TS = new Map([
  ['.js', ['.ts', '.tsx']],
  ['.jsx', ['.tsx']],
  ['.cjs', ['.cts']],
  ['.mjs', ['.mts']],
]);

const FUNCTION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'generator_function',
  'arrow_function',
  'method_definition',
]);

const CLASS_TYPES = new Set(['class_declaration', 'class']);

const BLOCK_SCOPES = new Set([
  'statement_block',
  'catch_clause',
  'for_statement',
  'for_in_statement',
  'switch_body',
  'internal_module',
]);

const WRAPPERS = new Set([
  'parenthesized_expression',
  'await_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
  'instantiation_expression',
  'type_assertion',
]);

function unwrapExpr(node) {
  let cur = node;
  while (cur && WRAPPERS.has(cur.type)) {
    cur = cur.childForFieldName('expression') ?? cur.namedChild(cur.namedChildCount - 1) ?? null;
  }
  return cur;
}

function unquote(node) {
  if (!node) return null;
  if (node.type === 'string' || node.type === 'template_string') {
    for (let i = 0; i < node.namedChildCount; i++) {
      if (node.namedChild(i).type === 'template_substitution') return null;
    }
    const txt = node.text;
    if (txt.length >= 2 && (txt[0] === "'" || txt[0] === '"' || txt[0] === '`')) {
      return txt.slice(1, -1);
    }
  }
  return null;
}

// Dotted text of a member-access object made only of identifiers (`res`,
// `Foo.prototype`, `module.exports`); null for anything opaque (calls, etc.).
function memberObjectText(node) {
  if (!node) return null;
  if (node.type === 'identifier') return node.text;
  if (node.type === 'this') return 'this';
  if (node.type === 'member_expression') {
    const object = memberObjectText(unwrapExpr(node.childForFieldName('object')));
    const property = node.childForFieldName('property')?.text;
    return object && property ? `${object}.${property}` : null;
  }
  return null;
}

// The object a member-assigned function's `this` denotes at call time:
// `res.send = function () { this.json(); }` dispatches on `res`. Prototype chains
// keep their full text (`Foo.prototype`). Arrows inherit `this` lexically instead.
function assignedThisObject(node) {
  if (node.type === 'arrow_function') return null;
  let parent = node.parent;
  while (parent && WRAPPERS.has(parent.type)) parent = parent.parent;
  if (parent?.type !== 'assignment_expression') return null;
  const right = unwrapExpr(parent.childForFieldName('right'));
  // Tree-sitter Node wrappers are not reference-stable; compare by source position.
  if (!right || right.startIndex !== node.startIndex || right.endIndex !== node.endIndex) return null;
  const left = unwrapExpr(parent.childForFieldName('left'));
  if (left?.type !== 'member_expression') return null;
  const object = memberObjectText(unwrapExpr(left.childForFieldName('object')));
  const member = left.childForFieldName('property')?.text;
  return object && member ? { name: object, line: parent.startPosition.row + 1 } : null;
}

function enclosingDeclarationInfo(node) {
  let name = node.childForFieldName('name')?.text ?? null;
  let line = node.startPosition.row + 1;
  let className = null;

  if (node.type === 'method_definition') {
    let cur = node.parent;
    while (cur && !CLASS_TYPES.has(cur.type)) cur = cur.parent;
    className = cur?.childForFieldName('name')?.text ?? null;
    const nameNode = node.childForFieldName('name');
    name = nameNode?.text ?? name;
    return name ? { name, line, className } : null;
  }

  if (node.type === 'arrow_function' || node.type === 'function_expression' || node.type === 'generator_function') {
    if (node.parent?.type === 'variable_declarator') {
      const id = node.parent.childForFieldName('name');
      if (id?.type === 'identifier') {
        name = id.text;
        line = node.parent.startPosition.row + 1;
      }
    } else if (node.parent?.type === 'assignment_expression') {
      const left = node.parent.childForFieldName('left')?.text;
      if (left) {
        name = left.split('.').at(-1);
        line = node.parent.startPosition.row + 1;
      }
    } else if (!name && node.parent?.type === 'export_statement') {
      name = 'default';
      line = node.parent.startPosition.row + 1;
    }
  }

  return name ? { name, line, className } : null;
}

function collectPatternIdentifiers(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') {
    out.push(pattern.text);
    return out;
  }
  if (pattern.type === 'pair_pattern') {
    collectPatternIdentifiers(pattern.childForFieldName('value'), out);
    return out;
  }
  if (pattern.type === 'assignment_pattern') {
    collectPatternIdentifiers(pattern.childForFieldName('left'), out);
    return out;
  }
  if (pattern.type === 'rest_pattern') {
    for (let i = 0; i < pattern.namedChildCount; i++) collectPatternIdentifiers(pattern.namedChild(i), out);
    return out;
  }
  if (pattern.type === 'required_parameter' || pattern.type === 'optional_parameter') {
    collectPatternIdentifiers(pattern.childForFieldName('pattern') ?? pattern.namedChild(0), out);
    return out;
  }
  for (let i = 0; i < pattern.namedChildCount; i++) {
    collectPatternIdentifiers(pattern.namedChild(i), out);
  }
  return out;
}

/**
 * Single-pass Tree-sitter JavaScript/TypeScript/JSX/TSX structural extractor.
 * Captures lexical bindings, exports, re-exports, class inheritance, constructors,
 * call sites, and React JSX component references without requiring a TS Program.
 */
export function extractJsStructural(file, source, rootNode, _language) {
  const imports = [];
  const exportsMap = Object.create(null);
  const reexports = [];
  const classes = [];
  const callSites = [];
  const jsxCalls = [];
  const objectMembers = []; // member-function assignments: { object, member, line }
  const topLevelDecls = Object.create(null); // localName -> { kind, line }
  let cjsSurface = false; // file assigns module.exports / exports.* (a CJS export surface)

  const isTypeOnlyImport = (stmt) => /^\s*import\s+type\b/.test(stmt.text);
  const isTypeOnlyExport = (stmt) => /^\s*export\s+type\b/.test(stmt.text);

  // Extract top-level imports, exports, re-exports, classes, and declaration map
  const extractRequireBindings = (pat, modSource, line, targetBindings) => {
    if (!pat) return;
    if (pat.type === 'identifier') {
      targetBindings.push({ local: pat.text, imported: '*', source: modSource, line, cjs: true });
      return;
    }
    if (pat.type === 'object_pattern') {
      for (let i = 0; i < pat.namedChildCount; i++) {
        const ch = pat.namedChild(i);
        if (ch.type === 'shorthand_property_identifier_pattern') {
          targetBindings.push({ local: ch.text, imported: ch.text, source: modSource, line, cjs: true });
        } else if (ch.type === 'pair_pattern') {
          const k = ch.childForFieldName('key')?.text;
          const v = ch.childForFieldName('value');
          if (k && v?.type === 'identifier') {
            targetBindings.push({ local: v.text, imported: k, source: modSource, line, cjs: true });
          }
        }
      }
    }
  };

  for (let i = 0; i < rootNode.namedChildCount; i++) {
    const stmt = rootNode.namedChild(i);
    const line = stmt.startPosition.row + 1;

    if (stmt.type === 'import_statement') {
      const modNode = stmt.childForFieldName('source');
      const modSource = unquote(modNode);
      if (!modSource) continue;
      const typeOnly = isTypeOnlyImport(stmt);
      const clause = stmt.namedChildren?.find((c) => c.type === 'import_clause');
      if (!clause) continue;
      for (let j = 0; j < clause.namedChildCount; j++) {
        const item = clause.namedChild(j);
        if (item.type === 'identifier') {
          imports.push({ local: item.text, imported: 'default', source: modSource, line, isTypeOnly: typeOnly });
        } else if (item.type === 'namespace_import') {
          const id = item.namedChild(0);
          if (id?.type === 'identifier') {
            imports.push({ local: id.text, imported: '*', source: modSource, line, isTypeOnly: typeOnly });
          }
        } else if (item.type === 'named_imports') {
          for (let k = 0; k < item.namedChildCount; k++) {
            const spec = item.namedChild(k);
            if (spec.type !== 'import_specifier') continue;
            const specTypeOnly = typeOnly || /^\s*type\b/.test(spec.text);
            const orig = spec.childForFieldName('name')?.text ?? spec.namedChild(0)?.text;
            const alias = spec.childForFieldName('alias')?.text ?? (spec.namedChildCount > 1 ? spec.namedChild(1)?.text : null);
            const local = alias ?? orig;
            if (local && orig) {
              imports.push({ local, imported: orig, source: modSource, line, isTypeOnly: specTypeOnly });
            }
          }
        }
      }
      continue;
    }

    if (stmt.type === 'function_declaration' || stmt.type === 'generator_function_declaration') {
      const nm = stmt.childForFieldName('name')?.text;
      if (nm) topLevelDecls[nm] = { kind: 'function', line };
    } else if (stmt.type === 'class_declaration') {
      const nm = stmt.childForFieldName('name')?.text;
      if (nm) topLevelDecls[nm] = { kind: 'class', line };
    } else if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
      for (let j = 0; j < stmt.namedChildCount; j++) {
        const decl = stmt.namedChild(j);
        if (decl.type !== 'variable_declarator') continue;
        const id = decl.childForFieldName('name');
        const init = unwrapExpr(decl.childForFieldName('value'));
        if (id?.type === 'identifier' && init) {
          if (init.type === 'arrow_function' || init.type === 'function_expression' || init.type === 'generator_function') {
            topLevelDecls[id.text] = { kind: 'function', line: decl.startPosition.row + 1 };
          } else {
            topLevelDecls[id.text] = { kind: 'var', line: decl.startPosition.row + 1 };
          }
        }
      }
    }

    if (stmt.type === 'export_statement') {
      const typeOnly = isTypeOnlyExport(stmt);
      const srcNode = stmt.childForFieldName('source');
      const modSource = unquote(srcNode);
      const isDefault = stmt.children?.some((c) => c.type === 'default') || /^\s*export\s+default\b/.test(stmt.text);

      if (modSource) {
        if (typeOnly) continue;
        const nsExp = stmt.namedChildren?.find((c) => c.type === 'namespace_export');
        const clause = stmt.namedChildren?.find((c) => c.type === 'export_clause');
        if (nsExp) {
          const alias = nsExp.namedChild(0)?.text;
          if (alias) reexports.push({ source: modSource, nsAlias: alias, items: '*', line });
        } else if (clause) {
          const items = [];
          for (let k = 0; k < clause.namedChildCount; k++) {
            const spec = clause.namedChild(k);
            if (spec.type !== 'export_specifier' || /^\s*type\b/.test(spec.text)) continue;
            const orig = spec.childForFieldName('name')?.text ?? spec.namedChild(0)?.text;
            const alias = spec.childForFieldName('alias')?.text ?? (spec.namedChildCount > 1 ? spec.namedChild(1)?.text : null);
            if (orig) items.push({ imported: orig, exported: alias ?? orig });
          }
          if (items.length) reexports.push({ source: modSource, items, line });
        } else {
          reexports.push({ source: modSource, items: '*', line });
        }
        continue;
      }

      if (typeOnly) continue;

      if (isDefault) {
        const decl = stmt.childForFieldName('declaration') ?? stmt.childForFieldName('value') ?? stmt.namedChild(0);
        const unwrapped = unwrapExpr(decl);
        if (unwrapped?.type === 'function_declaration' || unwrapped?.type === 'class_declaration') {
          const nm = unwrapped.childForFieldName('name')?.text ?? 'default';
          const declLine = unwrapped.startPosition.row + 1;
          topLevelDecls[nm] = { kind: unwrapped.type === 'class_declaration' ? 'class' : 'function', line: declLine };
          exportsMap.default = { localName: nm, kind: topLevelDecls[nm].kind, line: declLine };
        } else if (unwrapped?.type === 'arrow_function' || unwrapped?.type === 'function_expression' || unwrapped?.type === 'generator_function') {
          exportsMap.default = { localName: 'default', kind: 'function', line };
        } else if (unwrapped?.type === 'identifier') {
          const ref = topLevelDecls[unwrapped.text];
          exportsMap.default = { localName: unwrapped.text, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
        }
        continue;
      }

      const decl = stmt.childForFieldName('declaration') ?? stmt.namedChild(0);
      if (decl?.type === 'function_declaration' || decl?.type === 'generator_function_declaration') {
        const nm = decl.childForFieldName('name')?.text;
        const declLine = decl.startPosition.row + 1;
        if (nm) {
          topLevelDecls[nm] = { kind: 'function', line: declLine };
          exportsMap[nm] = { localName: nm, kind: 'function', line: declLine };
        }
      } else if (decl?.type === 'class_declaration') {
        const nm = decl.childForFieldName('name')?.text;
        const declLine = decl.startPosition.row + 1;
        if (nm) {
          topLevelDecls[nm] = { kind: 'class', line: declLine };
          exportsMap[nm] = { localName: nm, kind: 'class', line: declLine };
        }
      } else if (decl?.type === 'lexical_declaration' || decl?.type === 'variable_declaration') {
        for (let j = 0; j < decl.namedChildCount; j++) {
          const vd = decl.namedChild(j);
          if (vd.type !== 'variable_declarator') continue;
          const nm = vd.childForFieldName('name')?.text;
          const init = unwrapExpr(vd.childForFieldName('value'));
          const vdLine = vd.startPosition.row + 1;
          if (!nm) continue;
          const kind = (init?.type === 'arrow_function' || init?.type === 'function_expression' || init?.type === 'generator_function')
            ? 'function'
            : (init?.type === 'class' ? 'class' : 'var');
          topLevelDecls[nm] = { kind, line: vdLine };
          if (kind === 'var' && init?.type === 'identifier') {
            exportsMap[nm] = { localName: init.text, kind: 'var', line: vdLine };
          } else {
            exportsMap[nm] = { localName: nm, kind, line: vdLine };
          }
        }
      } else if (stmt.namedChildren?.some((c) => c.type === 'export_clause')) {
        const clause = stmt.namedChildren.find((c) => c.type === 'export_clause');
        for (let k = 0; k < clause.namedChildCount; k++) {
          const spec = clause.namedChild(k);
          if (spec.type !== 'export_specifier' || /^\s*type\b/.test(spec.text)) continue;
          const orig = spec.childForFieldName('name')?.text ?? spec.namedChild(0)?.text;
          const alias = spec.childForFieldName('alias')?.text ?? (spec.namedChildCount > 1 ? spec.namedChild(1)?.text : null);
          if (orig) {
            const ref = topLevelDecls[orig];
            exportsMap[alias ?? orig] = { localName: orig, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
          }
        }
      }
    }

    // CJS module.exports = ... / exports.foo = ...
    if (stmt.type === 'expression_statement') {
      const expr = stmt.namedChild(0);
      if (expr?.type === 'assignment_expression') {
        const left = expr.childForFieldName('left');
        const right = unwrapExpr(expr.childForFieldName('right'));
        if (left?.type === 'member_expression') {
          const obj = left.childForFieldName('object')?.text;
          const prop = left.childForFieldName('property')?.text;
          if (obj === 'module' && prop === 'exports' && right) {
            cjsSurface = true;
            if (right.type === 'call_expression' && right.childForFieldName('function')?.text === 'require') {
              const reqMod = unquote(right.childForFieldName('arguments')?.namedChild(0));
              if (reqMod) reexports.push({ source: reqMod, items: '*', line });
            } else if (right.type === 'identifier') {
              const ref = topLevelDecls[right.text];
              exportsMap.default = { localName: right.text, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
            } else if (right.type === 'function_expression' || right.type === 'arrow_function' || right.type === 'generator_function') {
              // The syntax extractor names this declaration by the assignment's
              // last segment: `module.exports = function impl(){}` -> node `exports`.
              exportsMap.default = { localName: 'exports', kind: 'function', line: right.startPosition.row + 1 };
            } else if (right.type === 'object') {
              for (let k = 0; k < right.namedChildCount; k++) {
                const pair = right.namedChild(k);
                if (pair.type === 'shorthand_property_identifier') {
                  const ref = topLevelDecls[pair.text];
                  exportsMap[pair.text] = { localName: pair.text, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
                } else if (pair.type === 'pair') {
                  const keyNode = pair.childForFieldName('key');
                  const keyName = keyNode?.type === 'string' ? unquote(keyNode) : keyNode?.text;
                  const val = unwrapExpr(pair.childForFieldName('value'));
                  if (keyName && val?.type === 'identifier') {
                    const ref = topLevelDecls[val.text];
                    exportsMap[keyName] = { localName: val.text, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
                  } else if (keyName && (val?.type === 'function_expression' || val?.type === 'arrow_function' || val?.type === 'generator_function')) {
                    // Inline function value: an exported function the syntax
                    // extractor does not emit a declaration node for. Mark it so
                    // the resolver can materialize the symbol at the pair's line.
                    exportsMap[keyName] = {
                      localName: keyName, kind: 'function',
                      line: pair.startPosition.row + 1, endLine: val.endPosition.row + 1, inline: true,
                    };
                  }
                } else if (pair.type === 'method_definition') {
                  const mName = pair.childForFieldName('name')?.text;
                  if (mName) exportsMap[mName] = { localName: mName, kind: 'function', line: pair.startPosition.row + 1 };
                }
              }
            }
          } else if (obj === 'exports' && prop && right) {
            cjsSurface = true;
            if (right.type === 'identifier') {
              const ref = topLevelDecls[right.text];
              exportsMap[prop] = { localName: right.text, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
            } else if (right.type === 'function_expression' || right.type === 'arrow_function' || right.type === 'generator_function') {
              exportsMap[prop] = { localName: `exports.${prop}`, kind: 'function', line: right.startPosition.row + 1 };
            }
          } else if (obj === 'module.exports' && prop && right) {
            // `module.exports.foo = impl` / `module.exports.bar = function(){}`
            cjsSurface = true;
            if (right.type === 'identifier') {
              const ref = topLevelDecls[right.text];
              exportsMap[prop] = { localName: right.text, kind: ref?.kind ?? 'var', line: ref?.line ?? line };
            } else if (right.type === 'function_expression' || right.type === 'arrow_function' || right.type === 'generator_function') {
              exportsMap[prop] = { localName: `module.exports.${prop}`, kind: 'function', line: right.startPosition.row + 1 };
            }
          }
        }
      }
    }
  }

  // Build lexical scope tree + call sites with write tracking
  const makeScope = (parent, execution, thisClass = null, thisObject = null) => ({
    parent,
    execution: execution ?? null,
    thisClass: thisClass ?? parent?.thisClass ?? null,
    thisObject,
    bindings: new Map(), // name -> { kind, ... , initializedAt, writes: [] }
  });
  const rootScope = makeScope(null, null, null);
  rootScope.execution = rootScope;

  const lookupBinding = (scope, name, at, member = null) => {
    for (let cur = scope; cur; cur = cur.parent) {
      if (!cur.bindings.has(name)) continue;
      const b = cur.bindings.get(name);
      if (!b) return null; // shadowed parameter / local pattern
      if (cur === scope.execution && b.initializedAt > at) continue;
      const mutated = b.writes?.some((w) =>
        (w.scope !== cur.execution || w.end <= at) &&
        (!member || !w.member || w.member === member),
      );
      if (mutated) return null;
      return b;
    }
    return null;
  };

  // True when `name` is bound (even to a shadowing null parameter/local) in any
  // enclosing scope. Distinguishes a shadowed name from a genuinely unbound one
  // so the hoisted top-level fallback never fabricates an edge past a shadow.
  const isBoundInScope = (scope, name) => {
    for (let cur = scope; cur; cur = cur.parent) {
      if (cur.bindings.has(name)) return true;
    }
    return false;
  };

  for (const imp of imports) {
    if (imp.isTypeOnly) continue;
    rootScope.bindings.set(imp.local, {
      kind: imp.imported === '*' ? 'namespace' : 'import',
      source: imp.source,
      imported: imp.imported,
      initializedAt: 0,
      writes: [],
    });
  }

  const recordWrite = (scope, name, end, member = null) => {
    for (let cur = scope; cur; cur = cur.parent) {
      if (!cur.bindings.has(name)) continue;
      const b = cur.bindings.get(name);
      if (b) b.writes.push({ end, scope: cur.execution, member });
      return;
    }
  };

  const callerStack = [];
  const collectScopePass = (node, scope) => {
    if (!node) return;

    if (node.type === 'class_declaration' || node.type === 'class') {
      const clsName = node.childForFieldName('name')?.text ?? null;
      const clsLine = node.startPosition.row + 1;
      let extendsName = null;
      const implementsNames = [];
      const heritage = node.namedChildren?.find((c) => c.type === 'class_heritage');
      if (heritage) {
        for (let i = 0; i < heritage.namedChildCount; i++) {
          const ch = heritage.namedChild(i);
          if (ch.type === 'extends_clause') {
            extendsName = ch.namedChild(0)?.text ?? null;
          } else if (ch.type === 'implements_clause') {
            for (let j = 0; j < ch.namedChildCount; j++) implementsNames.push(ch.namedChild(j).text);
          } else if (!extendsName && (ch.type === 'identifier' || ch.type === 'member_expression')) {
            extendsName = ch.text;
          }
        }
      }
      const methods = [];
      const body = node.childForFieldName('body');
      if (body) {
        for (let i = 0; i < body.namedChildCount; i++) {
          const m = body.namedChild(i);
          if (m.type === 'method_definition') {
            const mName = m.childForFieldName('name')?.text;
            const isStatic = m.children?.some((c) => c.type === 'static') || /^\s*static\b/.test(m.text);
            if (mName) methods.push({ name: mName, line: m.startPosition.row + 1, isStatic });
          }
        }
      }
      if (clsName) {
        classes.push({ name: clsName, line: clsLine, extendsName, implementsNames, methods });
        scope.bindings.set(clsName, { kind: 'class', name: clsName, line: clsLine, initializedAt: node.startIndex, writes: [] });
      }
      const clsScope = makeScope(scope, scope.execution, { name: clsName, line: clsLine, methods });
      if (body) collectScopePass(body, clsScope);
      return;
    }

    if (FUNCTION_TYPES.has(node.type)) {
      const info = enclosingDeclarationInfo(node);
      if (info && (node.type === 'function_declaration' || node.type === 'generator_function_declaration')) {
        scope.bindings.set(info.name, { kind: 'local', name: info.name, line: info.line, initializedAt: 0, writes: [] });
      }
      const thisClass = node.type === 'arrow_function'
        ? scope.thisClass
        : (node.type === 'method_definition' ? scope.thisClass : null);
      const thisObject = node.type === 'arrow_function'
        ? scope.thisObject
        : (node.type === 'method_definition' ? null : assignedThisObject(node));
      const fnScope = makeScope(scope, null, thisClass, thisObject);
      fnScope.execution = fnScope;
      if (info && (node.type === 'function_expression' || node.type === 'generator_function') && node.childForFieldName('name')) {
        fnScope.bindings.set(node.childForFieldName('name').text, {
          kind: 'local',
          name: info.name,
          line: info.line,
          initializedAt: 0,
          writes: [],
        });
      }
      const params = node.childForFieldName('parameters') ?? node.childForFieldName('parameter');
      for (const pName of collectPatternIdentifiers(params)) {
        fnScope.bindings.set(pName, null);
      }
      if (info) callerStack.push(info);
      const body = node.childForFieldName('body');
      if (body) collectScopePass(body, fnScope);
      if (info) callerStack.pop();
      return;
    }

    if (BLOCK_SCOPES.has(node.type)) {
      const blkScope = makeScope(scope, scope.execution, scope.thisClass, scope.thisObject);
      if (node.type === 'catch_clause') {
        const param = node.childForFieldName('parameter');
        for (const pName of collectPatternIdentifiers(param)) blkScope.bindings.set(pName, null);
      }
      for (let i = 0; i < node.namedChildCount; i++) collectScopePass(node.namedChild(i), blkScope);
      return;
    }

    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
      const isVar = node.type === 'variable_declaration';
      const targetScope = isVar ? scope.execution : scope;
      for (let i = 0; i < node.namedChildCount; i++) {
        const vd = node.namedChild(i);
        if (vd.type !== 'variable_declarator') continue;
        const nameNode = vd.childForFieldName('name');
        const valNode = unwrapExpr(vd.childForFieldName('value'));
        const initAt = vd.endIndex;
        if (nameNode?.type === 'identifier' && valNode) {
          if (FUNCTION_TYPES.has(valNode.type)) {
            targetScope.bindings.set(nameNode.text, {
              kind: 'local',
              name: nameNode.text,
              line: vd.startPosition.row + 1,
              initializedAt: initAt,
              writes: [],
            });
          } else if (
            valNode.type === 'call_expression' &&
            valNode.childForFieldName('function')?.text === 'require' &&
            !lookupBinding(scope, 'require', valNode.startIndex)
          ) {
            const modStr = unquote(valNode.childForFieldName('arguments')?.namedChild(0));
            if (modStr) {
              targetScope.bindings.set(nameNode.text, { kind: 'namespace', source: modStr, imported: '*', cjs: true, initializedAt: initAt, writes: [] });
              imports.push({ local: nameNode.text, imported: '*', source: modStr, line: vd.startPosition.row + 1, isTypeOnly: false, cjs: true });
            } else {
              targetScope.bindings.set(nameNode.text, null);
            }
          } else if (
            valNode.type === 'call_expression' &&
            valNode.childForFieldName('function')?.text === 'import'
          ) {
            // Dynamic import namespace: `const ns = await import('./mod')` then `ns.member()`.
            const modStr = unquote(valNode.childForFieldName('arguments')?.namedChild(0));
            if (modStr) {
              targetScope.bindings.set(nameNode.text, { kind: 'namespace', source: modStr, imported: '*', dynamic: true, initializedAt: initAt, writes: [] });
              imports.push({ local: nameNode.text, imported: '*', source: modStr, line: vd.startPosition.row + 1, isTypeOnly: false, dynamic: true });
            } else {
              targetScope.bindings.set(nameNode.text, null);
            }
          } else if (
            valNode.type === 'member_expression' &&
            unwrapExpr(valNode.childForFieldName('object'))?.type === 'call_expression' &&
            unwrapExpr(valNode.childForFieldName('object')).childForFieldName('function')?.text === 'require'
          ) {
            const reqCall = unwrapExpr(valNode.childForFieldName('object'));
            const modStr = unquote(reqCall.childForFieldName('arguments')?.namedChild(0));
            const mem = valNode.childForFieldName('property')?.text;
            if (modStr && mem) {
              targetScope.bindings.set(nameNode.text, { kind: 'import', source: modStr, imported: mem, initializedAt: initAt, writes: [] });
              imports.push({ local: nameNode.text, imported: mem, source: modStr, line: vd.startPosition.row + 1, isTypeOnly: false, cjs: true });
            } else {
              targetScope.bindings.set(nameNode.text, null);
            }
          } else if (valNode.type === 'new_expression') {
            const clsId = unwrapExpr(valNode.childForFieldName('constructor') ?? valNode.namedChild(0));
            const clsName = clsId?.type === 'identifier' ? clsId.text : null;
            if (clsName) {
              targetScope.bindings.set(nameNode.text, { kind: 'instance', className: clsName, initializedAt: initAt, writes: [] });
            } else {
              targetScope.bindings.set(nameNode.text, null);
            }
          } else {
            targetScope.bindings.set(nameNode.text, null);
          }
        } else if (nameNode?.type === 'object_pattern' && valNode?.type === 'call_expression' && valNode.childForFieldName('function')?.text === 'require') {
          const modStr = unquote(valNode.childForFieldName('arguments')?.namedChild(0));
          const extracted = [];
          if (modStr) extractRequireBindings(nameNode, modStr, vd.startPosition.row + 1, extracted);
          for (const b of extracted) {
            targetScope.bindings.set(b.local, { kind: 'import', source: b.source, imported: b.imported, initializedAt: initAt, writes: [] });
            imports.push({ ...b, isTypeOnly: false });
          }
        } else {
          for (const idName of collectPatternIdentifiers(nameNode)) {
            targetScope.bindings.set(idName, null);
          }
        }
        if (valNode) collectScopePass(vd.childForFieldName('value'), scope);
      }
      return;
    }

    if (node.type === 'assignment_expression' || node.type === 'augmented_assignment_expression') {
      const left = unwrapExpr(node.childForFieldName('left'));
      if (left?.type === 'identifier') recordWrite(scope, left.text, node.endIndex);
      else if (left?.type === 'member_expression' && unwrapExpr(left.childForFieldName('object'))?.type === 'identifier') {
        recordWrite(scope, unwrapExpr(left.childForFieldName('object')).text, node.endIndex, left.childForFieldName('property')?.text ?? null);
      }
      // Record the member-function assignment surface so a same-file `this.member`
      // call inside it can dispatch back to the object's own members (prototype style).
      if (node.type === 'assignment_expression' && left?.type === 'member_expression') {
        const right = unwrapExpr(node.childForFieldName('right'));
        if (right && FUNCTION_TYPES.has(right.type)) {
          const object = memberObjectText(unwrapExpr(left.childForFieldName('object')));
          const member = left.childForFieldName('property')?.text;
          if (object && member) objectMembers.push({ object, member, line: node.startPosition.row + 1 });
        }
      }
    } else if (node.type === 'update_expression') {
      const arg = unwrapExpr(node.childForFieldName('argument'));
      if (arg?.type === 'identifier') recordWrite(scope, arg.text, node.endIndex);
    }

    // Record resolved structural calls when inside a function/method caller
    if (node.type === 'call_expression' && callerStack.length) {
      const caller = callerStack[callerStack.length - 1];
      const callee = unwrapExpr(node.childForFieldName('function'));
      const callLine = node.startPosition.row + 1;
      if (callee?.type === 'identifier') {
        const b = lookupBinding(scope, callee.text, callee.startIndex);
        if (b?.kind === 'local') {
          callSites.push({
            callerName: caller.name,
            callerLine: caller.line,
            callerClassName: caller.className,
            callLine,
            kind: 'local',
            targetName: b.name,
            targetLine: b.line,
          });
        } else if (b?.kind === 'import') {
          callSites.push({
            callerName: caller.name,
            callerLine: caller.line,
            callerClassName: caller.className,
            callLine,
            kind: 'import',
            source: b.source,
            imported: b.imported,
          });
        } else if (b?.kind === 'namespace' && b.cjs) {
          // `const lib = require('./lib'); lib()` calls the module's default
          // export (module.exports itself). ESM namespaces are not callable.
          callSites.push({
            callerName: caller.name,
            callerLine: caller.line,
            callerClassName: caller.className,
            callLine,
            kind: 'import',
            source: b.source,
            imported: 'default',
          });
        } else if (!b && !isBoundInScope(scope, callee.text) && topLevelDecls[callee.text]?.kind === 'function') {
          // Hoisted top-level function declaration not shadowed
          callSites.push({
            callerName: caller.name,
            callerLine: caller.line,
            callerClassName: caller.className,
            callLine,
            kind: 'local',
            targetName: callee.text,
            targetLine: topLevelDecls[callee.text].line,
          });
        }
      } else if (callee?.type === 'member_expression') {
        const obj = unwrapExpr(callee.childForFieldName('object'));
        const prop = callee.childForFieldName('property')?.text;
        if (obj?.type === 'this' && prop && scope.thisClass) {
          callSites.push({
            callerName: caller.name,
            callerLine: caller.line,
            callerClassName: caller.className,
            callLine,
            kind: 'thisMethod',
            className: scope.thisClass.name,
            memberName: prop,
          });
        } else if (obj?.type === 'this' && prop && scope.thisObject) {
          callSites.push({
            callerName: caller.name,
            callerLine: caller.line,
            callerClassName: caller.className,
            callLine,
            kind: 'thisObjectMethod',
            objectName: scope.thisObject.name,
            memberName: prop,
          });
        } else if (obj?.type === 'identifier' && prop) {
          const b = lookupBinding(scope, obj.text, obj.startIndex, prop);
          if (b?.kind === 'namespace') {
            callSites.push({
              callerName: caller.name,
              callerLine: caller.line,
              callerClassName: caller.className,
              callLine,
              kind: 'import',
              source: b.source,
              imported: prop,
            });
          } else if (b?.kind === 'instance') {
            callSites.push({
              callerName: caller.name,
              callerLine: caller.line,
              callerClassName: caller.className,
              callLine,
              kind: 'newMethod',
              className: b.className,
              memberName: prop,
            });
          } else if (b?.kind === 'import' && prop) {
            // Member call on an imported binding: a default import of a CJS
            // module (`import lib from './lib.cjs'; lib.foo()`) or a named
            // import of a re-exported namespace (`import { ns } from './barrel';
            // ns.foo()`). Resolution stays conservative about the target shape.
            callSites.push({
              callerName: caller.name,
              callerLine: caller.line,
              callerClassName: caller.className,
              callLine,
              kind: 'importMember',
              source: b.source,
              imported: b.imported,
              memberName: prop,
            });
          }
        } else if (obj?.type === 'new_expression' && prop) {
          const clsId = unwrapExpr(obj.childForFieldName('constructor') ?? obj.namedChild(0));
          if (clsId?.type === 'identifier') {
            callSites.push({
              callerName: caller.name,
              callerLine: caller.line,
              callerClassName: caller.className,
              callLine,
              kind: 'newMethod',
              className: clsId.text,
              memberName: prop,
            });
          }
        }
      }
    }

    if ((node.type === 'jsx_opening_element' || node.type === 'jsx_self_closing_element') && callerStack.length) {
      const caller = callerStack[callerStack.length - 1];
      const tag = node.childForFieldName('name') ?? node.namedChild(0);
      if (tag?.type === 'identifier' && /^[A-Z]/.test(tag.text)) {
        const b = lookupBinding(scope, tag.text, tag.startIndex);
        jsxCalls.push({
          callerName: caller.name,
          callerLine: caller.line,
          callerClassName: caller.className,
          callLine: node.startPosition.row + 1,
          tagName: tag.text,
          ...(b?.kind === 'import' ? { kind: 'import', source: b.source, imported: b.imported }
            : b?.kind === 'local' ? { kind: 'local', targetName: b.name, targetLine: b.line }
            : (!isBoundInScope(scope, tag.text) && topLevelDecls[tag.text]) ? { kind: 'local', targetName: tag.text, targetLine: topLevelDecls[tag.text].line }
            : { kind: 'bare' }),
        });
      }
    }

    // Hoist sibling function_declarations inside current scope before visiting statements
    if (node === rootNode || node.type === 'statement_block') {
      for (let i = 0; i < node.namedChildCount; i++) {
        let s = node.namedChild(i);
        if (s.type === 'export_statement') s = s.childForFieldName('declaration') ?? s.namedChild(0);
        if (s && (s.type === 'function_declaration' || s.type === 'generator_function_declaration')) {
          const nm = s.childForFieldName('name')?.text;
          if (nm) scope.bindings.set(nm, { kind: 'local', name: nm, line: s.startPosition.row + 1, initializedAt: 0, writes: [] });
        }
      }
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      collectScopePass(node.namedChild(i), scope);
    }
  };

  collectScopePass(rootNode, rootScope);

  return {
    imports,
    exports: exportsMap,
    reexports,
    classes,
    callSites,
    jsxCalls,
    objectMembers,
    cjsSurface,
  };
}

/**
 * Parse tsconfig/jsconfig paths + baseUrl via ts.parseConfigFileTextToJson (pure JSONC parser, no ts.Program).
 */
export function buildTsConfigAliasResolver(configs = {}) {
  const entries = [];
  for (const [rawFile, text] of Object.entries(configs ?? {})) {
    const file = clean(rawFile);
    if (!/(?:tsconfig|jsconfig).*\.json$/i.test(file)) continue;
    try {
      const parsed = ts.parseConfigFileTextToJson(file, String(text));
      const opts = parsed?.config?.compilerOptions;
      if (!opts || typeof opts !== 'object') continue;
      const dir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file);
      const baseUrl = typeof opts.baseUrl === 'string'
        ? path.posix.normalize(dir ? path.posix.join(dir, opts.baseUrl) : opts.baseUrl).replace(/^\.\//, '')
        : dir;
      const rules = [];
      if (opts.paths && typeof opts.paths === 'object') {
        for (const [pattern, targets] of Object.entries(opts.paths)) {
          if (!Array.isArray(targets) || !targets.length) continue;
          const star = pattern.indexOf('*');
          rules.push({
            pattern,
            star,
            prefix: star >= 0 ? pattern.slice(0, star) : pattern,
            suffix: star >= 0 ? pattern.slice(star + 1) : '',
            targets: targets.filter((t) => typeof t === 'string'),
          });
        }
        rules.sort((a, b) => b.prefix.length - a.prefix.length || b.pattern.length - a.pattern.length);
      }
      entries.push({ dir, baseUrl: baseUrl === '.' ? '' : baseUrl, rules });
    } catch {
      // Malformed config JSON ignored safely here
    }
  }
  entries.sort((a, b) => b.dir.length - a.dir.length);

  return (fromFile, specifier) => {
    const cleanFrom = clean(fromFile);
    // No covering tsconfig => no alias resolution (never borrow another package's paths).
    const matching = entries.find((e) => !e.dir || cleanFrom.startsWith(`${e.dir}/`));
    if (!matching) return [];
    const out = [];
    for (const rule of matching.rules) {
      if (rule.star < 0) {
        if (specifier !== rule.pattern) continue;
        for (const t of rule.targets) out.push(path.posix.join(matching.baseUrl, t));
      } else if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix)) {
        const stem = specifier.slice(rule.prefix.length, rule.suffix.length ? -rule.suffix.length : undefined);
        for (const t of rule.targets) out.push(path.posix.join(matching.baseUrl, t.replace('*', stem)));
      }
    }
    if (!out.length && matching.baseUrl && !specifier.startsWith('.') && !specifier.startsWith('/')) {
      out.push(path.posix.join(matching.baseUrl, specifier));
    }
    return out;
  };
}

/**
 * Resolve a JS/TS module specifier using relative paths, `.js` -> `.ts`/`.tsx` mapping,
 * tsconfig paths/baseUrl, workspace package entry points, and common `@/`/`~/` aliases.
 */
export function resolveJsModuleTarget(fromFile, specifier, fileSet, aliasResolver = null, pkgEntryPoints = null) {
  if (!specifier || typeof specifier !== 'string') return null;

  const probeBase = (rawBase) => {
    const cleanBase = clean(path.posix.normalize(rawBase));
    if (fileSet.has(cleanBase)) return cleanBase;
    const ext = path.posix.extname(cleanBase).toLowerCase();
    const mapped = JS_TO_TS.get(ext);
    if (mapped) {
      const stem = cleanBase.slice(0, -ext.length);
      for (const alt of mapped) {
        if (fileSet.has(`${stem}${alt}`)) return `${stem}${alt}`;
      }
    }
    for (const e of JS_EXTS) {
      if (fileSet.has(`${cleanBase}${e}`)) return `${cleanBase}${e}`;
    }
    for (const e of JS_EXTS) {
      if (fileSet.has(`${cleanBase}/index${e}`)) return `${cleanBase}/index${e}`;
    }
    return null;
  };

  if (specifier.startsWith('.')) {
    const fromDir = path.posix.dirname(clean(fromFile));
    const joined = fromDir === '.' ? specifier : path.posix.join(fromDir, specifier);
    return probeBase(joined);
  }

  // Workspace internal package specifier
  if (pkgEntryPoints && pkgEntryPoints.has(specifier)) {
    const entry = pkgEntryPoints.get(specifier);
    const hit = probeBase(entry);
    if (hit) return hit;
  }

  // tsconfig / jsconfig paths + baseUrl
  if (aliasResolver) {
    for (const candidate of aliasResolver(fromFile, specifier)) {
      const hit = probeBase(candidate);
      if (hit) return hit;
    }
  }

  // Conventional @/ or ~/ root fallback
  if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    const stem = specifier.slice(2);
    for (const prefix of ['', 'src/', 'app/']) {
      const hit = probeBase(`${prefix}${stem}`);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Structural JS/TS resolution & symbol-lookup builder (zero `ts.createProgram` required).
 * Emits tsconfig-aliased `imports`, cross-file `calls` (following ESM/CJS re-exports),
 * and exposes `graph._jsStructural` for structural framework/frontend/backend detectors.
 */
export function resolveStructuralJs(jsFiles, graph, appModel = null, configs = {}) {
  const paths = Object.keys(jsFiles ?? {}).sort();
  if (!paths.length) return;

  const fileSet = new Set(paths);
  const aliasResolver = buildTsConfigAliasResolver(configs);

  // Build workspace package entry point map from appModel if available
  const pkgEntryPoints = new Map();
  for (const unit of appModel?.applications ?? []) {
    if (unit.packageName && unit.entry) {
      const entryPath = unit.root && unit.root !== '.' ? `${clean(unit.root)}/${clean(unit.entry)}` : clean(unit.entry);
      pkgEntryPoints.set(unit.packageName, entryPath);
    }
  }

  const facts = graph._fileFacts ?? {};
  const edgeMap = new Map();
  for (const edge of graph.edges) {
    const key = `${edge.source}\0${edge.target}\0${edge.label}`;
    const prior = edgeMap.get(key);
    edgeMap.set(key, prior ? mergeEdge(prior, edge) : edge);
  }
  const addEdge = (edge) => {
    if (edge.label === 'imports' && edge.source === edge.target) return;
    const key = `${edge.source}\0${edge.target}\0${edge.label}`;
    const prior = edgeMap.get(key);
    edgeMap.set(key, prior ? mergeEdge(prior, edge) : edge);
  };

  // The syntax extractor emits no declaration node for inline function values
  // inside CJS export object literals (`module.exports = { foo: function(){} }`).
  // Materialize those real declarations so the export surface can resolve.
  {
    const existingIds = new Set(graph.nodes.map((n) => n.id));
    const existingLocs = new Set(graph.nodes.filter((n) => n.type === 'function' && n.file && n.name && n.line)
      .map((n) => `${clean(n.file)}\0${n.line}\0${n.name}`));
    for (const file of paths) {
      const js = facts[file]?.js;
      if (!js?.exports) continue;
      for (const [name, exp] of Object.entries(js.exports)) {
        if (!exp?.inline || exp.kind !== 'function' || !exp.line) continue;
        if (existingLocs.has(`${file}\0${exp.line}\0${name}`)) continue;
        let id = `function:${file}:${name}`;
        for (let count = 2; existingIds.has(id); count++) id = `function:${file}:${name}#${count}`;
        existingIds.add(id);
        existingLocs.add(`${file}\0${exp.line}\0${name}`);
        graph.nodes.push({ id, name, type: 'function', file, line: exp.line, endLine: exp.endLine ?? exp.line });
        addEdge({ source: `file:${file}`, target: id, label: 'contains', provenance: 'EXTRACTED' });
      }
    }
  }

  // Index existing declarations by (file, line, name) and (file, name)
  const nodesByLoc = new Map();
  const nodesByFileName = new Map();
  const classNodesByFileName = new Map();
  for (const node of graph.nodes) {
    if (!node.file || node.type === 'file') continue;
    const f = clean(node.file);
    if (node.line && node.name) {
      const k = `${f}\0${node.line}\0${node.name}`;
      let list = nodesByLoc.get(k);
      if (!list) nodesByLoc.set(k, list = []);
      list.push(node);
    }
    if (node.name) {
      const fk = `${f}\0${node.name}`;
      let list = nodesByFileName.get(fk);
      if (!list) nodesByFileName.set(fk, list = []);
      list.push(node);
      if (node.type === 'class') classNodesByFileName.set(`${f}\0${node.name}`, node);
    }
  }

  const findDeclNode = (file, name, line = null, className = null, preferredKind = null) => {
    const f = clean(file);
    if (line && name) {
      const exact = nodesByLoc.get(`${f}\0${line}\0${name}`);
      if (exact?.length) {
        if (className) {
          const m = exact.find((n) => n.className === className);
          if (m) return m;
        }
        if (preferredKind) {
          const k = exact.find((n) => n.type === preferredKind);
          if (k) return k;
        }
        return exact[0];
      }
    }
    if (name) {
      const list = nodesByFileName.get(`${f}\0${name}`);
      if (list?.length) {
        if (className) {
          const m = list.find((n) => n.className === className);
          if (m) return m;
        }
        if (list.length === 1) return list[0];
      }
    }
    return null;
  };

  const resolveModule = (fromFile, specifier) =>
    resolveJsModuleTarget(fromFile, specifier, fileSet, aliasResolver, pkgEntryPoints);

  // Add resolved import edges for non-relative specifiers (tsconfig paths / workspace packages)
  for (const file of paths) {
    const js = facts[file]?.js;
    if (!js) continue;
    for (const imp of js.imports ?? []) {
      if (imp.isTypeOnly) continue;
      const target = resolveModule(file, imp.source);
      if (target && target !== file) {
        addEdge({
          source: `file:${file}`,
          target: `file:${target}`,
          label: 'imports',
          provenance: 'EXTRACTED',
          file,
          line: imp.line,
        });
      }
    }
    for (const re of js.reexports ?? []) {
      const target = resolveModule(file, re.source);
      if (target && target !== file) {
        addEdge({
          source: `file:${file}`,
          target: `file:${target}`,
          label: 'imports',
          provenance: 'EXTRACTED',
          file,
          line: re.line,
        });
      }
    }
  }

  // Build class inheritance & method index per file
  const classMetaByFile = new Map();
  for (const file of paths) {
    const js = facts[file]?.js;
    if (!js) continue;
    const map = new Map();
    for (const cls of js.classes ?? []) map.set(cls.name, cls);
    classMetaByFile.set(file, map);
  }

  // Index member-function assignments per file so a same-file `this.member` call
  // inside `obj.member = function(){}` can dispatch to `obj`'s own members.
  const objectMembersByFile = new Map();
  for (const file of paths) {
    const members = facts[file]?.js?.objectMembers ?? [];
    if (!members.length) continue;
    const map = new Map();
    for (const member of members) {
      const key = `${member.object}\0${member.member}`;
      const lines = map.get(key) ?? [];
      lines.push(member.line);
      map.set(key, lines);
    }
    objectMembersByFile.set(file, map);
  }

  // Follow exports + re-exports across files with cycle protection
  const resolveExportedSymbol = (file, exportedName, seen = new Set()) => {
    const cleanF = clean(file);
    const visitKey = `${cleanF}\0${exportedName}`;
    if (seen.has(visitKey) || seen.size > 20) return null;
    seen.add(visitKey);

    const js = facts[cleanF]?.js;
    if (!js) return null;

    const direct = js.exports?.[exportedName];
    if (direct) {
      // Check if localName actually comes from an import in the same file (`import { x } from './other'; export { x };`)
      // `exports.foo = function(){}` records localName `exports.foo` while the
      // extracted declaration is named `foo`: fall back to the exported name.
      const preferredKind = direct.kind === 'class' ? 'class' : 'function';
      const node = findDeclNode(cleanF, direct.localName, direct.line, null, preferredKind)
        ?? (direct.localName !== exportedName
          ? findDeclNode(cleanF, exportedName, direct.line, null, preferredKind)
          : null);
      if (node) return { file: cleanF, node, line: node.line, name: node.name };
      const reImp = (js.imports ?? []).find((im) => !im.isTypeOnly && im.local === direct.localName);
      if (reImp) {
        const modTarget = resolveModule(cleanF, reImp.source);
        if (modTarget) {
          if (reImp.imported === '*') {
            // Re-exported namespace cannot map directly to single function unless member accessed
            return null;
          }
          const viaImp = resolveExportedSymbol(modTarget, reImp.imported, seen);
          if (viaImp) return viaImp;
        }
      }
    }

    // Search explicit re-exports: `export { A, B as C } from './x'` and `export * from './x'`
    for (const re of js.reexports ?? []) {
      const target = resolveModule(cleanF, re.source);
      if (!target) continue;
      if (re.items === '*') {
        if (re.nsAlias) {
          if (re.nsAlias === exportedName) return { file: target, kind: 'namespace' };
          continue;
        }
        const hit = resolveExportedSymbol(target, exportedName, seen);
        if (hit) return hit;
      } else if (Array.isArray(re.items)) {
        const item = re.items.find((it) => it.exported === exportedName);
        if (item) {
          const hit = resolveExportedSymbol(target, item.imported, seen);
          if (hit) return hit;
        }
      }
    }
    return null;
  };

  const resolveImportedIdentifier = (fromFile, localName) => {
    const cleanF = clean(fromFile);
    const js = facts[cleanF]?.js;
    if (!js) return null;
    const imp = (js.imports ?? []).find((im) => !im.isTypeOnly && im.local === localName);
    if (!imp) return null;
    const targetFile = resolveModule(cleanF, imp.source);
    if (!targetFile) return null;
    if (imp.imported === '*') return { file: targetFile, kind: 'namespace', importedName: '*' };
    const hit = resolveExportedSymbol(targetFile, imp.imported);
    if (hit?.node) return hit;
    // Only fall back to a same-name declaration when the target file actually exports it.
    // Importing a non-exported symbol must stay unresolved (no fabricated cross-file edge).
    const targetExports = facts[clean(targetFile)]?.js?.exports ?? {};
    const exportKey = imp.imported === 'default' ? 'default' : imp.imported;
    if (targetExports[exportKey]) {
      const fallback = findDeclNode(targetFile, exportKey);
      if (fallback) return { file: targetFile, node: fallback, line: fallback.line, name: fallback.name };
    }
    return { file: targetFile, importedName: imp.imported };
  };

  const resolveClassMethod = (file, className, methodName, seen = new Set()) => {
    const key = `${file}\0${className}`;
    if (seen.has(key) || seen.size > 12) return null;
    seen.add(key);

    const methodId = `function:${file}:${className}.${methodName}`;
    const direct = graph.nodes.find((n) => n.id === methodId)
      ?? findDeclNode(file, methodName, null, className, 'function');
    if (direct) return direct;

    const clsMeta = classMetaByFile.get(file)?.get(className);
    if (!clsMeta?.extendsName) return null;
    const baseName = clsMeta.extendsName.split('<')[0].trim();
    if (classMetaByFile.get(file)?.has(baseName)) {
      return resolveClassMethod(file, baseName, methodName, seen);
    }
    const imported = resolveImportedIdentifier(file, baseName);
    if (imported?.node && imported.node.type === 'class') {
      return resolveClassMethod(imported.file, imported.node.name, methodName, seen);
    }
    return null;
  };

  // Emit structural JS/TS calls
  for (const file of paths) {
    const js = facts[file]?.js;
    if (!js) continue;
    for (const c of js.callSites ?? []) {
      const caller = findDeclNode(file, c.callerName, c.callerLine, c.callerClassName, 'function');
      if (!caller) continue;
      let target = null;
      let provenance = 'EXTRACTED';

      if (c.kind === 'local') {
        target = findDeclNode(file, c.targetName, c.targetLine, null, 'function');
      } else if (c.kind === 'import') {
        const modTarget = resolveModule(file, c.source);
        if (modTarget) {
          if (c.imported === '*') continue;
          const hit = resolveExportedSymbol(modTarget, c.imported);
          target = hit?.node ?? null;
          if (!target) {
            // AN-02-style fallback: a same-name declaration when the target
            // file actually exports the symbol (never for non-exported names).
            const targetExports = facts[modTarget]?.js?.exports ?? {};
            if (targetExports[c.imported]) target = findDeclNode(modTarget, c.imported);
          }
        }
      } else if (c.kind === 'importMember') {
        const modTarget = resolveModule(file, c.source);
        if (modTarget) {
          if (c.imported === 'default') {
            // A default import exposes members only when the target is a CJS
            // module surface (module.exports / exports.*); an ESM default
            // export's shape is unknown, so stay unresolved there.
            if (facts[modTarget]?.js?.cjsSurface) {
              target = resolveExportedSymbol(modTarget, c.memberName)?.node ?? null;
            }
          } else {
            const hit = resolveExportedSymbol(modTarget, c.imported);
            if (hit?.kind === 'namespace') {
              target = resolveExportedSymbol(hit.file, c.memberName)?.node ?? null;
            }
          }
        }
      } else if (c.kind === 'thisMethod') {
        target = resolveClassMethod(file, c.className, c.memberName);
        provenance = 'EXTRACTED';
      } else if (c.kind === 'thisObjectMethod') {
        // Same-file/prototype dispatch: `res.send = function(){ this.json(); }`.
        // Heuristic (the receiver is the assigned object at call time), so INFERRED.
        const lines = objectMembersByFile.get(file)?.get(`${c.objectName}\0${c.memberName}`) ?? [];
        for (const line of lines) {
          target = findDeclNode(file, c.memberName, line, null, 'function');
          if (target) break;
        }
        if (!target && c.objectName.endsWith('.prototype')) {
          const className = c.objectName.slice(0, -'.prototype'.length);
          if (classMetaByFile.get(file)?.has(className)) target = resolveClassMethod(file, className, c.memberName);
        }
        provenance = 'INFERRED';
      } else if (c.kind === 'newMethod') {
        if (classMetaByFile.get(file)?.has(c.className)) {
          target = resolveClassMethod(file, c.className, c.memberName);
          provenance = 'INFERRED';
        } else {
          const imported = resolveImportedIdentifier(file, c.className);
          if (imported?.node?.type === 'class') {
            target = resolveClassMethod(imported.file, imported.node.name, c.memberName);
            provenance = 'INFERRED';
          }
        }
      }

      // Keep genuine self-recursion (consistent with the Python and semantic passes).
      if (target) {
        addEdge({
          source: caller.id,
          target: target.id,
          label: 'calls',
          provenance,
          file,
          line: c.callLine,
        });
      }
    }

    // Structural JSX component call links (`caller -> Component` as calls)
    for (const jc of js.jsxCalls ?? []) {
      const caller = findDeclNode(file, jc.callerName, jc.callerLine, jc.callerClassName, 'function');
      if (!caller) continue;
      let target = null;
      if (jc.kind === 'local') {
        target = findDeclNode(file, jc.targetName, jc.targetLine, null, 'function');
      } else if (jc.kind === 'import') {
        const modTarget = resolveModule(file, jc.source);
        if (modTarget) {
          target = resolveExportedSymbol(modTarget, jc.imported)?.node ?? null;
        }
      }
      if (target) {
        addEdge({
          source: caller.id,
          target: target.id,
          label: 'calls',
          provenance: 'EXTRACTED',
          file,
          line: jc.callLine,
        });
      }
    }
  }

  graph.edges = [...edgeMap.values()];

  Object.defineProperty(graph, '_jsStructural', {
    value: {
      resolveModule,
      resolveExportedSymbol: (file, name) => resolveExportedSymbol(file, name),
      resolveImportedIdentifier,
      findDeclNode,
      resolveClassMethod,
    },
    configurable: true,
    writable: true,
  });
}
