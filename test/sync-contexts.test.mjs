// Regression test for ST-07: entryReach must stay equivalent to the original
// per-file DFS semantics (baseline af355f3, embedded below as an oracle) while
// scaling near-linearly on test-heavy repositories.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { applicationModel, ownerOf, parseScriptCommand } from '../src/applications.mjs';
import { computeContexts, entryReach, runtimeCompatible } from '../src/contexts.mjs';

const JS_RE = /\.(?:[cm]?[jt]sx?)$/i;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const TEST_CONFIG_RE = /^(?:vitest|vite|jest)[.]config[.][cm]?[jt]s$/i;
const SETUP_FIELD_RE = /\b(?:setupFiles|setupFilesAfterEnv|globalSetup)\s*:\s*\[([^\]]*)\]/g;
const STRING_LITERAL_RE = /['"]([^'"\n]+)['"]/g;
const cleanPath = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const dirOf = (file) => path.posix.dirname(file);
const baseOf = (file) => path.posix.basename(file);
const isUnder = (root, file) => root === '' || file === root || file.startsWith(`${root}/`);
const mapAdd = (map, key, value) => {
  let values = map.get(key);
  if (!values) map.set(key, values = new Set());
  values.add(value);
};
const fileEntries = (files) => (files instanceof Map ? [...files.entries()] : Object.entries(files ?? {}));

function originalEntryReach(files, graph, contexts, edges = graph?.edges) {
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
  const setupOf = (test) => {
    let best = null;
    for (const dir of setups.keys()) if (isUnder(dir, test) && (best === null || dir.length > best.length)) best = dir;
    return best === null ? new Set() : setups.get(best);
  };
  const attachedEntries = (file) => {
    const found = new Set(preloads.get(file) ?? []);
    for (const test of tests) if (setupOf(test).has(file)) found.add(test);
    return found;
  };

  const memo = new Map();
  const entriesOf = (file) => {
    if (memo.has(file)) return memo.get(file);
    const found = new Set();
    const seen = new Set([file]);
    const stack = [file];
    while (stack.length) {
      const current = stack.pop();
      if (roots.has(current)) found.add(current);
      for (const loader of [...(importers.get(current) ?? []), ...attachedEntries(current)]) {
        if (!seen.has(loader)) { seen.add(loader); stack.push(loader); }
      }
    }
    memo.set(file, found);
    return found;
  };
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


function buildRepo(n, { nested = false, preload = false } = {}) {
  const files = Object.create(null);
  const edges = [];
  const manifest = { name: 'demo', main: 'index.js', scripts: { test: 'jest' } };
  if (preload) manifest.scripts.dev = 'node --require ./scripts/preload.js index.js';
  files['package.json'] = JSON.stringify(manifest);
  files['jest.config.js'] = 'module.exports = { setupFilesAfterEnv: ["<rootDir>/test/setupTests.js"] };';
  files['test/setupTests.js'] = 'global.beforeEach = () => {};';
  files['index.js'] = 'import "./src/mod-0";';
  edges.push({ source: 'file:index.js', target: 'file:src/mod-0.js', label: 'imports' });
  if (preload) files['scripts/preload.js'] = 'global.preloaded = true;';
  if (nested) {
    files['test/unit/jest.config.js'] = 'module.exports = { setupFiles: ["<rootDir>/setupLocal.js"] };';
    files['test/unit/setupLocal.js'] = 'global.local = true;';
  }
  for (let i = 0; i < n; i++) {
    files[`src/mod-${i}.js`] = `export const v${i} = ${i};` + (i + 1 < n ? `\nimport "./mod-${i + 1}";` : '');
    if (i + 1 < n) edges.push({ source: `file:src/mod-${i}.js`, target: `file:src/mod-${i + 1}.js`, label: 'imports' });
    const testDir = nested && i % 2 === 0 ? 'test/unit' : 'test';
    const testFile = `${testDir}/mod-${i}.test.js`;
    files[testFile] = `import "${'../'.repeat(testDir.split('/').length)}src/mod-${i}";\ntest("v", () => {});`;
    edges.push({ source: `file:${testFile}`, target: `file:src/mod-${i}.js`, label: 'imports' });
  }
  const graph = { nodes: [], edges, files: {} };
  const contexts = computeContexts(files, graph);
  return { files, graph, contexts };
}

test('ST-07: entryReach matches the original DFS oracle on mixed import/test/setup/preload graphs', () => {
  for (const opts of [{}, { nested: true }, { preload: true }, { nested: true, preload: true }]) {
    const { files, graph, contexts } = buildRepo(24, opts);
    const fast = entryReach(files, graph, contexts);
    const oracle = originalEntryReach(files, graph, contexts);
    for (const file of [...Object.keys(contexts), 'unknown/file.js', 'index.js']) {
      assert.deepEqual([...fast.entriesOf(file)].sort(), [...oracle.entriesOf(file)].sort(),
        `entriesOf(${file}) mismatch with opts=${JSON.stringify(opts)}`);
      assert.equal(fast.unitOf(file), oracle.unitOf(file));
    }
    // link() decisions must agree for a sample of override/caller pairs.
    const sample = Object.keys(contexts).filter((f) => /mod-(0|1|2)\./.test(f)).slice(0, 12);
    for (const a of sample) for (const b of sample) {
      assert.deepEqual(fast.link(a, b), oracle.link(a, b), `link(${a}, ${b})`);
    }
  }
});

test('ST-07: reachability scales near-linearly on test-heavy repositories', () => {
  const { files, graph, contexts } = buildRepo(500);
  const t0 = performance.now();
  const reach = entryReach(files, graph, contexts);
  let total = 0;
  for (const f of Object.keys(contexts)) total += reach.entriesOf(f).size;
  const ms = performance.now() - t0;
  assert.ok(total > 0, 'propagation must produce entries');
  // The original algorithm took ~2s at this size; allow generous headroom for CI.
  assert.ok(ms < 500, `entryReach took ${ms.toFixed(1)}ms at n=500 (cubic regression?)`);
});
