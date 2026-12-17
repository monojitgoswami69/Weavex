import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('dynamic import() namespace member call resolves to the exported symbol', async () => {
  const files = {
    'a.js': 'export async function getAuthUser(req) { return null; }\n',
    'b.js': 'export async function dynConsumer() {\n  const m = await import("./a.js");\n  return m.getAuthUser(null);\n}\n',
  };
  const graph = await analyze(files);
  const target = graph.nodes.find(n => n.name === 'getAuthUser' && n.type === 'function');
  assert.ok(target, 'getAuthUser extracted');
  const call = graph.edges.find(e => e.label === 'calls' && e.target === target.id && e.source.includes('dynConsumer'));
  assert.ok(call, 'dynamic-import member call resolved to getAuthUser');
});

test('dynamic import without await also binds a namespace', async () => {
  const files = {
    'a.js': 'export function helper() { return 1; }\n',
    'b.js': 'export function use() {\n  const m = import("./a.js");\n  return m.helper();\n}\n',
  };
  const graph = await analyze(files);
  const target = graph.nodes.find(n => n.name === 'helper' && n.type === 'function');
  const call = graph.edges.find(e => e.label === 'calls' && e.target === target.id);
  assert.ok(call, 'non-await dynamic import member resolved');
});