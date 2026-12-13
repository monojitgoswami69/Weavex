import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

const edgeSet = (result, label) => new Set(result.edges.filter((e) => e.label === label).map((e) => `${e.source} -> ${e.target}`));

test('extracts TS and TSX declarations, imports, aliases, and local/cross-file calls', async () => {
  const graph = await analyze({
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

test('reuses unchanged file facts but reparses edited files and drops deleted files', async () => {
  const first = await analyze({ 'a.ts': 'export function a() {}', 'b.ts': "import { a as renamed } from './a'; export function b() { renamed(); }" });
  const oldA = first._fileFacts['a.ts'];
  const second = await analyze({ 'a.ts': 'export function a() { return 1 }', 'b.ts': firstSourceB }, first);
  assert.notEqual(second._fileFacts['a.ts'], oldA);
  assert.equal(second.nodes.find((n) => n.name === 'a').id, 'function:a.ts:a');
  assert.equal(second._fileFacts['b.ts'], first._fileFacts['b.ts']);
  assert.deepEqual(Object.keys(second.files), ['a.ts', 'b.ts']);
  assert.ok(edgeSet(second, 'calls').has('function:b.ts:b -> function:a.ts:a'));
});

test('reparses prior snapshots without the current cache version', async () => {
  const first = await analyze({ 'a.ts': 'export function a() {}' });
  const legacy = { ...first };
  delete legacy._structuralVersion;
  const refreshed = await analyze({ 'a.ts': 'export function a() {}' }, legacy);
  assert.notEqual(refreshed._fileFacts['a.ts'], first._fileFacts['a.ts']);
});

const firstSourceB = "import { a as renamed } from './a'; export function b() { renamed(); }";

test('handles renamed imports and relative module resolution with index files', async () => {
  const graph = await analyze({
    'lib/index.ts': 'export function run() {}',
    'app/main.ts': "import { run as start } from '../lib'; export function main() { start(); }",
  });
  assert.ok(edgeSet(graph, 'imports').has('file:app/main.ts -> file:lib/index.ts'));
  assert.ok(edgeSet(graph, 'calls').has('function:app/main.ts:main -> function:lib/index.ts:run'));
});

test('resolves local export aliases and named/default imports across files', async () => {
  const graph = await analyze({
    'lib/exports.ts': `function hidden() {}\nexport { hidden as publicName };\nexport default hidden;`,
    'app/use.ts': `import defaultFn from '../lib/exports';\nimport { publicName as renamed } from '../lib/exports';\nexport function use() { defaultFn(); renamed(); }`,
  });
  const calls = edgeSet(graph, 'calls');
  assert.ok(calls.has('function:app/use.ts:use -> function:lib/exports.ts:hidden'));
  assert.equal([...calls].length, 1);
});

test('semantic refresh drops stale targets and keeps the structural preview serializable', async () => {
  const files = {
    'service.ts': 'export class Service { save() {} }',
    'app.ts': "import { Service } from './service'; function submit(s: Service) { s.save(); }",
  };
  let preview;
  const first = await analyze(files, null, graph => { preview = graph; });
  assert.equal(preview.phase, 'structural');
  assert.ok(preview.edges.some(edge => edge.provenance === 'EXTRACTED'));
  assert.ok(preview.edges.every(edge => edge.provenance === 'EXTRACTED' || edge.provenance === 'INFERRED'));
  assert.doesNotThrow(() => JSON.stringify(preview));
  assert.ok(first.edges.some(edge => edge.target === 'function:service.ts:Service.save' && edge.provenance === 'RESOLVED'));
  assert.ok(!JSON.stringify(first).includes('export class Service'));
  const next = await analyze({ ...files, 'service.ts': 'export class Service { send() {} }' }, first);
  assert.ok(!next.edges.some(edge => edge.target === 'function:service.ts:Service.save'));
  assert.ok(next.unresolved.some(item => item.callee === 's.save'));
  const restored = await analyze(files, next);
  assert.deepEqual(restored.edges, first.edges);
});
