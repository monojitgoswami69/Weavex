/**
 * C language engine (tree-sitter-c).
 *
 * Extracts function definitions (unwrapping pointer/nested declarators down to
 * the name identifier), struct definitions, #include directives (quoted local
 * vs angle-bracket system), and call sites to plain identifiers. C has no
 * inheritance, so heritage is always empty. Import resolution is include-path
 * aware: a quoted include resolves relative to the including file's directory
 * first, then the repo root; system includes stay honestly unresolved.
 *
 * Contract (see src/multilang.mjs):
 *   extract(file, source, root) -> { definitions, imports, calls, heritage }
 *   resolveImport(from, specifier, files) -> repo-relative file | null
 */
import path from 'node:path';

const field = (node, name) => node.childForFieldName(name);
const text = (node) => node?.text ?? '';
const unquote = (s) => (s.length >= 2 ? s.slice(1, -1) : s);
const line = (n) => n.startPosition.row + 1;
const endLine = (n) => n.endPosition.row + 1;

/**
 * Walk nested declarators (pointer_declarator, function_declarator,
 * parenthesized_declarator, ...) down to the name identifier, e.g.
 * `int *foo(int)` -> pointer_declarator > function_declarator > identifier(foo).
 * Prefers the `declarator` field; some wrappers (parenthesized_declarator in
 * tree-sitter-c) expose the inner declarator only as a named child.
 */
function declaratorName(decl) {
  let d = decl;
  while (d && d.type !== 'identifier') {
    const next = field(d, 'declarator')
      ?? d.namedChildren.find(c => c.type === 'identifier' || c.type.endsWith('_declarator'));
    if (!next) return null;
    d = next;
  }
  return d ? text(d) : null;
}

/** Inner text of a quoted include path, without quotes (handles "a" "b"). */
function localIncludePath(p) {
  const inner = p.namedChildren.filter(c => c.type === 'string_content').map(c => text(c)).join('');
  return inner || unquote(text(p));
}

export default {
  id: 'c',
  extensions: ['.c', '.h'],
  extract(file, source, root) {
    const definitions = [];
    const imports = [];
    const calls = [];
    const heritage = [];
    const fileId = `file:${file}`;
    const visit = (node, currentId) => {
      let nextId = currentId;
      if (node.type === 'function_definition') {
        const name = declaratorName(field(node, 'declarator'));
        if (name) {
          const id = `function:${file}:${name}`;
          definitions.push({ id, name, type: 'function', file, line: line(node), endLine: endLine(node), _parent: fileId });
          nextId = id;
        }
      } else if (node.type === 'struct_specifier') {
        // Only definitions carry a body; usage sites (`struct Point p;`) and
        // forward declarations must not emit duplicate class nodes.
        const name = text(field(node, 'name'));
        if (name && field(node, 'body')) {
          definitions.push({ id: `class:${file}:${name}`, name, type: 'class', file, line: line(node), endLine: endLine(node), _parent: fileId });
        }
      } else if (node.type === 'preproc_include') {
        const p = field(node, 'path');
        if (p?.type === 'system_lib_string') imports.push({ specifier: text(p), system: true });
        else if (p?.type === 'string_literal') {
          const specifier = localIncludePath(p);
          if (specifier) imports.push({ specifier });
        }
      } else if (node.type === 'call_expression') {
        const fn = field(node, 'function');
        if (fn?.type === 'identifier') calls.push({ callee: text(fn), line: line(node), source: currentId });
      }
      for (const child of node.namedChildren) visit(child, nextId);
    };
    visit(root, fileId);
    return { definitions, imports, calls, heritage };
  },
  resolveImport(from, specifier, files) {
    if (!specifier || specifier.startsWith('<')) return null; // system include
    // Quoted include: relative to the including file's directory first.
    const relative = path.posix.join(path.posix.dirname(from), specifier);
    if (Object.hasOwn(files, relative)) return relative;
    // Then the repo root (common -I. style includes).
    const rooted = path.posix.normalize(specifier);
    if (Object.hasOwn(files, rooted)) return rooted;
    // Then a top-level include/ directory (common -Iinclude style includes).
    // Never let a parent-escaping specifier climb out of the include root.
    if (!specifier.startsWith('..') && !specifier.startsWith('/')) {
      const included = path.posix.normalize(path.posix.join('include', specifier));
      if (Object.hasOwn(files, included)) return included;
    }
    return null;
  },
};
