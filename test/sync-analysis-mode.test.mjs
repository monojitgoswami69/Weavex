// Regression tests for CW-08 (real runtime capability probes) and the ST-03
// cached-probe contract in src/analysis-mode.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectRuntimeCapabilities, clearRuntimeProbeCache, computeAnalysisCapability } from '../src/analysis-mode.mjs';

test('CW-08: capability probes report the actually installed analyzer modules', () => {
  clearRuntimeProbeCache();
  const caps = detectRuntimeCapabilities({ bypassCache: true });
  // In this repository web-tree-sitter, tree-sitter-wasms and typescript are
  // installed dependencies; the probe must load them for real, not hardcode.
  assert.equal(caps.treeSitter, true);
  assert.equal(caps.typescript, true);
  assert.equal(typeof caps.pythonAvailable, 'boolean');
});

test('CW-08: probes report false when the modules cannot be resolved/loaded', async (t) => {
  const isolated = mkdtempSync(join(tmpdir(), 'weavex-caps-isolated-'));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  // Copy the module into a directory with no node_modules: require.resolve must
  // fail and the caps must reflect that instead of hardcoded true.
  const source = readFileSync(new URL('../src/analysis-mode.mjs', import.meta.url), 'utf8');
  const copy = join(isolated, 'analysis-mode.mjs');
  writeFileSync(copy, source);
  const mod = await import(pathToFileURL(copy).href);
  const caps = mod.detectRuntimeCapabilities({ bypassCache: true });
  assert.equal(caps.treeSitter, false, 'tree-sitter must be probed, not assumed');
  assert.equal(caps.typescript, false, 'typescript must be probed, not assumed');
});

test('ST-03: repeated capability probes are cached; clearRuntimeProbeCache resets', () => {
  clearRuntimeProbeCache();
  const files = { 'main.py': 'def x():\n    return 1\n' };
  const a = computeAnalysisCapability(files, { analysisMode: 'auto' });
  const b = computeAnalysisCapability(files, { analysisMode: 'auto' });
  assert.equal(a.capabilityKey, b.capabilityKey);
  assert.deepEqual(a.runtime, b.runtime, 'cached probe returns the same capability object');
  clearRuntimeProbeCache();
  const c = computeAnalysisCapability(files, { analysisMode: 'auto' });
  assert.equal(c.capabilityKey, a.capabilityKey, 'probe results stay deterministic');
});

test('ST-03: JS-only repositories never probe Python', () => {
  const cap = computeAnalysisCapability({ 'index.ts': 'export const x = 1;' }, {
    analysisMode: 'auto', pythonBin: '/nonexistent/python',
  });
  assert.equal(cap.hasPython, false);
  assert.equal(cap.runtime, null);
});