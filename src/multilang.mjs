/**
 * Multi-language engine registry + generic edge construction.
 *
 * Each language module (src/lang/<id>.mjs) default-exports:
 *   { id, extensions, extract(file, source, root) -> {definitions, imports, calls, heritage},
 *     resolveImport(from, specifier, files) -> file | null }
 *
 * The structural pipeline (structural.mjs) parses these languages with the
 * bundled tree-sitter wasm, then this module turns call sites + heritage into
 * provenance-tagged edges. Resolution is receiver/qualifier-aware and
 * precision-first:
 *   - a call whose receiver/qualifier maps to an external/stdlib package is
 *     never bound to a local namesake (recorded as unresolved-external);
 *   - ambiguous names are disambiguated by same-file / same-package / class
 *     scope / import target / arity, and only bound when one candidate wins;
 *   - test-file targets are not bound from production callers;
 *   - heritage (extends/implements) resolves the owning class cross-file and
 *     emits an edge to an external concept node when the base has no local
 *     definition, instead of dropping the fact.
 * Every dropped/ambiguous/external call or heritage fact is logged in
 * `unresolved` (provenance UNRESOLVED) rather than discarded silently.
 *
 * A same-file call target is EXTRACTED; a cross-file match is INFERRED
 * (name/scope-based, not type-bound). Full receiver-type inference is out of
 * scope; unresolved entries make the remaining uncertainty visible.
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

// --- content-aware .h discrimination -------------------------------------
// `.h` is ambiguous: C and C++ share the extension. Route by content so C++
// headers (fmt's whole API) use the cpp grammar/engine while pure-C headers
// (sds.h with C99 flexible array members) stay C. Extension-only routing is
// preserved by extraLanguageFor() for callers without source text.
function stripCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

const CPP_STD_HEADER = /#\s*include\s*<(iostream|vector|string|map|set|unordered_map|unordered_set|memory|algorithm|functional|utility|type_traits|cstdint|cstdio|cstdlib|cstring|cassert|cmath|array|deque|list|queue|stack|tuple|chrono|mutex|thread|atomic|fstream|sstream|iomanip|stdexcept|exception|typeinfo|new|limits|iterator|numeric|random|regex|bitset|complex|locale|system_error|future|condition_variable|initializer_list|any|optional|variant|string_view|charconv|filesystem|span|bit|compare|concepts|coroutine|ranges|format|source_location|stop_token|syncstream|barrier|latch|semaphore)>/;
const CPP_MARKER = /\b(class|namespace|template|typename|constexpr|nullptr|noexcept|decltype|static_assert|virtual|override)\b|::|\bpublic\s*:|\bprivate\s*:|\bprotected\s*:|\benum\s+class\b|\bstatic_cast\b|\bdynamic_cast\b|\breinterpret_cast\b|\bconst_cast\b|\busing\s+\w+\s*=/;

export function looksLikeCpp(source) {
  if (!source) return false;
  if (CPP_STD_HEADER.test(source)) return true;
  if (/extern\s*"C"/.test(source)) return true;
  return CPP_MARKER.test(stripCommentsAndStrings(source));
}

/** Effective language for a file, sniffing `.h` content when source is given. */
export function detectLanguage(file, source) {
  const ext = extraLanguageFor(file);
  if (ext === 'c' && file.toLowerCase().endsWith('.h') && typeof source === 'string') {
    return looksLikeCpp(source) ? 'cpp' : 'c';
  }
  return ext;
}

// --- resolution helpers ---------------------------------------------------
const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const firstIdent = (s) => (typeof s === 'string' ? (s.match(/^[A-Za-z_$][\w$]*/) ?? [null])[0] : null);
const lastSegment = (s) => (typeof s === 'string' ? s.split('.').pop().split('(')[0].trim() : null);
const byLine = (a, b) => (a.line ?? 0) - (b.line ?? 0) || a.id.localeCompare(b.id);

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec|specs|testing)(\/|$)/i;
const TEST_FILE = /(^|\/)(test_[^/]+|[^/]+_test|[^/]+_tests|[^/]+Test|[^/]+Tests|[^/]+_spec)\.(go|rs|java|c|cc|cpp|cxx|h|hpp|hh|mjs|js|ts|py)$/;
function isTestFile(file) {
  return TEST_PATH.test(file) || TEST_FILE.test(file);
}

// Common libc / C-runtime function names. A call to one of these with no
// same-file definition is external (e.g. fopen in os.cc must not bind to a
// test mock); the audit convention treats honest-absent as correct.
const LIBC = new Set(('malloc calloc realloc free memcpy memmove memset memcmp strlen strcpy strncpy strcat strncat strcmp strncmp strchr strrchr strstr strtok sprintf snprintf vsprintf vsnprintf sscanf printf fprintf vprintf putchar puts fputs fgets getline fopen fclose fread fwrite fseek ftell fflush remove rename tmpfile tmpnam setvbuf setbuf scanf fscanf isspace isalpha isdigit isalnum isprint isupper islower toupper tolower isxdigit iscntrl ispunct isgraph abs labs div ldiv atoi atol atof strtol strtoul strtod strtoll strtoull rand srand exit abort atexit getenv system qsort bsearch clock time difftime mktime strftime localtime gmtime asctime ctime assert errno signal raise longjmp setjmp va_start va_end va_copy va_arg offsetof sizeof assert static_assert sysconf fstat stat lstat open close read write lseek dup dup2 fork exec execl execv execve wait waitpid pipe socket bind listen accept connect send recv shutdown getcwd chdir mkdir rmdir opendir readdir closedir dlopen dlsym dlclose perror strerror strtol abort aligned_alloc posix_memalign memalign strcasecmp strncasecmp strnlen strsep getline getdelim fgetln fputc fgetc ungetc feof ferror clearerr fileno fdopen popen pclose getline wcslen wcscpy mbsrtowcs wcsrtombs').split(/\s+/));

// java.lang types implicitly imported into every Java compilation unit.
const JAVA_LANG = new Set(('System String Math Objects Integer Long Double Float Boolean Character Byte Short Number Void Thread ThreadLocal Runnable Comparable Iterable CharSequence StringBuilder StringBuffer AbstractStringBuilder Class ClassLoader Package Enum Process ProcessBuilder Runtime StackTraceElement Throwable Exception Error RuntimeException IllegalArgumentException IllegalStateException NullPointerException IndexOutOfBoundsException ArrayIndexOutOfBoundsException StringIndexOutOfBoundsException UnsupportedOperationException ArithmeticException ClassCastException CloneNotSupportedException InterruptedException ReflectiveOperationException AutoCloseable Appendable Readable SafeVarargs Override Deprecated SuppressWarnings FunctionalInterface').split(/\s+/));

// Rust std/core prelude traits & types that are external unless shadowed by a
// local definition or an explicit local `use`.
const RUST_PRELUDE = new Set(('Display Debug Formatter From Into TryFrom TryInto Iterator DoubleEndedIterator ExactSizeIterator Extend IntoIterator Clone Copy Send Sync Sized Drop Deref DerefMut Add Sub Mul Div Rem Neg Not BitAnd BitOr BitXor Shl Shr AddAssign SubAssign MulAssign DivAssign Eq PartialEq Ord PartialOrd Hash Fn FnMut FnOnce ToString AsRef AsMut Borrow BorrowMut ToOwned Default Box Vec String Option Result Some None Ok Err Rc Arc Cell RefCell Mutex RwLock HashMap HashSet BTreeMap BTreeSet Cow Pin Future Poll Context Waker Write Read BufRead Seek Error StdError ToString PartialEq Eq Hash Debug Display').split(/\s+/));

const CPP_EXT_NS = new Set(['std', '__gnu_cxx', '__cxxabiv1', 'abi']);

function goModulePath(file, input) {
  const parts = file.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = [...parts.slice(0, i), 'go.mod'].join('/');
    if (Object.hasOwn(input, candidate)) {
      const m = input[candidate].match(/^\s*module\s+(\S+)/m);
      return m ? m[1] : null;
    }
  }
  return null;
}

function packageOf(file, input, lang) {
  const src = input[file];
  if (typeof src !== 'string') return null;
  if (lang === 'java') { const m = src.match(/^\s*package\s+([\w.]+)\s*;/m); return m ? m[1] : ''; }
  if (lang === 'go') { const m = src.match(/^\s*package\s+(\w+)/m); return m ? m[1] : null; }
  return null;
}

function rustCrateName(file, input) {
  const parts = file.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = [...parts.slice(0, i), 'Cargo.toml'].join('/');
    if (Object.hasOwn(input, candidate)) {
      const idx = input[candidate].indexOf('[package]');
      if (idx === -1) return null;
      const rest = input[candidate].slice(idx + '[package]'.length);
      const next = rest.search(/\n\s*\[/);
      const section = next === -1 ? rest : rest.slice(0, next);
      const m = section.match(/(?:^|\n)\s*name\s*=\s*["']([^"']+)["']/);
      return m ? m[1].replace(/-/g, '_') : null;
    }
  }
  return null;
}

/**
 * Build calls + extends/implements edges (and external concept nodes +
 * unresolved records) for extra-language files.
 * Returns { edges, nodes, unresolved }.
 */
export function buildCallHeritage(facts, input) {
  const nameIndex = new Map();
  const classIndex = new Map();
  const defById = new Map();
  for (const file of Object.keys(facts)) {
    for (const def of facts[file]?.definitions ?? []) {
      if (!def.name) continue;
      let list = nameIndex.get(def.name);
      if (!list) nameIndex.set(def.name, list = []);
      list.push(def);
      defById.set(def.id, def);
      if (def.type === 'class' || def.type === 'interface') {
        let cl = classIndex.get(def.name);
        if (!cl) classIndex.set(def.name, cl = []);
        cl.push(def);
      }
    }
  }

  const langOf = (file) => facts[file]?.language ?? detectLanguage(file, input[file] ?? '') ?? extraLanguageFor(file);
  const pkgCache = new Map();
  const pkgOf = (file) => {
    if (!pkgCache.has(file)) pkgCache.set(file, packageOf(file, input, langOf(file)));
    return pkgCache.get(file);
  };
  const crateCache = new Map();
  const crateOf = (file) => {
    if (!crateCache.has(file)) crateCache.set(file, rustCrateName(file, input));
    return crateCache.get(file);
  };

  const metaCache = new Map();
  function metaFor(file) {
    if (metaCache.has(file)) return metaCache.get(file);
    const lang = langOf(file);
    const cfg = extraConfig(lang);
    const imports = facts[file]?.imports ?? [];
    const importedFiles = new Set();
    const goAliases = new Map();
    const javaTypes = new Map();
    const javaWildcards = [];
    const rustUses = new Map();
    const systemIncludes = new Set();
    const modulePath = lang === 'go' ? goModulePath(file, input) : null;
    const crateName = lang === 'rust' ? crateOf(file) : null;
    for (const imp of imports) {
      const spec = imp.specifier;
      const target = cfg ? cfg.resolveImport(file, spec, input) : null;
      if (target) importedFiles.add(target);
      const external = !target;
      if (lang === 'go') {
        const alias = imp.alias || spec.split('/').pop();
        if (alias && alias !== '.' && alias !== '_') goAliases.set(alias, { spec, external, target });
      } else if (lang === 'java') {
        const s = String(spec).replace(/^static\s+/, '');
        if (s.endsWith('.*')) javaWildcards.push(s.slice(0, -2));
        else { const simple = s.split('.').pop(); if (simple) javaTypes.set(simple, { spec: s, external, target }); }
      } else if (lang === 'rust') {
        const root = String(spec).split('::')[0];
        const local = root === 'crate' || root === 'self' || root === 'super' || (crateName && root === crateName);
        const std = root === 'std' || root === 'core' || root === 'alloc';
        const alias = String(spec).split('::').pop();
        if (alias) rustUses.set(alias, { spec, external: std || (!local && !target) });
      } else if (lang === 'c' || lang === 'cpp') {
        if (imp.system || String(spec).startsWith('<')) systemIncludes.add(String(spec));
      }
    }
    const meta = {
      lang, importedFiles, goAliases, javaTypes, javaWildcards, rustUses, systemIncludes,
      modulePath, crateName, pkg: pkgOf(file), isTest: isTestFile(file), file,
    };
    metaCache.set(file, meta);
    return meta;
  }

  const edges = [];
  const externalNodes = new Map();
  const unresolved = [];
  const seenUnresolved = new Set();
  function addUnresolved(entry) {
    const key = JSON.stringify([entry.kind, entry.source, entry.file, entry.line, entry.callee, entry.base, entry.reason]);
    if (seenUnresolved.has(key)) return;
    seenUnresolved.add(key);
    unresolved.push({ ...entry, provenance: 'UNRESOLVED' });
  }
  function externalNode(lang, name, kind) {
    const id = `external:${lang}:${name}`;
    if (!externalNodes.has(id)) {
      externalNodes.set(id, {
        id, name, type: kind === 'implements' ? 'interface' : 'class',
        metadata: { external: true, language: lang, concept: true },
      });
    }
    return id;
  }

  // Why a call's receiver/qualifier is external (never bind a local namesake).
  function externalReason(call, lang, meta, candidates, file) {
    const recvRoot = firstIdent(call.receiver);
    if (lang === 'go') {
      if (recvRoot && meta.goAliases.has(recvRoot)) {
        const imp = meta.goAliases.get(recvRoot);
        if (imp.external) return `go-external-package:${recvRoot}`;
      }
      return null;
    }
    if (lang === 'java') {
      if (recvRoot && JAVA_LANG.has(recvRoot)) return `java.lang:${recvRoot}`;
      if (recvRoot && meta.javaTypes.has(recvRoot)) {
        const imp = meta.javaTypes.get(recvRoot);
        if (imp.external) return `java-external-import:${recvRoot}`;
      }
      return null;
    }
    if (lang === 'rust') {
      const q = call.qualifier;
      if (q) {
        const root = q.split('::')[0];
        if (root === 'std' || root === 'core' || root === 'alloc') return `rust-std:${root}`;
        if (root === 'crate' || root === 'self' || root === 'super' || (meta.crateName && root === meta.crateName)) return null;
        if (meta.rustUses.has(root)) { const u = meta.rustUses.get(root); if (u.external) return `rust-external-use:${root}`; return null; }
        if (classIndex.has(root)) return null; // local type shadows prelude
        if (RUST_PRELUDE.has(root)) return `rust-prelude:${root}`;
      }
      return null;
    }
    if (lang === 'cpp') {
      const q = call.qualifier;
      if (q) { const root = q.split('::')[0]; if (CPP_EXT_NS.has(root)) return `cpp-std-namespace:${root}`; }
    }
    if (lang === 'c' || lang === 'cpp') {
      if (LIBC.has(call.callee) && !candidates.some(d => d.file === file && d.type === 'function')) return `libc:${call.callee}`;
    }
    return null;
  }

  // Precision guards: reject candidates that would be false positives.
  function hardReject(d, call, lang, meta, file, sourceDef) {
    if (!meta.isTest && isTestFile(d.file)) return 'test-target';
    if (lang === 'rust' && call.receiver && !call.qualifier) {
      const root = firstIdent(call.receiver);
      const last = lastSegment(call.receiver);
      if (d.className) {
        if (root === 'self' || root === 'Self') {
          if (!sourceDef?.className || d.className !== sourceDef.className) return 'self-class-mismatch';
        } else {
          const matchesReceiver = d.className === last || (root && d.className.toLowerCase() === root.toLowerCase());
          const matchesSource = sourceDef?.className && d.className === sourceDef.className;
          const receiverIsLocalClass = root && classIndex.has(root) && classIndex.get(root).some(cd => cd.name === d.className);
          if (!matchesReceiver && !matchesSource && !receiverIsLocalClass) return 'receiver-mismatch';
        }
      }
    }
    if (lang === 'java' && call.receiver) {
      const root = firstIdent(call.receiver);
      if (root && /^[A-Z]/.test(root) && classIndex.has(root) && d.className && d.className !== root) return 'receiver-class-mismatch';
    }
    return null;
  }

  function samePackage(d, file, lang, meta) {
    // A Go package is a directory; a Java package is its declared name.
    if (lang === 'java') { const p = pkgOf(d.file); return p != null && p === meta.pkg; }
    return dirname(d.file) === dirname(file);
  }

  function score(d, call, lang, meta, file, sourceDef) {
    let s = 0;
    if (d.file === file) s += 100;
    if (samePackage(d, file, lang, meta)) s += 40;
    if (meta.importedFiles.has(d.file)) s += 50;
    const recvRoot = firstIdent(call.receiver);
    const recvLast = lastSegment(call.receiver);
    if (d.className) {
      if (sourceDef?.className && d.className === sourceDef.className) s += 80;
      if (recvLast && d.className === recvLast) s += 70;
      if (recvRoot && d.className.toLowerCase() === recvRoot.toLowerCase()) s += 55;
      if (call.qualifier && d.className === call.qualifier.split('::').pop()) s += 70;
    }
    if (call.qualifier && d.scope) {
      const qn = call.qualifier.split('::').join('.');
      if (d.scope === qn || d.scope.startsWith(qn + '.')) s += 65;
    }
    if (call.argc != null && d.arity != null && call.argc === d.arity) s += 30;
    if (!isTestFile(d.file)) s += 5;
    return s;
  }

  const isCrateRoot = (f) => /(^|\/)src\/(lib|main|mod)\.rs$/.test(f);
  function pickClass(cands, file, meta, lang) {
    if (!cands.length) return null;
    const sameFile = cands.filter(d => d.file === file).sort(byLine);
    if (sameFile.length) return sameFile[0];
    // Production references should not resolve to a test-file namesake when a
    // production definition exists.
    let pool = cands;
    if (!meta.isTest) { const nonTest = cands.filter(d => !isTestFile(d.file)); if (nonTest.length) pool = nonTest; }
    const imported = pool.filter(d => meta.importedFiles.has(d.file)).sort(byLine);
    if (imported.length) return imported[0];
    // Rust grouped `use crate::{Error, StdError}` collapses to the crate root;
    // prefer a crate-root definition over other modules when still ambiguous.
    if (lang === 'rust') { const root = pool.filter(d => isCrateRoot(d.file)).sort(byLine); if (root.length === 1) return root[0]; }
    if (pool.length === 1) return pool[0];
    return null; // ambiguous cross-file owner/base: stay honest
  }

  for (const file of Object.keys(facts)) {
    const f = facts[file];
    if (!f) continue;
    const lang = langOf(file);
    if (!extraConfig(lang)) continue;
    const meta = metaFor(file);

    for (const call of f.calls ?? []) {
      if (!call.source) continue;
      let candidates = nameIndex.get(call.callee) ?? [];
      // Go plain-identifier "calls" to a type are conversions, not calls.
      if (lang === 'go') candidates = candidates.filter(d => d.type === 'function');
      const ext = externalReason(call, lang, meta, candidates, file);
      if (ext) {
        addUnresolved({ kind: 'call', source: call.source, file, line: call.line, callee: call.callee, receiver: call.receiver, qualifier: call.qualifier, reason: 'external', detail: ext });
        continue;
      }
      if (!candidates.length) {
        addUnresolved({ kind: 'call', source: call.source, file, line: call.line, callee: call.callee, receiver: call.receiver, qualifier: call.qualifier, reason: 'no-definition' });
        continue;
      }
      const sourceDef = defById.get(call.source);
      const scored = [];
      let rejected = false;
      for (const d of candidates) {
        if (d.id === call.source) continue;
        if (hardReject(d, call, lang, meta, file, sourceDef)) { rejected = true; continue; }
        scored.push({ d, score: score(d, call, lang, meta, file, sourceDef) });
      }
      if (!scored.length) {
        addUnresolved({ kind: 'call', source: call.source, file, line: call.line, callee: call.callee, receiver: call.receiver, qualifier: call.qualifier, reason: rejected ? 'rejected' : 'no-definition', candidates: candidates.length });
        continue;
      }
      scored.sort((a, b) => b.score - a.score || a.d.id.localeCompare(b.d.id));
      const best = scored[0];
      if (scored.length > 1 && scored[1].score === best.score) {
        addUnresolved({ kind: 'call', source: call.source, file, line: call.line, callee: call.callee, receiver: call.receiver, qualifier: call.qualifier, reason: 'ambiguous', candidates: scored.length });
        continue;
      }
      edges.push({
        source: call.source, target: best.d.id, label: 'calls',
        provenance: best.d.file === file ? 'EXTRACTED' : 'INFERRED',
        file, line: call.line, detector: 'multilang',
      });
    }

    for (const h of f.heritage ?? []) {
      const ownerCands = classIndex.get(h.className) ?? [];
      const owner = pickClass(ownerCands, file, meta, lang);
      if (!owner) {
        addUnresolved({ kind: 'heritage', source: `class:${file}:${h.className}`, file, line: undefined, className: h.className, base: h.base, reason: ownerCands.length ? 'owner-ambiguous' : 'owner-missing' });
        continue;
      }
      const ownerMeta = metaFor(owner.file);
      // A class cannot extend/implement itself; a same-named base (e.g.
      // `class numpunct : public std::numpunct<Char>`) is an external concept.
      const baseCands = (classIndex.get(h.base) ?? []).filter(d => d.id !== owner.id);
      const base = pickClass(baseCands, owner.file, ownerMeta, lang);
      const label = h.kind === 'implements' ? 'implements' : 'extends';
      if (base) {
        edges.push({ source: owner.id, target: base.id, label, provenance: 'EXTRACTED', file: owner.file, line: owner.line, detector: 'multilang' });
      } else if (!baseCands.length) {
        const extId = externalNode(lang, h.base, h.kind);
        edges.push({ source: owner.id, target: extId, label, provenance: 'EXTRACTED', file: owner.file, line: owner.line, detector: 'multilang' });
      } else {
        addUnresolved({ kind: 'heritage', source: owner.id, file: owner.file, line: owner.line, className: h.className, base: h.base, reason: 'base-ambiguous', candidates: baseCands.length });
      }
    }
  }

  return { edges, nodes: [...externalNodes.values()], unresolved };
}

/** Back-compatible edge-only view (see buildCallHeritage for the full result). */
export function buildCallHeritageEdges(facts, input) {
  return buildCallHeritage(facts, input).edges;
}