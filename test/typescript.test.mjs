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

test('maps function-valued assignments back to their structural declaration nodes', async () => {
  const files = {
    'src/app.js': `const app = {};
app.listen = function listen(callback) {
  callback();
  start();
};
function start() {}
export function boot() {
  app.listen(start);
}`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:src/app.js:app.listen', 'function:src/app.js:start'));
  assert.ok(hasEdge(graph, 'function:src/app.js:boot', 'function:src/app.js:app.listen'));
});

test('maps arrow functions assigned to project properties', async () => {
  const files = {
    'src/service.ts': `export class Service { run() {} }\nexport const api: { stop?: () => void } = {};\napi.stop = () => new Service().run();`,
    'src/main.ts': `import { api } from './service';\nexport function shutdown() { api.stop?.(); }`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:src/service.ts:api.stop', 'class:src/service.ts:Service'));
  assert.ok(hasEdge(graph, 'function:src/main.ts:shutdown', 'function:src/service.ts:api.stop'));
});

test('resolves a CommonJS property call to a unique local module assignment', async () => {
  const files = {
    'express/application.js': `var app = exports = module.exports = {};\napp.render = function render() { helper(); };\nfunction helper() {}`,
    'express/response.js': `var app = require('./application');\nexports.render = function render() { app.render(); };`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:express/response.js:exports.render', 'function:express/application.js:app.render'));
  assert.ok(hasEdge(graph, 'function:express/application.js:app.render', 'function:express/application.js:helper'));
});

test('nearest config controls alias imports and calls across config-only edits', async () => {
  const { analyze } = await import('../src/analyze.mjs');
  const files = {
    'web/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
    'web/app.ts': "import { run } from '@/lib'; function start() { run() }",
    'web/src/lib.ts': 'export function run() {}',
    'web/other/lib.ts': 'export function run() {}',
  };
  const first = await analyze(files);
  assert.ok(hasEdge(first, 'function:web/app.ts:start', 'function:web/src/lib.ts:run'));
  files['web/tsconfig.json'] = files['web/tsconfig.json'].replace('src', 'other');
  const next = await analyze(files, first);
  assert.ok(hasEdge(next, 'function:web/app.ts:start', 'function:web/other/lib.ts:run'));
  assert.deepEqual(next.edges.filter(e => e.label === 'imports').map(e => e.target), ['file:web/other/lib.ts']);
  assert.ok(!next.nodes.some(n => n.type === 'file' && n.file?.endsWith('.json')));
});

test('resolves a CommonJS constructor import to its local declaration', async () => {
  const files = {
    'express/lib/application.js': `var View = require('./view');\nfunction render() { return new View('index'); } module.exports = render;`,
    'express/lib/view.js': `function View(name) { this.name = name; } module.exports = View;`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:express/lib/application.js:render', 'function:express/lib/view.js:View'));
});


test('does not resolve private CommonJS members or same-named constructors as exports', async () => {
  const files = {
    'lib/private.js': `var hidden = {}; hidden.render = function render() {}; function View() {} module.exports = {};`,
    'lib/caller.js': `var mod = require('./private');
function call() { mod.render(); }
function make() { return new mod.View(); }`,
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(!callEdges(graph).some((edge) => edge.target === 'function:lib/private.js:hidden.render'));
  assert.ok(!callEdges(graph).some((edge) => edge.target === 'function:lib/private.js:View'));
  assert.ok(graph.unresolved.some((entry) => entry.callee === 'mod.render'));
  assert.ok(graph.unresolved.some((entry) => entry.callee === 'mod.View'));
});
