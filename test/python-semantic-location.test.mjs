import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePython } from '../src/python.mjs';
import { analyze } from '../src/analyze.mjs';

const edgesWith = (graph, label) => graph.edges.filter((edge) => edge.label === label);

// Fix #2/#3: every resolved import and call edge must carry its source location
// (file + line). Previously full-mode imports lost file/line/evidence and new
// semantic call edges (AST + Pyright) were emitted without a file.

test('semantic import edges carry file and line', async () => {
  const graph = await analyzePython({
    'lib/math.py': 'def add(a, b):\n    return a + b\n',
    'app/main.py': 'from lib.math import add\ndef run():\n    return add(1, 2)\n',
  });
  const imports = edgesWith(graph, 'imports');
  assert.ok(imports.length > 0);
  for (const edge of imports) {
    assert.equal(edge.file, 'app/main.py', `import edge missing file: ${JSON.stringify(edge)}`);
    assert.equal(edge.line, 1, `import edge missing line: ${JSON.stringify(edge)}`);
  }
});

test('semantic AST call edges carry file and line', async () => {
  const graph = await analyzePython({
    'app/main.py': 'def helper():\n    return 1\ndef run():\n    helper()\n',
  });
  const call = edgesWith(graph, 'calls').find((e) => e.source === 'function:app/main.py:run' && e.target === 'function:app/main.py:helper');
  assert.ok(call, 'expected run -> helper call edge');
  assert.equal(call.file, 'app/main.py');
  assert.equal(call.line, 4);
});

test('Pyright-resolved call edges carry file and line', async () => {
  const graph = await analyzePython({
    'lib/worker.py': 'class Worker:\n    def execute(self) -> None:\n        pass\n',
    'app/main.py': 'from lib.worker import Worker\ndef run(worker: Worker) -> None:\n    worker.execute()\n',
  });
  const call = edgesWith(graph, 'calls').find((e) => e.source === 'function:app/main.py:run' && e.target === 'function:lib/worker.py:Worker.execute' && e.provenance === 'RESOLVED');
  assert.ok(call, 'expected Pyright-resolved worker.execute edge');
  assert.equal(call.file, 'app/main.py', 'Pyright edge must carry the call-site file');
  assert.equal(call.line, 3, 'Pyright edge must carry the call-site line');
});

test('full-mode reconcile preserves import location (no metadata regression)', async () => {
  const graph = await analyze({
    'lib/math.py': 'def add(a, b):\n    return a + b\n',
    'app/main.py': 'from lib.math import add\ndef run():\n    return add(1, 2)\n',
  }, null, null, { analysisMode: 'full' });
  const imports = edgesWith(graph, 'imports').filter((e) => e.source === 'file:app/main.py' && e.target === 'file:lib/math.py');
  assert.ok(imports.length > 0, 'expected app/main.py -> lib/math.py import edge');
  for (const edge of imports) {
    assert.equal(edge.file, 'app/main.py', `reconciled import lost file: ${JSON.stringify(edge)}`);
    assert.equal(edge.line, 1, `reconciled import lost line: ${JSON.stringify(edge)}`);
  }
});

test('full-mode semantic call edges keep file and line through reconcile', async () => {
  const graph = await analyze({
    'app/main.py': 'def helper():\n    return 1\ndef run():\n    helper()\n    helper()\n',
  }, null, null, { analysisMode: 'full' });
  const calls = edgesWith(graph, 'calls').filter((e) => e.source === 'function:app/main.py:run' && e.target === 'function:app/main.py:helper');
  assert.ok(calls.length > 0);
  assert.ok(calls.every((e) => e.file === 'app/main.py' && Number.isInteger(e.line)), `call edge missing location: ${JSON.stringify(calls)}`);
});