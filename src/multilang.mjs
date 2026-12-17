/**
 * Multi-language engine registry + generic edge construction.
 *
 * Each language module (src/lang/<id>.mjs) default-exports:
 *   { id, extensions, extract(file, source, root) -> {definitions, imports, calls, heritage},
 *     resolveImport(from, specifier, files) -> file | null }
 *
 * The structural pipeline (structural.mjs) parses these languages with the
 * bundled tree-sitter wasm, then this module turns call sites + heritage into
 * provenance-tagged edges using a repository-wide unique-name index. A call to
 * a symbol defined in the same file is EXTRACTED; a cross-file unique-name match
 * is INFERRED (name-based, not type-bound); ambiguous names stay unresolved.
 */
import go from './lang/go.mjs';
import java from './lang/java.mjs';
import c from './lang/c.mjs';
import cpp from './lang/cpp.mjs';
import rust from './lang/rust.mjs';

export const EXTRA_LANGS = { go, java, c, cpp, rust };

const EXT_TO_LANG = new Map();
for (const cfg of Object.values(EXTRA_LANGS)) {
  for (const ext of cfg.extensions) EXT_TO_LANG.set(ext, cfg.id);
}

export function extraLanguageFor(file) {
  const lower = file.toLowerCase();
  for (const [ext, id] of EXT_TO_LANG) if (lower.endsWith(ext)) return id;
  return null;
}

export const extraConfig = (id) => EXTRA_LANGS[id] ?? null;

/** Build calls + extends/implements edges for extra-language files. */
export function buildCallHeritageEdges(facts, input) {
  const nameIndex = new Map();
  for (const file of Object.keys(facts)) {
    for (const def of facts[file]?.definitions ?? []) {
      if (!def.name) continue;
      let list = nameIndex.get(def.name);
      if (!list) nameIndex.set(def.name, list = []);
      list.push(def);
    }
  }
  const edges = [];
  for (const file of Object.keys(facts)) {
    const f = facts[file];
    if (!f) continue;
    for (const call of f.calls ?? []) {
      const candidates = nameIndex.get(call.callee) ?? [];
      if (candidates.length !== 1 || !call.source) continue;
      const target = candidates[0];
      if (target.id === call.source) continue;
      edges.push({
        source: call.source, target: target.id, label: 'calls',
        provenance: target.file === file ? 'EXTRACTED' : 'INFERRED',
        file, line: call.line, detector: 'multilang',
      });
    }
    for (const h of f.heritage ?? []) {
      const local = (f.definitions ?? []).find(d => d.name === h.className && (d.type === 'class' || d.type === 'interface'));
      const bases = nameIndex.get(h.base) ?? [];
      if (!local || bases.length !== 1) continue;
      edges.push({
        source: local.id, target: bases[0].id, label: h.kind === 'implements' ? 'implements' : 'extends',
        provenance: 'EXTRACTED', file, detector: 'multilang',
      });
    }
  }
  return edges;
}
