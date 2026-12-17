/**
 * Execution context of source files.
 *
 * Statically classifies every source file as production runtime code or as part of
 * tests, fixtures, mocks, scripts, migrations or tooling, and records which runtime
 * it executes in. Relationships that only exist because of a test override, a mock
 * or a maintenance script are thereby kept apart from production behaviour.
 *
 * Derived from the file's path inside its application, the directives at the top of
 * the file, the modules it imports and, where several runtimes are possible, the
 * runtime of the files that import it. Nothing is executed. A file without a
 * context is unknown and must be treated as production.
 */
import path from 'node:path';
import { applicationModel, evidenceExclusion, isTestPath, ownerOf, parseScriptCommand } from './applications.mjs';

export const CONTEXT_MODEL_VERSION = 2;

const SOURCE_RE = /\.(?:[cm]?[jt]sx?|py|go|java|rs|c|h|cpp|cc|cxx|hpp|hh)$/i;
const JS_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const MOCK_DIR_RE = /(?:^|\/)(?:__mocks__|mocks)(?:\/|$)/i;
const MOCK_FILE_RE = /[.]mock[.][cm]?[jt]sx?$/i;
const FIXTURE_DIR_RE = /(?:^|\/)(?:fixtures?|__fixtures__|__stubs__)(?:\/|$)/i;
const TEST_FILE_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/i;
const TEST_NAME_RE = /^(?:e2e|smoke)[-_.]|[.](?:e2e|smoke)[.]/i;
const SETUP_NAME_RE = /^setupTests?[.]|^conftest[.]/i;
// A `test-*` file inside a tooling directory is a test script rather than a
// maintenance script; `generate-*`/`build-*` files create fixtures instead of being one.
const SCRIPT_TEST_RE = /^test[-_.]/i;
const FIXTURE_GENERATOR_RE = /^(?:build|create|generate|gen|make|refresh|update|sync|clean|run)[-_.]/i;
// Test bundles that a browser executes; every other test or script runs in Node.
const BROWSER_TEST_RE = /(?:^|\/)cypress(?:\/|$)|[.](?:stories|story)[.]/i;
const MIGRATION_RE = /(?:^|\/)(?:migrations?|alembic[/]versions)(?:\/|$)|[.]migration[.]/i;
const SCRIPT_DIR_RE = /(?:^|\/)(?:scripts|tools)(?:\/|$)/i;
// Launching a build script is tooling, not runtime code.
const BUILD_ROLE_RE = /^(?:pre|post)?build(?:$|[:/_-])/i;
const TOOL_CONFIG_RE = /^[\w-]+[.]config[.][cm]?[jt]sx?$/i;
const TOOL_NAMES = new Set([
  'next', 'vite', 'webpack', 'rollup', 'tailwind', 'postcss', 'eslint', 'prettier', 'jest', 'vitest', 'playwright',
  'cypress', 'babel', 'drizzle', 'prisma', 'stryker', 'karma', 'metro', 'tsup', 'biome', 'oxlint', 'nuxt', 'svelte',
  'astro', 'remix', 'vue', 'angular', 'stylelint', 'svgo', 'husky', 'lint-staged', 'commitlint', 'turbo',
]);
// Importing one of these ties a module to a server or Node runtime. Core modules that
// browser bundles polyfill are weaker evidence: they only decide a file that neither
// a directive nor an importing file places.
const SERVER_MODULE_RE = /^(?:node:[\w-]+|fs|child_process|net|http|https|http2|zlib|worker_threads|dns|tls|v8|vm|perf_hooks|async_hooks|next\/headers|next\/cache|next\/server|server-only|sharp|bcrypt|bcryptjs|jsonwebtoken|mongodb|mongoose|redis|ioredis|pg|mysql|mysql2|sqlite|sqlite3|better-sqlite3|firebase-admin|nodemailer|bullmq|@nestjs\/common|(?:@vercel|@node-rs|@aws-sdk|@google-cloud|@sendgrid)\/[\w.-]+)(?:\/|$)/;
const POLYFILL_MODULE_RE = /^(?:path|crypto|url|util|assert|events|stream|buffer|process|os)(?:\/|$)/;
const TYPE_IMPORT_RE = /(?:^|[^\w$])(?:import|export)\s+type\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const UI_MODULE_RE = /^(?:react|react-dom|vue|svelte|solid-js|preact|@angular|@solidjs|@testing-library|@storybook)(?:\/|$)/;
const BROWSER_GLOBAL_RE = /\b(?:window|document|localStorage|sessionStorage|navigator)\s*[.[]/;
const CLIENT_DIRECTIVE_RE = /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/;
const SERVER_DIRECTIVE_RE = /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*['"]use server['"]/;
const EDGE_RUNTIME_RE = /\bruntime\s*[:=]\s*['"]edge['"]/;
// App Router files that are server modules unless they opt into the client with a directive.
const NEXT_ROUTE_FILES = new Set([
  'page', 'layout', 'route', 'loading', 'error', 'not-found', 'global-error', 'template', 'default', 'forbidden',
  'unauthorized', 'opengraph-image', 'twitter-image', 'icon', 'apple-icon', 'sitemap', 'robots', 'manifest', 'viewport',
]);
const NEXT_PROXY_FILES = new Set(['middleware', 'proxy']);
const NODE_RUNTIMES = new Set(['node', 'server', 'worker']);
const TEST_CONFIG_RE = /^(?:vitest|vite|jest)[.]config[.][cm]?[jt]s$/i;
const SETUP_FIELD_RE = /\b(?:setupFiles|setupFilesAfterEnv|globalSetup)\s*:\s*\[([^\]]*)\]/g;
const STRING_LITERAL_RE = /['"]([^'"\n]+)['"]/g;
const IMPORT_RE = /(?:^|[^\w$])(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|^\s*import\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

const cleanPath = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const dirOf = (file) => path.posix.dirname(file);
const baseOf = (file) => path.posix.basename(file);
const stemOf = (file) => baseOf(file).replace(/\.[^.]+$/, '');
const withoutExt = (file) => file.replace(/\.[^/]+$/, '');
const isUnder = (root, file) => root === '' || file === root || file.startsWith(`${root}/`);
const localTo = (root, file) => (root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file);
const mapAdd = (map, key, value) => {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
};
// File maps arrive as plain objects or as Map instances, depending on the caller.
const fileEntries = (files) => (files instanceof Map ? [...files.entries()] : Object.entries(files ?? {}));

/** Import specifiers of a file, preferring cached structural facts over a text scan. */
function specifiersOf(file, text, facts) {
  const cached = facts?.[file]?.imports;
  if (Array.isArray(cached) && cached.length) return cached.map((entry) => String(entry.specifier ?? ''));
  const out = [];
  for (const match of text.matchAll(IMPORT_RE)) out.push(match[1] ?? match[2] ?? match[3] ?? '');
  return out;
}

/** Whether a relative import specifier names a file, ignoring its extension and directory index. */
function refersTo(specifier, from, target) {
  if (!specifier.startsWith('.')) return false;
  const base = cleanPath(path.posix.normalize(path.posix.join(dirOf(from), specifier)));
  const bases = [base, withoutExt(base)];
  if (/\.js$/.test(base)) bases.unshift(base.slice(0, -3));
  return bases.some((candidate) => [candidate, `${candidate}/index`].includes(withoutExt(target)));
}

/**
 * Category of a file from its path inside the application that owns it, so that a
 * project which itself lives under scripts/ or tests/ is not misclassified.
 */
function categoryOf(file, unit, isEntry) {
  const scope = unit ? localTo(unit.metadata.root, file) : file;
  const base = baseOf(file);
  const tooling = SCRIPT_DIR_RE.test(scope) || evidenceExclusion(scope) === 'tooling';
  if (MOCK_DIR_RE.test(scope) || MOCK_FILE_RE.test(base)) return 'mock';
  if (TEST_FILE_RE.test(base) || SETUP_NAME_RE.test(base) || (tooling && SCRIPT_TEST_RE.test(base))) return 'test';
  if (!(tooling && FIXTURE_GENERATOR_RE.test(base)) && (FIXTURE_DIR_RE.test(scope) || /fixture/i.test(base))) return 'fixture';
  if (isTestPath(scope) || TEST_NAME_RE.test(base)) return 'test';
  let category = 'production';
  if (MIGRATION_RE.test(scope)) category = 'migration';
  else if (tooling) category = 'script';
  else if (base === 'next-env.d.ts' || (TOOL_CONFIG_RE.test(base) && TOOL_NAMES.has(base.split('.')[0]))) category = 'config';
  // The entry point of a runnable unit is runtime code even when it lives in a
  // scripts/ directory; tests, fixtures and mocks never are.
  return category !== 'production' && isEntry ? 'production' : category;
}

/** Runtime a file proves for itself by its directives, location and imports; null when undecided. */
function ownRuntime(local, text, valueImports, unit, next) {
  const stem = stemOf(local);
  const serverOnly = valueImports.some((specifier) => SERVER_MODULE_RE.test(specifier));
  const inPublic = local.startsWith('public/');
  if (SERVER_DIRECTIVE_RE.test(text)) return 'server';
  if (CLIENT_DIRECTIVE_RE.test(text)) return 'browser';
  if (unit?.metadata.framework === 'cloudflare-workers') return 'edge';
  if (next) {
    const appDir = next.appDir && isUnder(next.appDir, local) ? next.appDir : null;
    const pagesDir = next.pagesDir && isUnder(next.pagesDir, local) ? next.pagesDir : null;
    // middleware/proxy sit at the unit root or in the src/ directory beside the app directory.
    const proxy = NEXT_PROXY_FILES.has(stem) && ['', 'src', 'source'].includes(dirOf(local));
    if ((appDir || pagesDir || proxy) && EDGE_RUNTIME_RE.test(text)) return 'edge';
    if (appDir && NEXT_ROUTE_FILES.has(stem)) return 'server';
    if (pagesDir && isUnder(`${pagesDir}/api`, local)) return 'server';
    if (proxy) return 'server';
    if (inPublic) return 'browser';
    return serverOnly ? 'server' : null;
  }
  if (serverOnly) return 'server';
  if (inPublic || unit?.metadata.runtime === 'browser' || unit?.metadata.framework === 'electron') return 'browser';
  if (unit?.metadata.runtime === 'node') return unit.metadata.kind === 'cli' ? 'node' : 'server';
  return null;
}

/** Runtime of a file that proves nothing by itself and inherits nothing from the files that import it. */
function fallbackRuntime(text, specifiers, unit, next, nodePolyfill) {
  if (next) return nodePolyfill ? 'server' : BROWSER_GLOBAL_RE.test(text) ? 'browser' : 'universal';
  return specifiers.some((specifier) => UI_MODULE_RE.test(specifier)) || BROWSER_GLOBAL_RE.test(text) ? 'browser' : 'universal';
}

const collapse = (runtimes) => {
  if (runtimes.size === 1) return runtimes.values().next().value;
  for (const runtime of runtimes) if (!NODE_RUNTIMES.has(runtime)) return 'universal';
  return 'server';
};

/** Whether code in one runtime can be affected by an override that lives in the other. */
export function runtimeCompatible(a, b) {
  if (!a || !b || a === b || a === 'universal' || b === 'universal') return true;
  return NODE_RUNTIMES.has(a) && NODE_RUNTIMES.has(b);
}

/**
 * Compute the execution context of every source file.
 *
 * @param {Record<string, string>} files Map of repo-relative file path to text content
 * @param {object} graph Graph with `graph._apps` (discovered when absent) and import edges
 * @returns {Record<string, { category: string, runtime: string }>}
 */
export function computeContexts(files, graph) {
  const model = applicationModel(files, graph);
  const appsById = new Map(model.applications.map((app) => [app.id, app]));

  // Files statically reachable from the entry point of a secondary worker process
  // run in that worker.
  const imported = new Map();
  for (const edge of graph?.edges ?? []) {
    if (edge.label !== 'imports' || !edge.target.startsWith('file:')) continue;
    if (!imported.has(edge.source)) imported.set(edge.source, []);
    imported.get(edge.source).push(edge.target);
  }
  const workerUnitByFile = new Map();
  for (const app of model.applications) {
    if (app.metadata.primary || app.metadata.kind !== 'worker') continue;
    const queue = app.metadata.entryPoints.map((entry) => `file:${entry.file}`);
    const seen = new Set();
    while (queue.length && seen.size < 5000) {
      const current = queue.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of imported.get(current) ?? []) {
        if (!seen.has(next) && isUnder(app.metadata.root, next.slice(5))) queue.push(next);
      }
    }
    for (const fileId of seen) {
      if (fileId.startsWith('file:') && !workerUnitByFile.has(fileId.slice(5))) workerUnitByFile.set(fileId.slice(5), app);
    }
  }

  const entries = new Map();
  const runtimeEntries = new Set();
  for (const app of model.applications) {
    for (const entry of app.metadata.entryPoints) {
      if (!entries.has(entry.file)) entries.set(entry.file, app);
      if (!BUILD_ROLE_RE.test(entry.role ?? '')) runtimeEntries.add(entry.file);
    }
  }
  const importers = new Map();
  for (const [source, targets] of imported) for (const target of targets) mapAdd(importers, target.slice(5), source.slice(5));

  const facts = graph?._fileFacts ?? {};
  const contexts = Object.create(null);
  const seeds = new Map();
  const pending = new Map();
  for (const [rawPath, content] of fileEntries(files)) {
    const file = cleanPath(rawPath);
    if (!file || !SOURCE_RE.test(file)) continue;
    const text = String(content ?? '');
    // A secondary worker that reaches the file describes the process it runs in;
    // otherwise the container application of its boundary does.
    const unit = workerUnitByFile.get(file) ?? appsById.get(ownerOf(model, file)) ?? null;
    const kind = unit?.metadata?.kind ?? null;
    const entryUnit = entries.get(file);
    const isEntry = runtimeEntries.has(file) && (!entryUnit || entryUnit.metadata.kind !== 'library');
    const category = categoryOf(file, unit, isEntry);
    const local = unit ? localTo(unit.metadata.root, file) : file;
    const specifiers = specifiersOf(file, text, facts);
    let runtime;
    if (!JS_RE.test(file)) runtime = kind === 'worker' ? 'worker' : 'python';
    else if (kind === 'worker') runtime = 'worker';
    else if (category !== 'production') runtime = BROWSER_TEST_RE.test(local) || specifiers.includes('cypress') ? 'browser' : 'node';
    else {
      const typeOnly = new Set([...text.matchAll(TYPE_IMPORT_RE)].map((match) => match[1]));
      const valueImports = specifiers.filter((specifier) => !typeOnly.has(specifier));
      const next = model.nextApps.find((app) => app.id === unit?.id) ?? null;
      runtime = ownRuntime(local, text, valueImports, unit, next);
      if (!runtime) pending.set(file, { text, specifiers, unit, next, typeOnly, nodePolyfill: valueImports.some((specifier) => POLYFILL_MODULE_RE.test(specifier)) });
      else seeds.set(file, runtime);
    }
    contexts[file] = { category, runtime };
  }

  // A file that proves no runtime by itself runs wherever the files that import it run;
  // importers of several runtimes leave it universal. Type-only imports move no code.
  const runtimes = new Map([...seeds].map(([file, runtime]) => [file, new Set([runtime])]));
  const typeOnlyTargets = (file) => {
    const info = pending.get(file);
    if (!info?.typeOnly.size) return new Set();
    return new Set((imported.get(`file:${file}`) ?? []).filter((target) => [...info.typeOnly].some((specifier) => refersTo(specifier, file, target.slice(5)))).map((target) => target.slice(5)));
  };
  const queue = [...seeds.keys()];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const skipped = typeOnlyTargets(current);
    for (const target of imported.get(`file:${current}`) ?? []) {
      const file = target.slice(5);
      if (!pending.has(file) || skipped.has(file)) continue;
      const set = runtimes.get(file) ?? new Set();
      let grew = false;
      for (const runtime of runtimes.get(current)) if (!set.has(runtime)) { set.add(runtime); grew = true; }
      if (grew) { runtimes.set(file, set); queue.push(file); }
    }
  }
  for (const [file, info] of pending) {
    const inherited = runtimes.get(file);
    contexts[file].runtime = inherited?.size ? collapse(inherited) : fallbackRuntime(info.text, info.specifiers, info.unit, info.next, info.nodePolyfill);
  }
  return contexts;
}

/** All execution contexts of a graph; empty when none were computed. */
export function contextsOf(graph) {
  return graph?._contexts ?? {};
}

/** Context of one file, or null when unknown (treat as production). */
export function contextOf(graph, file) {
  return graph?._contexts?.[file] ?? null;
}

/** Whether a file takes part in production runtime behaviour. */
export function isProductionFile(graph, file) {
  const context = contextOf(graph, file);
  return !context || context.category === 'production';
}

/** Attach each file's context to its node so clients can filter by it. */
export function applyContexts(builder, contexts) {
  for (const [file, context] of Object.entries(contexts)) {
    const node = builder.getNode(`file:${file}`);
    if (node) node.metadata = { ...(node.metadata ?? {}), context };
  }
}

/**
 * Entry processes that can load each file. An entry is the root module of a
 * process: an entry point of the application model, a test file, or a script
 * that is launched rather than imported. Besides static imports, a Node preload
 * declared by a package script and a setup file declared by test tool
 * configuration attach a module to an entry's process.
 *
 * @returns {{ entriesOf(file: string): Set<string>, unitOf(file: string): string | null,
 *   link(overrideFile: string, callerFile: string): { ok: true, via: string } | { ok: false, reason: string } }}
 */
export function entryReach(files, graph, contexts, edges = graph?.edges) {
  const model = applicationModel(files, graph);
  const sources = new Set(Object.keys(contexts ?? {}).filter((file) => JS_RE.test(file)));
  const importers = new Map();
  for (const edge of edges ?? []) {
    if (edge.label !== 'imports' || !edge.source.startsWith('file:') || !edge.target.startsWith('file:')) continue;
    if (sources.has(edge.target.slice(5))) mapAdd(importers, edge.target.slice(5), edge.source.slice(5));
  }

  const roots = new Set();
  const tests = [];
  for (const app of model.applications) {
    for (const entry of app.metadata.entryPoints ?? []) if (sources.has(entry.file)) roots.add(entry.file);
  }
  for (const file of sources) {
    if (contexts[file].category === 'test') { roots.add(file); tests.push(file); }
    else if (contexts[file].category !== 'production' && !importers.has(file)) roots.add(file);
  }

  // Files a launcher attaches to an entry without importing it.
  const preloads = new Map();
  const setups = new Map();
  const resolveLocal = (dir, token) => {
    if (typeof token !== 'string' || !/^[\w@/.:-]+$/.test(token) || token.includes('..')) return null;
    const base = cleanPath(path.posix.normalize(path.posix.join(dir || '.', token)));
    const candidates = [base, ...JS_EXTS.map((ext) => `${base}${ext}`), ...JS_EXTS.map((ext) => `${base}/index${ext}`)];
    return candidates.find((candidate) => sources.has(candidate)) ?? null;
  };
  const rootRelative = (dir, spec) => resolveLocal(dir, String(spec).replace(/^<rootDir>\//, ''));
  for (const [file, text] of fileEntries(files)) {
    const base = baseOf(cleanPath(file));
    const dir = dirOf(cleanPath(file));
    if (base === 'package.json') {
      let manifest = null;
      try { manifest = JSON.parse(text); } catch { continue; }
      for (const command of Object.values(manifest?.scripts ?? {})) {
        if (typeof command !== 'string') continue;
        for (const segment of parseScriptCommand(command)) {
          if (segment.category !== 'language' || !segment.preloads?.length) continue;
          const entry = resolveLocal(segment.cwd ? path.posix.join(dir, segment.cwd) : dir, segment.targetToken);
          if (!entry) continue;
          roots.add(entry);
          for (const token of segment.preloads) {
            const preload = resolveLocal(dir, token);
            if (preload) mapAdd(preloads, preload, entry);
          }
        }
      }
      for (const key of ['setupFiles', 'setupFilesAfterEnv']) {
        for (const spec of Array.isArray(manifest.jest?.[key]) ? manifest.jest[key] : []) {
          const setup = rootRelative(dir, spec);
          if (setup) mapAdd(setups, dir, setup);
        }
      }
    } else if (TEST_CONFIG_RE.test(base)) {
      for (const match of text.matchAll(SETUP_FIELD_RE)) {
        for (const spec of match[1].matchAll(STRING_LITERAL_RE)) {
          const setup = rootRelative(dir, spec[1]);
          if (setup) mapAdd(setups, dir, setup);
        }
      }
    }
  }
  // Each test file belongs to the nearest configuration that declares setup files.
  // Precompute test -> nearest setup ONCE (ST-07: was re-scanned per visited node).
  const setupDirs = [...setups.keys()];
  const setupOf = (test) => {
    let best = null;
    for (const dir of setupDirs) if (isUnder(dir, test) && (best === null || dir.length > best.length)) best = dir;
    return best === null ? new Set() : setups.get(best);
  };

  // file -> entries attached without an import (preloads and test setups), built once.
  const attached = new Map();
  for (const [file, entries] of preloads) for (const entry of entries) mapAdd(attached, file, entry);
  for (const test of tests) for (const setup of setupOf(test)) mapAdd(attached, setup, test);

  // Forward "loader -> loaded" adjacency: imports plus launcher attachments.
  const loads = new Map();
  for (const [target, sources] of importers) for (const source of sources) mapAdd(loads, source, target);
  for (const [file, entries] of attached) for (const entry of entries) mapAdd(loads, entry, file);

  // One reverse propagation from every root computes entriesOf for ALL files at
  // once: a file's entry set is exactly the roots that can load it (ST-07: was a
  // per-file DFS with per-node attachment scans, cubic on test-heavy repos).
  const entriesByFile = new Map();
  const queue = [];
  for (const root of roots) {
    entriesByFile.set(root, new Set([root]));
    queue.push(root);
  }
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const currentEntries = entriesByFile.get(current);
    for (const next of loads.get(current) ?? []) {
      let set = entriesByFile.get(next);
      let grew = false;
      if (!set) { set = new Set(); entriesByFile.set(next, set); grew = true; }
      for (const entry of currentEntries) if (!set.has(entry)) { set.add(entry); grew = true; }
      if (grew) queue.push(next);
    }
  }
  const emptyEntries = new Set();
  const entriesOf = (file) => entriesByFile.get(file) ?? emptyEntries;
  return {
    entriesOf,
    unitOf: (file) => ownerOf(model, file),
    // A caller shares an execution context with an override when both run in one
    // runtime and one entry process can load both.
    link(overrideFile, callerFile) {
      if (!runtimeCompatible(contexts[overrideFile]?.runtime, contexts[callerFile]?.runtime)) return { ok: false, reason: 'runtime-mismatch' };
      if (overrideFile === callerFile) return { ok: true, via: 'same-file' };
      let via = null;
      for (const entry of entriesOf(overrideFile)) {
        if (!entriesOf(callerFile).has(entry)) continue;
        via ??= (preloads.get(overrideFile) ?? new Set()).has(entry) ? 'preload' : 'entry';
      }
      return via ? { ok: true, via } : { ok: false, reason: 'no-shared-entry' };
    },
  };
}
