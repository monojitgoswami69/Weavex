import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePython } from '../src/python.mjs';

// Fix #1: Pyright query starvation. The old pass capped queries at 120 and processed
// files alphabetically, so large repos spent the whole budget on the first few files
// and ~90% of files got zero semantic queries. Selection is now fair (per-file
// round-robin) and smart (cross-module self/cls instance chains prioritized over
// obvious stdlib/third-party heads), with a substantially raised but bounded cap.

const buildStarvedRepo = () => {
  const files = {
    'widget.py': 'class Widget:\n    pass\n',
    'svc.py': 'class Service:\n    def run(self):\n        return 1\n',
  };
  // 20 early-alphabet files, each with 10 unresolved self.w.nopeK() tier-0 candidates
  // (200 total, well above the old cap of 120). Under alphabetical order these would
  // exhaust the budget before any late file is queried.
  for (let i = 0; i < 20; i += 1) {
    const n = String(i).padStart(2, '0');
    let source = 'from widget import Widget\nclass C' + n + ':\n    def __init__(self):\n        self.w = Widget()\n';
    for (let k = 0; k < 10; k += 1) source += '    def m' + k + '(self):\n        self.w.nope' + k + '()\n';
    files['m' + n + '.py'] = source;
  }
  // Late-alphabet file with a RESOLVABLE constructor-assigned self.attr chain.
  files['z99.py'] = 'from svc import Service\nclass Z:\n    def __init__(self):\n        self.s = Service()\n    def go(self):\n        self.s.run()\n';
  return files;
};

test('a late-alphabet file is not starved of Pyright queries by earlier files', async () => {
  const graph = await analyzePython(buildStarvedRepo(), { mode: 'full' });
  assert.equal(graph.pyrightStatus, 'active', `Pyright should run: ${JSON.stringify(graph.diagnostics)}`);
  const edge = graph.edges.find((e) => e.label === 'calls' && e.source === 'function:z99.py:Z.go' && e.target === 'function:svc.py:Service.run');
  assert.ok(edge, 'late-alphabet self.s.run() must resolve (no query starvation)');
  assert.equal(edge.provenance, 'RESOLVED');
  assert.equal(edge.file, 'z99.py');
  assert.equal(edge.line, 6);
  assert.equal(graph.unresolved.filter((u) => u.file === 'z99.py' && u.name === 'self.s.run').length, 0);
});

test('self/cls instance chains are prioritized over external third-party heads', async () => {
  const files = {
    'svc.py': 'class Service:\n    def run(self):\n        return 1\n',
    // An early file flooded with external numpy-style dotted calls (tier 2). These must
    // not consume the budget ahead of a cross-module self chain in another file.
    'a_external.py': 'import numpy as np\ndef f():\n' + Array.from({ length: 40 }, (_, k) => '    np.fake' + k + '()\n').join(''),
    'z_chain.py': 'from svc import Service\nclass Z:\n    def __init__(self):\n        self.s = Service()\n    def go(self):\n        self.s.run()\n',
  };
  const graph = await analyzePython(files, { mode: 'full' });
  const edge = graph.edges.find((e) => e.label === 'calls' && e.source === 'function:z_chain.py:Z.go' && e.target === 'function:svc.py:Service.run');
  assert.ok(edge, 'self.s.run() must resolve even behind a flood of external calls');
  assert.equal(edge.provenance, 'RESOLVED');
});

test('query selection is deterministic across runs', async () => {
  const files = buildStarvedRepo();
  const a = await analyzePython(files, { mode: 'full' });
  const b = await analyzePython(files, { mode: 'full' });
  const key = (g) => g.edges.filter((e) => e.label === 'calls' && e.provenance === 'RESOLVED')
    .map((e) => `${e.source}->${e.target}@${e.line}`).sort();
  assert.deepEqual(key(a), key(b), 'resolved semantic edges must be deterministic');
});