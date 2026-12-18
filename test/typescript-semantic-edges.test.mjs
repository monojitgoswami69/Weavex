import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { structural } from '../src/structural.mjs';
import { resolveTypeScript } from '../src/typescript.mjs';

const callEdges = (graph) => graph.edges.filter((edge) => edge.label === 'calls');
const hasEdge = (graph, source, target) => callEdges(graph).some((edge) => edge.source === source && edge.target === target);

// Fix 4 (HIGH metadata): semantic RESOLVED call edges carry the call-site file/line
// (matching the Python pyright pass) so they are traceable, not "@?:?".
test('RESOLVED semantic call edges carry file and line', async () => {
  const files = {
    'src/t.js': 'export function target() {}',
    'src/c.js': "import { target } from './t';\nexport function caller() { target(); }",
  };
  const graph = resolveTypeScript(files, await structural(files));
  const edge = callEdges(graph).find((e) => e.source === 'function:src/c.js:caller' && e.target === 'function:src/t.js:target');
  assert.ok(edge, 'resolved call edge exists');
  assert.equal(edge.provenance, 'RESOLVED');
  assert.equal(edge.file, 'src/c.js');
  assert.ok(Number.isInteger(edge.line) && edge.line > 0, 'edge carries a positive line');
});

// Fix 4: a top-level call (file-level caller) also carries file/line (express E25).
test('top-level RESOLVED call edge carries file and line', async () => {
  const files = {
    'lib/express.js': 'function createApplication() { return {}; }\nmodule.exports = createApplication;',
    'index.js': "module.exports = require('./lib/express');",
    'examples/hello-world/index.js': "var express = require('../../');\nvar app = express();",
  };
  const graph = await analyze(files);
  const edge = callEdges(graph).find((e) => e.source === 'file:examples/hello-world/index.js' && e.target === 'function:lib/express.js:createApplication');
  assert.ok(edge, 'E25-style top-level call resolved');
  assert.equal(edge.file, 'examples/hello-world/index.js');
  assert.ok(Number.isInteger(edge.line) && edge.line > 0);
});

// Fix 6 (MED coverage): a call that resolves only into a compiler lib
// (`export const assign = Object.assign` then `assign()`) falls back to the
// project-side binding instead of being dropped as unresolved.
test('lib-only resolution falls back to the project assigned binding', async () => {
  const files = {
    'src/util.js': 'export const assign = Object.assign;\nexport const isArray = Array.isArray;',
    'src/component.js': "import { assign } from './util';\nexport function setState() { assign({}, {}); }",
  };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:src/component.js:setState', 'const:src/util.js:assign'),
    'assign() links to the project binding node');
  assert.ok(!graph.unresolved.some((entry) => entry.callee === 'assign'), 'assign no longer unresolved');
});

// Fix 6 negative control: calling a builtin directly (no project alias) stays a
// builtin, not a fabricated project edge.
test('direct builtin call does not fabricate a project binding edge', async () => {
  const files = { 'src/a.js': 'export function f() { return Object.assign({}, {}); }' };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(!callEdges(graph).some((edge) => edge.source === 'function:src/a.js:f' && edge.target.startsWith('const:')));
  const entry = graph.unresolved.find((e) => e.file === 'src/a.js' && /Object\.assign/.test(e.callee ?? ''));
  assert.equal(entry?.category, 'builtin');
});

// Fix 7 (LOW consistency): genuine self-recursion edges are kept (consistent with
// the Python pass), in both the semantic and structural passes.
test('keeps self-recursion edges in the semantic pass', async () => {
  const files = { 'src/r.js': 'export function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }' };
  const graph = resolveTypeScript(files, await structural(files));
  assert.ok(hasEdge(graph, 'function:src/r.js:fact', 'function:src/r.js:fact'));
});

test('keeps self-recursion edges in the structural pass', async () => {
  const files = { 'src/r.js': 'export function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }' };
  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  assert.ok(callEdges(graph).some((edge) => edge.source === 'function:src/r.js:fact' && edge.target === 'function:src/r.js:fact'));
});
