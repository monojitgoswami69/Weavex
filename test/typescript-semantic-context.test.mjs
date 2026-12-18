import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { structural } from '../src/structural.mjs';
import { resolveTypeScript } from '../src/typescript.mjs';

const callEdges = (graph) => graph.edges.filter((edge) => edge.label === 'calls');
const hasEdge = (graph, source, target) => callEdges(graph).some((edge) => edge.source === source && edge.target === target);

// Fix 1 (HIGH precision): a hook-slot assignment made by a downstream application
// (a demo) must not resolve the library's own production callers. The slot is null
// in production core; binding it to the demo function was a prod->demo false positive.
test('cross-application hook-slot assignment does not leak into production callers', async () => {
  const files = {
    'package.json': '{"name":"lib","version":"1.0.0","main":"src/index.js"}',
    'src/index.js': "export { createVNode } from './create-element';",
    'src/options.js': 'export const options = { vnode: null };',
    'src/create-element.js': "import { options } from './options';\nexport function createVNode() { if (options.vnode) options.vnode({}); }",
    'demo/package.json': '{"name":"demo","version":"1.0.0","main":"index.js","scripts":{"start":"vite"}}',
    'demo/index.js': "import './preact.jsx';",
    'demo/preact.jsx': "import { options } from '../src/options';\noptions.vnode = (v) => { console.log(v); };",
  };
  const graph = await analyze(files);
  const demoFn = 'function:demo/preact.jsx:options.vnode';
  assert.ok(graph.nodes.some((node) => node.id === demoFn), 'demo hook function node exists');
  // Two distinct applications are detected, so the gate has a boundary to enforce.
  assert.ok(graph._apps.applications.some((app) => app.metadata.root === 'demo'), 'demo is its own application');
  assert.ok(!hasEdge(graph, 'function:src/create-element.js:createVNode', demoFn),
    'production createVNode must not resolve to the demo hook assignment');
  assert.ok(!callEdges(graph).some((edge) => edge.source.startsWith('function:src/') && edge.target === demoFn),
    'no production src caller may bind to the demo hook slot');
});

// Fix 1 positive control: same-application cross-file customization still resolves
// (the genuine `api.stop = () => ...` win must be preserved).
test('same-application cross-file member assignment still resolves', async () => {
  const files = {
    'package.json': '{"name":"lib","version":"1.0.0","main":"src/main.js"}',
    'src/service.js': 'export const api = {};\napi.stop = () => {};',
    'src/main.js': "import { api } from './service';\nexport function shutdown() { api.stop(); }",
  };
  const graph = await analyze(files);
  assert.ok(graph._apps.applications.length >= 1, 'library application detected');
  assert.ok(hasEdge(graph, 'function:src/main.js:shutdown', 'function:src/service.js:api.stop'));
});

// Fix 1 positive control: same-file mutation always resolves regardless of context.
test('same-file member assignment resolves within a demo application too', async () => {
  const files = {
    'demo/package.json': '{"name":"demo","version":"1.0.0","main":"app.js"}',
    'demo/app.js': 'const hooks = { run: null };\nhooks.run = function run() { helper(); };\nfunction helper() {}\nexport function boot() { hooks.run(); }',
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:demo/app.js:boot', 'function:demo/app.js:hooks.run'));
  assert.ok(hasEdge(graph, 'function:demo/app.js:hooks.run', 'function:demo/app.js:helper'));
});
