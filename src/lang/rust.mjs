/**
 * Rust language engine (tree-sitter-rust).
 *
 * Extracts free functions, trait signatures/default methods, impl methods (with
 * their owning type), structs/enums (class) and traits (interface), `use`
 * imports, call sites, and `impl Trait for Type` heritage. Import resolution is
 * Cargo-aware: `crate::`/`<pkgname>::` map to the crate's `src/` root, while
 * `self::`/`super::` resolve relative to the current file's module directory.
 * stdlib (`std`/`core`/`alloc`) and external crates stay honestly unresolved.
 *
 * Contract (see src/multilang.mjs):
 *   extract(file, source, root) -> { definitions, imports, calls, heritage }
 *   resolveImport(from, specifier, files) -> repo-relative file | null
 *
 * Grammar notes (tree-sitter-rust, verified by probe):
 *   function_item / function_signature_item [name=identifier]
 *   struct_item / enum_item                 [name=type_identifier]      -> class
 *   trait_item                              [name=type_identifier]      -> interface
 *   impl_item [type=.., trait?=.., body=declaration_list]
 *     - inherent impl: no `trait` field  -> methods only, no heritage
 *     - trait impl:    `trait` present   -> heritage {className, base, implements}
 *     - `type`/`trait` may be type_identifier, generic_type (unwrap `type`),
 *       or scoped_type_identifier (take final `name`).
 *   use_declaration [argument=scoped_identifier | scoped_use_list |
 *                    use_as_clause | use_wildcard | identifier | crate/self/super]
 *   call_expression [function=identifier | scoped_identifier | field_expression]
 *
 * Limitations (honest, by design):
 *   - macro_invocation (println!, vec!, ...) is not a call_expression -> not a call.
 *   - const/static/type-alias/union items and `mod` blocks are not definitions;
 *     inline `mod` bodies are traversed transparently (contents extracted).
 *   - grouped/nested `use` lists collapse to their base path specifier.
 *   - self::/super:: resolve to child/sibling module *files*; an item that lives
 *     in the very same file is not turned into a self-import edge.
 */
const field = (node, name) => node.childForFieldName(name);
const text = (node) => node?.text ?? '';
const line = (n) => n.startPosition.row + 1;
const endLine = (n) => n.endPosition.row + 1;

/** Base name of a type/trait node: unwrap generics and scoped paths. */
function typeName(node) {
  if (!node) return null;
  if (node.type === 'type_identifier' || node.type === 'identifier') return text(node) || null;
  if (node.type === 'generic_type') return typeName(field(node, 'type'));
  if (node.type === 'scoped_type_identifier' || node.type === 'scoped_identifier') return text(field(node, 'name')) || null;
  return text(node) || null;
}

/** Specifier text for a `use` argument, taking the base path for lists/aliases. */
function importSpecifier(arg) {
  if (!arg) return '';
  if (arg.type === 'scoped_use_list' || arg.type === 'use_as_clause') return text(field(arg, 'path'));
  if (arg.type === 'use_wildcard') {
    const base = arg.namedChildren.find(c => ['scoped_identifier', 'identifier', 'crate', 'self', 'super'].includes(c.type));
    return text(base);
  }
  return text(arg);
}

// --- path helpers (repo-relative, posix) ---
const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
const stem = (p) => basename(p).replace(/\.rs$/, '');
const joinDir = (a, b) => (a ? `${a}/${b}` : b);

/** Directory where a file's module keeps its child modules. */
function moduleDir(file) {
  const base = basename(file);
  const dir = dirname(file);
  if (base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs') return dir;
  return joinDir(dir, stem(file)); // foo.rs -> foo/ (Rust 2018 layout)
}

/** Parent module directory, or null at the crate root (lib.rs/main.rs). */
function parentDir(file) {
  const base = basename(file);
  if (base === 'lib.rs' || base === 'main.rs') return null;
  if (base === 'mod.rs') return dirname(dirname(file));
  return dirname(file);
}

/** Nearest ancestor Cargo.toml -> { dir, name } (name normalized to crate ident). */
function findCargo(from, files) {
  const parts = from.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = [...parts.slice(0, i), 'Cargo.toml'].join('/');
    if (Object.hasOwn(files, candidate)) {
      return { dir: parts.slice(0, i).join('/'), name: packageName(files[candidate]) };
    }
  }
  return null;
}

/** [package] name from Cargo.toml text; hyphens become underscores. */
function packageName(toml) {
  const idx = toml.indexOf('[package]');
  if (idx === -1) return null;
  const rest = toml.slice(idx + '[package]'.length);
  const next = rest.search(/\n\s*\[/);
  const section = next === -1 ? rest : rest.slice(0, next);
  const m = section.match(/(?:^|\n)\s*name\s*=\s*["']([^"']+)["']/);
  return m ? m[1].replace(/-/g, '_') : null;
}

/**
 * Resolve module segments under a base dir to a real file. The final segment may
 * be an item (fn/struct/...) rather than a module, so try the full path first and
 * then the path with the last segment dropped: `<seg>.rs` or `<seg>/mod.rs`.
 */
function resolveModulePath(baseDir, segments, files) {
  for (const segs of [segments, segments.slice(0, -1)]) {
    if (!segs.length) continue;
    const p = joinDir(baseDir, segs.join('/'));
    if (Object.hasOwn(files, `${p}.rs`)) return `${p}.rs`;
    if (Object.hasOwn(files, `${p}/mod.rs`)) return `${p}/mod.rs`;
  }
  return null;
}

export default {
  id: 'rust',
  extensions: ['.rs'],
  extract(file, source, root) {
    const definitions = [];
    const imports = [];
    const calls = [];
    const heritage = [];
    // Two impl blocks for the same type can declare the same method name; keep
    // every definition as its own node (first occurrence keeps the bare id).
    const identities = new Map();
    const uniqueId = (key) => {
      const count = identities.get(key) ?? 0;
      identities.set(key, count + 1);
      return count ? `${key}#${count + 1}` : key;
    };
    // implType is threaded only into the immediate methods of an impl block;
    // it is cleared when descending into a function body so nested free
    // functions are not mistaken for methods.
    const visit = (node, parentId, scope, implType) => {
      let currentId = parentId;
      let nextScope = scope;
      let nextImpl = implType;
      if (node.type === 'use_declaration') {
        const specifier = importSpecifier(field(node, 'argument'));
        if (specifier) imports.push({ specifier });
      } else if (node.type === 'struct_item' || node.type === 'enum_item') {
        const name = text(field(node, 'name'));
        if (name) {
          const id = `class:${file}:${name}`;
          definitions.push({ id, name, type: 'class', file, line: line(node), endLine: endLine(node), _parent: parentId });
          currentId = id; nextScope = [...scope, name];
        }
      } else if (node.type === 'trait_item') {
        const name = text(field(node, 'name'));
        if (name) {
          const id = `interface:${file}:${name}`;
          definitions.push({ id, name, type: 'interface', file, line: line(node), endLine: endLine(node), _parent: parentId });
          currentId = id; nextScope = [...scope, name];
        }
      } else if (node.type === 'impl_item') {
        const owner = typeName(field(node, 'type'));
        const traitNode = field(node, 'trait');
        if (owner && traitNode) {
          const base = typeName(traitNode);
          if (base) heritage.push({ className: owner, base, kind: 'implements' });
        }
        nextImpl = owner; // methods of this impl belong to `owner`
      } else if (node.type === 'function_item' || node.type === 'function_signature_item') {
        const name = text(field(node, 'name'));
        if (name) {
          const qualified = implType ? `${implType}.${name}` : [...scope, name].join('.');
          const id = uniqueId(`function:${file}:${qualified}`);
          const record = { id, name, type: 'function', file, line: line(node), endLine: endLine(node), _parent: parentId };
          if (implType) record.className = implType;
          definitions.push(record);
          currentId = id; nextScope = [...scope, name];
        }
        nextImpl = null;
      } else if (node.type === 'call_expression') {
        const fn = field(node, 'function');
        if (fn) {
          if (fn.type === 'identifier') calls.push({ callee: text(fn), line: line(node), source: currentId });
          else if (fn.type === 'scoped_identifier') {
            const call = { callee: text(field(fn, 'name')), line: line(node), source: currentId };
            const pathNode = field(fn, 'path');
            if (pathNode) call.qualifier = text(pathNode);
            calls.push(call);
          }
          else if (fn.type === 'field_expression') calls.push({ callee: text(field(fn, 'field')), receiver: text(field(fn, 'value')), line: line(node), source: currentId });
        }
      }
      for (const child of node.namedChildren) visit(child, currentId, nextScope, nextImpl);
    };
    visit(root, `file:${file}`, [], null);
    return { definitions, imports, calls, heritage };
  },
  resolveImport(from, specifier, files) {
    if (typeof specifier !== 'string' || !specifier) return null;
    if (specifier.startsWith('::')) return null; // global/extern path
    const parts = specifier.split('::');
    const first = parts[0];
    if (first === 'std' || first === 'core' || first === 'alloc') return null;

    const cargo = findCargo(from, files);
    const crateSrc = cargo ? joinDir(cargo.dir, 'src') : 'src';
    const pkg = cargo?.name ?? null;

    let baseDir;
    let segments;
    if (first === 'crate' || (pkg && first === pkg)) {
      baseDir = crateSrc;
      segments = parts.slice(1);
    } else if (first === 'self') {
      baseDir = moduleDir(from);
      segments = parts.slice(1);
    } else if (first === 'super') {
      let ups = 0;
      while (parts[ups] === 'super') ups++;
      let dir = parentDir(from);
      if (dir === null) return null; // crate root has no parent
      for (let k = 1; k < ups; k++) {
        if (dir === '') return null;
        dir = dirname(dir);
      }
      baseDir = dir;
      segments = parts.slice(ups);
    } else {
      return null; // external crate
    }
    return resolveModulePath(baseDir, segments, files);
  },
};
