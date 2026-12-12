import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

const edgeSet = (result, label) => new Set(result.edges.filter((e) => e.label === label).map((e) => `${e.source} -> ${e.target}`));

test('extracts TS and TSX declarations, imports, aliases, and local/cross-file calls', () => {
  const graph = analyze({
    'src/math.ts': `export function add(a: number, b: number) { return a + b }\nexport const twice = (n: number) => add(n, n);`,
    'src/view.tsx': `import { add as sum } from './math';\nimport * as math from './math';\nexport function View() { return <div>{sum(1, 2)} {math.add(2, 3)}</div> }`,
    'src/local.ts': `function inner() {}\nexport function outer() { inner(); }`,
  });
  const functions = graph.nodes.filter((n) => n.type === 'function');
  assert.deepEqual(functions.map((n) => n.name).sort(), ['View', 'add', 'inner', 'outer', 'twice']);
  assert.ok(edgeSet(graph, 'imports').has('file:src/view.tsx -> file:src/math.ts'));
  assert.ok(edgeSet(graph, 'calls').has('function:src/view.tsx:View -> function:src/math.ts:add'));
  assert.ok(edgeSet(graph, 'calls').has('function:src/local.ts:outer -> function:src/local.ts:inner'));
});

test('reuses unchanged file facts but reparses edited files and drops deleted files', () => {
  const first = analyze({ 'a.ts': 'export function a() {}', 'b.ts': "import { a as renamed } from './a'; export function b() { renamed(); }" });
  const oldA = first._fileFacts['a.ts'];
  const second = analyze({ 'a.ts': 'export function a() { return 1 }', 'b.ts': firstSourceB }, first);
  assert.notEqual(second._fileFacts['a.ts'], oldA);
  assert.equal(second.nodes.find((n) => n.name === 'a').id, 'function:a.ts:a');
  assert.equal(second._fileFacts['b.ts'], first._fileFacts['b.ts']);
  assert.deepEqual(Object.keys(second.files), ['a.ts', 'b.ts']);
  assert.ok(edgeSet(second, 'calls').has('function:b.ts:b -> function:a.ts:a'));
});

test('reparses prior snapshots without the current cache version', () => {
  const first = analyze({ 'a.ts': 'export function a() {}' });
  const legacy = { ...first };
  delete legacy._analyzerVersion;
  const refreshed = analyze({ 'a.ts': 'export function a() {}' }, legacy);
  assert.notEqual(refreshed._fileFacts['a.ts'], first._fileFacts['a.ts']);
});

const firstSourceB = "import { a as renamed } from './a'; export function b() { renamed(); }";

test('handles renamed imports and relative module resolution with index files', () => {
  const graph = analyze({
    'lib/index.ts': 'export function run() {}',
    'app/main.ts': "import { run as start } from '../lib'; export function main() { start(); }",
  });
  assert.ok(edgeSet(graph, 'imports').has('file:app/main.ts -> file:lib/index.ts'));
  assert.ok(edgeSet(graph, 'calls').has('function:app/main.ts:main -> function:lib/index.ts:run'));
});

test('resolves local export aliases and named/default imports across files', () => {
  const graph = analyze({
    'lib/exports.ts': `function hidden() {}\nexport { hidden as publicName };\nexport default hidden;`,
    'app/use.ts': `import defaultFn from '../lib/exports';\nimport { publicName as renamed } from '../lib/exports';\nexport function use() { defaultFn(); renamed(); }`,
  });
  const calls = edgeSet(graph, 'calls');
  assert.ok(calls.has('function:app/use.ts:use -> function:lib/exports.ts:hidden'));
  assert.equal([...calls].length, 1);
});
