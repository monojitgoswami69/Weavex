import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';

const edgeSet = (result, label) => new Set(result.edges.filter((edge) => edge.label === label).map((edge) => `${edge.source} -> ${edge.target}`));

test('extracts structural definitions, containment, imports, and parse diagnostics from JS-family and Python files', async () => {
  const graph = await structural({
    'src/math.ts': 'export function add(a: number, b: number) { return a + b }\nexport const twice = (n: number) => add(n, n);',
    'src/view.tsx': "import { add as sum } from './math'; export function View() { return <div>{sum(1, 2)}</div> }",
    'pkg/util.py': 'def helper():\n    return 1\n\nclass Box:\n    def open(self):\n        return helper()\n',
    'pkg/main.py': 'from .util import helper\ndef main():\n    return helper()\n',
    'broken.js': 'function unfinished( {',
  });
  assert.deepEqual(graph.nodes.filter((node) => node.type === 'file').map((node) => node.id), [
    'file:broken.js', 'file:pkg/main.py', 'file:pkg/util.py', 'file:src/math.ts', 'file:src/view.tsx',
  ]);
  assert.ok(graph.nodes.some((node) => node.id === 'function:src/math.ts:add'));
  assert.ok(graph.nodes.some((node) => node.id === 'function:src/math.ts:twice'));
  assert.ok(graph.nodes.some((node) => node.id === 'function:pkg/util.py:Box.open'));
  assert.ok(edgeSet(graph, 'contains').has('file:src/math.ts -> function:src/math.ts:add'));
  assert.ok(edgeSet(graph, 'contains').has('class:pkg/util.py:Box -> function:pkg/util.py:Box.open'));
  assert.ok(edgeSet(graph, 'imports').has('file:src/view.tsx -> file:src/math.ts'));
  assert.ok(edgeSet(graph, 'imports').has('file:pkg/main.py -> file:pkg/util.py'));
  assert.ok(graph.diagnostics.some((diagnostic) => diagnostic.file === 'broken.js'));
  assert.ok(graph.edges.every((edge) => edge.provenance === 'EXTRACTED' && edge.label === edge.label.toLowerCase()));
});

test('reuses unchanged facts and incrementally reparses an edited file', async () => {
  const first = await structural({ 'a.ts': 'export function a() { return 1 }', 'b.ts': "import { a } from './a'; export function b() { return a(); }", 'bad.ts': 'function broken( {' });
  const unchanged = first._fileFacts['b.ts'];
  const next = await structural({ 'a.ts': 'const label = "😀"; export function a() { return 2 }', 'b.ts': "import { a } from './a'; export function b() { return a(); }", 'bad.ts': 'function broken( {' }, first);
  assert.notEqual(next._fileFacts['a.ts'], first._fileFacts['a.ts']);
  assert.equal(next._fileFacts['b.ts'], unchanged);
  assert.ok(edgeSet(next, 'contains').has('file:a.ts -> function:a.ts:a'));
  assert.deepEqual(Object.keys(next.files), ['a.ts', 'b.ts', 'bad.ts']);
  assert.ok(next.diagnostics.some((diagnostic) => diagnostic.file === 'bad.ts'));
});

test('recognizes anonymous default exports', async () => {
  const graph = await structural({ 'default.ts': 'export default function () {}' });
  assert.ok(graph.nodes.some((node) => node.id === 'function:default.ts:default'));
});
