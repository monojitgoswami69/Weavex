/**
 * C++ language engine (tree-sitter-cpp).
 *
 * Extracts free functions, methods (with enclosing class), classes and structs,
 * `#include` directives, inheritance, and call sites. Namespaces and classes are
 * tracked as scope so definitions get qualified ids and methods get className.
 * Import resolution is include-path aware: a quoted "x.hpp" resolves relative to
 * the including file first, then the repository root (a loose `-I.` model), while
 * system <...> includes stay honestly unresolved.
 *
 * Contract (see src/multilang.mjs):
 *   extract(file, source, root) -> { definitions, imports, calls, heritage }
 *   resolveImport(from, specifier, files) -> repo-relative file | null
 *
 * Notes on id shape: qualified names use '.' as the scope separator (mirroring
 * the Go engine and structural.mjs); C++ `::` qualifiers are flattened into scope
 * segments, so `void Svc::run()` -> id `function:<file>:Svc.run`, name `run`.
 * System includes keep their raw `<...>` specifier plus `system:true` so that
 * resolveImport (which only receives the specifier string) can recognize them.
 */
import path from 'node:path';

const field = (node, name) => node.childForFieldName(name);
const text = (node) => node?.text ?? '';
const unquote = (s) => (s.length >= 2 ? s.slice(1, -1) : s);
const line = (n) => n.startPosition.row + 1;
const endLine = (n) => n.endPosition.row + 1;

// Declarators that wrap the real function_declarator (pointer/reference returns,
// parenthesized declarators). pointer_declarator exposes a `declarator` field;
// reference_declarator wraps without a field, so fall back to named children.
const DECLARATOR_WRAPPERS = new Set(['pointer_declarator', 'reference_declarator', 'parenthesized_declarator']);
function coreDeclarator(node) {
  let cur = node;
  while (cur && DECLARATOR_WRAPPERS.has(cur.type)) {
    cur = field(cur, 'declarator')
      ?? cur.namedChildren.find(c => c.type === 'function_declarator' || DECLARATOR_WRAPPERS.has(c.type))
      ?? null;
  }
  return cur && cur.type === 'function_declarator' ? cur : null;
}

// Flatten a declarator's name into scope segments. `Svc::run` -> ['Svc','run'];
// nested qualified_identifier / template scopes recurse to the final identifier.
function nameSegments(node) {
  if (!node) return [];
  switch (node.type) {
    case 'identifier':
    case 'field_identifier':
    case 'type_identifier':
    case 'namespace_identifier':
    case 'destructor_name':
    case 'operator_name':
      return [text(node)];
    case 'qualified_identifier':
      return [...nameSegments(field(node, 'scope')), ...nameSegments(field(node, 'name'))];
    case 'template_type':
    case 'template_function':
      return nameSegments(field(node, 'name'));
    default:
      return [];
  }
}

// Base-class name from a base_class_clause child. Ignores access_specifier and
// `virtual` (both are named nodes); unwraps qualified/template bases to the name.
function baseName(node) {
  if (!node) return null;
  if (node.type === 'type_identifier' || node.type === 'identifier') return text(node);
  if (node.type === 'qualified_identifier' || node.type === 'template_type') return baseName(field(node, 'name'));
  return null;
}

// Namespace scope segments; `namespace a::b` uses nested_namespace_specifier.
function namespaceSegments(node) {
  const name = field(node, 'name');
  if (!name) return []; // anonymous namespace
  if (name.type === 'nested_namespace_specifier') {
    return name.namedChildren.filter(c => c.type === 'namespace_identifier').map(text);
  }
  return [text(name)];
}

// Final callee name from a call_expression `function` field.
function calleeName(fn) {
  if (!fn) return null;
  if (fn.type === 'identifier' || fn.type === 'field_identifier') return text(fn);
  if (fn.type === 'field_expression') return text(field(fn, 'field')) || null;
  if (fn.type === 'qualified_identifier' || fn.type === 'template_function') return text(field(fn, 'name')) || null;
  return null;
}

const inRepo = (p) => Boolean(p) && p !== '..' && !p.startsWith('../') && !p.startsWith('/');

export default {
  id: 'cpp',
  extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.hh'],
  extract(file, source, root) {
    const definitions = [];
    const imports = [];
    const calls = [];
    const heritage = [];
    const identities = new Map();
    const uniqueId = (key) => {
      const count = identities.get(key) ?? 0;
      identities.set(key, count + 1);
      return count ? `${key}#${count + 1}` : key;
    };
    const visit = (node, parentId, scope, className) => {
      let currentId = parentId;
      let nextScope = scope;
      let nextClass = className;
      if (node.type === 'preproc_include') {
        const p = field(node, 'path');
        if (p?.type === 'string_literal') imports.push({ specifier: unquote(text(p)) });
        else if (p?.type === 'system_lib_string') imports.push({ specifier: text(p), system: true });
      } else if (node.type === 'namespace_definition') {
        nextScope = [...scope, ...namespaceSegments(node)];
      } else if (node.type === 'class_specifier' || node.type === 'struct_specifier') {
        const name = text(field(node, 'name'));
        // Only definitions carry a body; usage sites (`using Stat = struct stat;`)
        // and forward declarations must not emit fake class nodes.
        if (name && field(node, 'body')) {
          const id = uniqueId(`class:${file}:${[...scope, name].join('.')}`);
          definitions.push({ id, name, type: 'class', file, line: line(node), endLine: endLine(node), _parent: parentId, scope: [...scope].join('.') });
          const clause = node.namedChildren.find(c => c.type === 'base_class_clause');
          if (clause) {
            for (const child of clause.namedChildren) {
              const base = baseName(child);
              if (base) heritage.push({ className: name, base, kind: 'extends' });
            }
          }
          currentId = id;
          nextScope = [...scope, name];
          nextClass = name;
        }
      } else if (node.type === 'function_definition') {
        const decl = coreDeclarator(field(node, 'declarator'));
        const segments = decl ? nameSegments(field(decl, 'declarator')) : [];
        const name = segments.at(-1);
        if (name) {
          const qualified = [...scope, ...segments].join('.');
          const id = uniqueId(`function:${file}:${qualified}`);
          // In-class methods take className from scope; out-of-class qualified
          // definitions (Svc::run) take it from the segment before the name.
          const cls = className ?? (segments.length > 1 ? segments.at(-2) : undefined);
          const record = { id, name, type: 'function', file, line: line(node), endLine: endLine(node), _parent: parentId, scope: [...scope, ...segments].slice(0, -1).join('.') };
          if (cls) record.className = cls;
          definitions.push(record);
          currentId = id;
          nextScope = [...scope, ...segments];
        }
      } else if (node.type === 'call_expression') {
        const fn = field(node, 'function');
        const callee = calleeName(fn);
        if (callee) {
          const call = { callee, line: line(node), source: currentId };
          if (fn.type === 'field_expression') {
            const value = field(fn, 'value');
            if (value) call.receiver = text(value);
          } else if (fn.type === 'qualified_identifier' || fn.type === 'template_function') {
            const scopeNode = field(fn, 'scope');
            const qualifier = scopeNode ? text(scopeNode) : '';
            if (qualifier) call.qualifier = qualifier;
          }
          calls.push(call);
        }
      }
      for (const child of node.namedChildren) visit(child, currentId, nextScope, nextClass);
    };
    visit(root, `file:${file}`, [], null);
    return { definitions, imports, calls, heritage };
  },
  resolveImport(from, specifier, files) {
    if (!specifier) return null;
    const spec = String(specifier).replace(/\\/g, '/');
    if (spec.startsWith('<') && spec.endsWith('>')) return null; // system include
    if (spec.startsWith('/')) return null; // absolute include path -> external
    // Quoted include: relative to the including file first, then repo root.
    const local = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    if (inRepo(local) && Object.hasOwn(files, local)) return local;
    const root = path.posix.normalize(spec);
    if (inRepo(root) && Object.hasOwn(files, root)) return root;
    // Then a top-level include/ directory (fmt's public headers live there).
    if (!spec.startsWith('..') && !spec.startsWith('/')) {
      const included = path.posix.normalize(path.posix.join('include', spec));
      if (inRepo(included) && Object.hasOwn(files, included)) return included;
    }
    return null;
  },
};
