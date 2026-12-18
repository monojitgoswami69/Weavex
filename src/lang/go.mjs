/**
 * Go language engine (tree-sitter-go).
 *
 * Extracts functions, methods (with receiver type), structs and interfaces,
 * package imports, and call sites. Import resolution is go.mod-aware: the
 * module path prefix maps to a repository directory, so intra-module imports
 * resolve to real files while stdlib/external imports stay honestly unresolved.
 *
 * Contract (see src/multilang.mjs):
 *   extract(file, source, root) -> { definitions, imports, calls, heritage }
 *   resolveImport(from, specifier, files) -> repo-relative file | null
 */
const field = (node, name) => node.childForFieldName(name);
const text = (node) => node?.text ?? '';
const unquote = (s) => (s.length >= 2 ? s.slice(1, -1) : s);
const line = (n) => n.startPosition.row + 1;
const endLine = (n) => n.endPosition.row + 1;

function receiverType(methodNode) {
  const params = field(methodNode, 'receiver');
  const first = params?.namedChildren.find(c => c.type === 'parameter_declaration');
  if (!first) return null;
  const t = field(first, 'type');
  if (!t) return null;
  if (t.type === 'pointer_type') return text(t.namedChildren.find(c => c.type === 'type_identifier') ?? t.namedChildren[0]);
  return text(t);
}

export default {
  id: 'go',
  extensions: ['.go'],
  extract(file, source, root) {
    const definitions = [];
    const imports = [];
    const calls = [];
    const heritage = [];
    const visit = (node, parentId, scope) => {
      let currentId = parentId;
      let nextScope = scope;
      if (node.type === 'import_spec') {
        const p = field(node, 'path');
        if (p) {
          const imp = { specifier: unquote(text(p)) };
          // Capture the local alias (import f "fmt", import . "x", import _ "y")
          // so the edge layer can map a receiver qualifier to its package and
          // tell stdlib/external packages from intra-module ones.
          const name = field(node, 'name');
          if (name) imp.alias = text(name);
          imports.push(imp);
        }
      } else if (node.type === 'function_declaration') {
        const name = text(field(node, 'name'));
        if (name) {
          const id = `function:${file}:${[...scope, name].join('.')}`;
          definitions.push({ id, name, type: 'function', file, line: line(node), endLine: endLine(node), _parent: parentId });
          currentId = id; nextScope = [...scope, name];
        }
      } else if (node.type === 'method_declaration') {
        const name = text(field(node, 'name'));
        const recv = receiverType(node);
        if (name) {
          const qualified = recv ? `${recv}.${name}` : name;
          const id = `function:${file}:${qualified}`;
          definitions.push({ id, name, type: 'function', file, line: line(node), endLine: endLine(node), _parent: parentId, className: recv ?? undefined });
          currentId = id; nextScope = [...scope, qualified];
        }
      } else if (node.type === 'type_spec') {
        const name = text(field(node, 'name'));
        const t = field(node, 'type');
        const kind = t?.type === 'interface_type' ? 'interface' : 'class';
        if (name) {
          const id = `${kind}:${file}:${name}`;
          definitions.push({ id, name, type: kind, file, line: line(node), endLine: endLine(node), _parent: parentId });
          currentId = id; nextScope = [...scope, name];
        }
      } else if (node.type === 'call_expression') {
        const fn = field(node, 'function');
        if (fn) {
          if (fn.type === 'identifier') calls.push({ callee: text(fn), line: line(node), source: currentId });
          else if (fn.type === 'selector_expression') calls.push({ callee: text(field(fn, 'field')), receiver: text(field(fn, 'operand')), line: line(node), source: currentId });
        }
      }
      for (const child of node.namedChildren) visit(child, currentId, nextScope);
    };
    visit(root, `file:${file}`, []);
    return { definitions, imports, calls, heritage };
  },
  resolveImport(from, specifier, files) {
    // Determine the module path from go.mod (nearest ancestor).
    const parts = from.split('/');
    let modulePath = null;
    for (let i = parts.length - 1; i >= 0; i--) {
      const candidate = [...parts.slice(0, i), 'go.mod'].join('/');
      if (Object.hasOwn(files, candidate)) {
        const m = files[candidate].match(/^\s*module\s+(\S+)/m);
        if (m) modulePath = m[1];
        break;
      }
    }
    if (!modulePath || !specifier.startsWith(modulePath)) return null; // stdlib / external
    const rel = specifier.slice(modulePath.length).replace(/^\//, '');
    const dir = rel ? rel.split('/') : [];
    // Find a .go file in that directory (package files share the dir).
    const prefix = dir.join('/');
    const match = Object.keys(files).find(f => f.endsWith('.go') && (prefix ? f.startsWith(prefix + '/') : !f.includes('/')));
    return match ?? null;
  },
};
