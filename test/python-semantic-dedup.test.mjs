import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePython } from '../src/python.mjs';
import { reconcilePythonSemantic } from '../src/structural-python.mjs';
import { analyze } from '../src/analyze.mjs';

const edgesWith = (graph, label) => graph.edges.filter((edge) => edge.label === label);
const callUnresolved = (graph) => (graph.unresolved ?? []).filter((u) => u.kind === 'call');

// Fix #4: dedup/suppress at the exact call site. Repeated calls to the same target
// on different lines must each keep their own resolved site, so site-exact unresolved
// suppression clears every one of them instead of leaving phantom unresolved entries.

test('repeated same-target calls keep per-site edges and leave no phantom unresolved', async () => {
  const graph = await analyzePython({
    'app.py': 'class Repo:\n    def save(self):\n        return 1\n    def run(self):\n        self.save()\n        self.save()\n        self.save()\n',
  });
  const calls = edgesWith(graph, 'calls').filter((e) => e.source === 'function:app.py:Repo.run' && e.target === 'function:app.py:Repo.save');
  const lines = calls.map((e) => e.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [5, 6, 7], `expected three per-site call edges, got ${JSON.stringify(lines)}`);
  assert.equal(callUnresolved(graph).filter((u) => u.name === 'self.save').length, 0, 'phantom self.save unresolved survived');
});

test('full-mode reconcile leaves no phantom unresolved for repeated resolved calls', async () => {
  const graph = await analyze({
    'app.py': 'class Repo:\n    def save(self):\n        return 1\n    def run(self):\n        self.save()\n        self.save()\n        self.save()\n',
  }, null, null, { analysisMode: 'full' });
  const phantom = callUnresolved(graph).filter((u) => u.from === 'function:app.py:Repo.run' && u.name === 'self.save');
  assert.equal(phantom.length, 0, `phantom unresolved survived reconcile: ${JSON.stringify(phantom)}`);
});

test('reconcile suppresses unresolved at every resolved site (site-exact, not last-line)', () => {
  const graph = {
    nodes: [],
    edges: [
      { source: 'function:app.py:Repo.run', target: 'function:app.py:Repo.save', label: 'calls', provenance: 'EXTRACTED', file: 'app.py', line: 5 },
      { source: 'function:app.py:Repo.run', target: 'function:app.py:Repo.save', label: 'calls', provenance: 'EXTRACTED', file: 'app.py', line: 6 },
      { source: 'function:app.py:Repo.run', target: 'function:app.py:Repo.save', label: 'calls', provenance: 'EXTRACTED', file: 'app.py', line: 7 },
    ],
    unresolved: [],
    diagnostics: [],
  };
  const semantic = {
    pythonStatus: 'active',
    nodes: [],
    edges: [
      { source: 'function:app.py:Repo.run', target: 'function:app.py:Repo.save', label: 'calls', provenance: 'RESOLVED', file: 'app.py', line: 5 },
      { source: 'function:app.py:Repo.run', target: 'function:app.py:Repo.save', label: 'calls', provenance: 'RESOLVED', file: 'app.py', line: 6 },
      { source: 'function:app.py:Repo.run', target: 'function:app.py:Repo.save', label: 'calls', provenance: 'RESOLVED', file: 'app.py', line: 7 },
    ],
    unresolved: [
      { file: 'app.py', line: 5, kind: 'call', name: 'self.save', from: 'function:app.py:Repo.run' },
      { file: 'app.py', line: 6, kind: 'call', name: 'self.save', from: 'function:app.py:Repo.run' },
      { file: 'app.py', line: 7, kind: 'call', name: 'self.save', from: 'function:app.py:Repo.run' },
    ],
    meta: {},
    diagnostics: [],
  };
  reconcilePythonSemantic(graph, { 'app.py': '' }, semantic, null);
  const phantom = callUnresolved(graph).filter((u) => u.name === 'self.save');
  assert.equal(phantom.length, 0, `site-exact suppression should clear all three sites: ${JSON.stringify(phantom)}`);
});

// Fix #5: duplicate unresolved entries (same kind+file+line+name+from) are deduped.

test('reconcile dedups duplicate unresolved entries across structural and semantic', () => {
  const dup = { file: 'a.py', line: 3, kind: 'call', name: 'os.getcwd', from: 'function:a.py:run' };
  const graph = { nodes: [], edges: [], unresolved: [{ ...dup }], diagnostics: [] };
  const semantic = {
    pythonStatus: 'active',
    nodes: [],
    edges: [],
    unresolved: [{ ...dup }, { file: 'a.py', line: 4, kind: 'call', name: 'os.getcwd', from: 'function:a.py:run' }],
    meta: {},
    diagnostics: [],
  };
  reconcilePythonSemantic(graph, { 'a.py': '' }, semantic, null);
  const calls = callUnresolved(graph);
  assert.equal(calls.length, 2, `expected deduped unresolved (line 3 once + line 4), got ${JSON.stringify(calls)}`);
  assert.equal(calls.filter((u) => u.line === 3).length, 1);
  assert.equal(calls.filter((u) => u.line === 4).length, 1);
});

test('analyzePython dedups exact duplicate unresolved entries', async () => {
  const graph = await analyzePython({
    'a.py': 'import os\ndef run():\n    os.getcwd()\n    os.getcwd()\n',
  });
  const seen = new Set();
  for (const u of graph.unresolved) {
    const k = `${u.kind}\0${u.file}\0${u.line}\0${u.name}\0${u.from ?? ''}`;
    assert.ok(!seen.has(k), `duplicate unresolved entry: ${JSON.stringify(u)}`);
    seen.add(k);
  }
});