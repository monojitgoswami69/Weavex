import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';
import { resolveTypeScript } from '../src/typescript.mjs';

const callEdges = (graph) => graph.edges.filter((edge) => edge.label === 'calls');
const hasEdge = (graph, source, target) => callEdges(graph).some((edge) => edge.source === source && edge.target === target);

test('resolves aliases, reexports, shadowing, inherited methods, JSX and new expressions', async () => {
  const files = {
    'lib/base.ts': `export class Base { inherited() {} }\nexport function helper() {}`,
    'lib/reexport.ts': `export { helper as renamed } from './base';`,
    'ui/card.tsx': `export function Card() { return <span /> }`,
    'app/main.tsx': `import { renamed as local } from '../lib/reexport';
import { Base } from '../lib/base';
import { Card } from '../ui/card';
function local() {}
export class Child extends Base { run() { this.inherited(); } }
export function main() { local(); new Child(); local(); return <Card />; }`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:app/main.tsx:main', 'class:app/main.tsx:Child'));
  assert.ok(hasEdge(graph, 'function:app/main.tsx:main', 'function:ui/card.tsx:Card'));
  assert.ok(hasEdge(graph, 'function:app/main.tsx:Child.run', 'function:lib/base.ts:Base.inherited'));
  assert.ok(hasEdge(graph, 'function:app/main.tsx:main', 'function:app/main.tsx:local'));
  assert.ok(callEdges(graph).every((edge) => edge.provenance === 'RESOLVED'));
  assert.ok(!hasEdge(graph, 'function:app/main.tsx:main', 'function:lib/base.ts:helper'));
});

test('resolves import aliases to the project declaration and records unknown calls', async () => {
  const files = {
    'src/target.ts': 'export const run = () => {};',
    'src/index.ts': `export { run as execute } from './target';`,
    'src/user.ts': `import { execute as start } from './index';\nexport function use() { start(); missingCall(); }`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:src/user.ts:use', 'function:src/target.ts:run'));
  assert.ok(graph.unresolved.some((entry) => entry.callee === 'missingCall' && entry.file === 'src/user.ts'));
});

test('reuses the compiler entry point safely for a changed in-memory snapshot', async () => {
  const first = { 'a.ts': 'export function oldTarget() {}', 'b.ts': "import { oldTarget } from './a'; export function caller() { oldTarget(); }" };
  const firstGraph = resolveTypeScript(first, await structural(first));
  assert.ok(hasEdge(firstGraph, 'function:b.ts:caller', 'function:a.ts:oldTarget'));
  const second = { 'a.ts': 'export function newTarget() {}', 'b.ts': "import { newTarget } from './a'; export function caller() { newTarget(); }" };
  const secondGraph = resolveTypeScript(second, await structural(second));
  assert.ok(hasEdge(secondGraph, 'function:b.ts:caller', 'function:a.ts:newTarget'));
  assert.ok(!callEdges(secondGraph).some((edge) => edge.target.endsWith(':oldTarget')));
});
