/**
 * Java language engine (tree-sitter-java).
 *
 * Extracts classes, interfaces (plus enums/records/annotations as class-like
 * kinds), methods and constructors with enclosing-class qualification, package
 * imports (incl. static and wildcard), call sites with receiver text, and
 * extends/implements heritage. Import resolution is package-declaration-aware:
 * the imported fully-qualified name maps to a repository .java file whose
 * basename matches the type and whose `package` declaration matches the prefix,
 * so intra-repo imports resolve to real files while JDK/external imports stay
 * honestly unresolved.
 *
 * Contract (see src/multilang.mjs):
 *   extract(file, source, root) -> { definitions, imports, calls, heritage }
 *   resolveImport(from, specifier, files) -> repo-relative file | null
 */
const field = (node, name) => node.childForFieldName(name);
const text = (node) => node?.text ?? '';
const line = (n) => n.startPosition.row + 1;
const endLine = (n) => n.endPosition.row + 1;

// Class-like declarations and the graph node kind they map to. Enums and
// records are class-like; annotation types are interface-like.
const CLASS_LIKE = new Map([
  ['class_declaration', 'class'],
  ['enum_declaration', 'class'],
  ['record_declaration', 'class'],
  ['interface_declaration', 'interface'],
  ['annotation_type_declaration', 'interface'],
]);

const METHOD_LIKE = new Set([
  'method_declaration',
  'constructor_declaration',
  'compact_constructor_declaration',
  'annotation_type_element_declaration',
]);

const TYPE_NODES = new Set(['type_identifier', 'generic_type', 'scoped_type_identifier', 'annotated_type']);

/** Simple base-type name: strips generic arguments and package scope. */
function baseTypeName(t) {
  if (!t) return null;
  if (t.type === 'type_identifier') return text(t);
  if (t.type === 'generic_type') return baseTypeName(t.namedChildren[0]);
  if (t.type === 'scoped_type_identifier') {
    // No `name` field in this grammar: the last named child is the final type.
    const last = [...t.namedChildren].reverse()
      .find(c => c.type === 'type_identifier' || c.type === 'scoped_type_identifier');
    return baseTypeName(last);
  }
  const ti = t.namedChildren.find(c => c.type === 'type_identifier');
  return ti ? text(ti) : null;
}

/** Base type names from a super_interfaces / extends_interfaces container. */
function basesFrom(container) {
  if (!container) return [];
  const list = container.type === 'type_list'
    ? container
    : container.namedChildren.find(c => c.type === 'type_list');
  if (!list) return [];
  return list.namedChildren.map(baseTypeName).filter(Boolean);
}

export default {
  id: 'java',
  extensions: ['.java'],
  extract(file, source, root) {
    const definitions = [];
    const imports = [];
    const calls = [];
    const heritage = [];
    // Overloaded methods share scope+name; disambiguate ids so every overload
    // survives as its own node (first occurrence keeps the bare id).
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
      const kind = CLASS_LIKE.get(node.type);
      if (node.type === 'import_declaration') {
        const scoped = node.namedChildren.find(c => c.type === 'scoped_identifier');
        if (scoped) {
          // `static` is an anonymous keyword, but strip defensively.
          let specifier = text(scoped).replace(/^static\s+/, '');
          if (node.namedChildren.some(c => c.type === 'asterisk')) specifier += '.*';
          if (specifier) imports.push({ specifier });
        }
      } else if (kind) {
        const name = text(field(node, 'name'));
        if (name) {
          const id = `${kind}:${file}:${[...scope, name].join('.')}`;
          definitions.push({ id, name, type: kind, file, line: line(node), endLine: endLine(node), _parent: parentId });
          currentId = id; nextScope = [...scope, name]; nextClass = name;
          if (node.type === 'interface_declaration') {
            const ext = node.namedChildren.find(c => c.type === 'extends_interfaces');
            for (const base of basesFrom(ext)) heritage.push({ className: name, base, kind: 'extends' });
          } else {
            const sc = field(node, 'superclass');
            const base = baseTypeName(sc?.namedChildren.find(c => TYPE_NODES.has(c.type)));
            if (base) heritage.push({ className: name, base, kind: 'extends' });
          }
          for (const base of basesFrom(field(node, 'interfaces'))) {
            heritage.push({ className: name, base, kind: 'implements' });
          }
        }
      } else if (METHOD_LIKE.has(node.type)) {
        const name = text(field(node, 'name'));
        if (name) {
          const id = uniqueId(`function:${file}:${[...scope, name].join('.')}`);
          const def = { id, name, type: 'function', file, line: line(node), endLine: endLine(node), _parent: parentId };
          if (className) def.className = className;
          const params = field(node, 'parameters');
          def.arity = params ? params.namedChildren.filter(c => c.type === 'formal_parameter' || c.type === 'spread_parameter').length : 0;
          definitions.push(def);
          currentId = id; nextScope = [...scope, name];
        }
      } else if (node.type === 'method_invocation') {
        const name = field(node, 'name');
        if (name) {
          const call = { callee: text(name), line: line(node), source: currentId };
          const obj = field(node, 'object');
          if (obj) call.receiver = text(obj);
          const args = field(node, 'arguments');
          const argc = args ? args.namedChildren.length : 0;
          if (argc > 0) call.argc = argc;
          calls.push(call);
        }
      } else if (node.type === 'class_body' && !CLASS_LIKE.has(node.parent?.type)) {
        // Anonymous class (new X(){...} / enum constant body): no named class.
        nextClass = null;
      }
      for (const child of node.namedChildren) visit(child, currentId, nextScope, nextClass);
    };
    visit(root, `file:${file}`, [], null);
    return { definitions, imports, calls, heritage };
  },
  resolveImport(from, specifier, files) {
    if (!specifier) return null;
    const spec = specifier.replace(/^static\s+/, '');
    if (spec.endsWith('.*')) return null; // wildcard: no single target file
    if (/^(java|javax)\./.test(spec)) return null; // JDK: honestly external
    const attempt = (fqcn) => {
      const dot = fqcn.lastIndexOf('.');
      const className = dot === -1 ? fqcn : fqcn.slice(dot + 1);
      const pkg = dot === -1 ? '' : fqcn.slice(0, dot);
      if (!className || !/^[A-Za-z_$][\w$]*$/.test(className)) return null;
      const basename = `${className}.java`;
      for (const f of Object.keys(files)) {
        if (!f.endsWith('.java') || f.split('/').at(-1) !== basename) continue;
        const m = files[f].match(/^\s*package\s+([\w.]+)\s*;/m);
        if ((m ? m[1] : '') === pkg) return f;
      }
      return null;
    };
    const direct = attempt(spec);
    if (direct) return direct;
    // Static-member (com.app.Util.help) or nested-class (com.app.Outer.Inner)
    // imports: the last segment is a member, the type is the segment before it.
    // Only try when that segment looks like a type name (uppercase initial) to
    // avoid matching a package segment as a class.
    const dot = spec.lastIndexOf('.');
    if (dot > 0) {
      const parent = spec.slice(0, dot);
      const typeSeg = parent.slice(parent.lastIndexOf('.') + 1);
      if (/^[A-Z]/.test(typeSeg)) return attempt(parent);
    }
    return null;
  },
};
