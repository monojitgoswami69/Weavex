import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initStore, openStore, databasePath } from '../src/store.mjs';

const graph = {
  nodes: [{ id: 'src/main.js', name: 'main.js', type: 'file', file: 'src/main.js', line: 1 }],
  edges: [{ source: 'src/main.js', target: 'src/lib.js', label: 'imports' }],
  files: { 'src/main.js': 'abc123' },
};

function tempProject() {
  return mkdtempSync(join(tmpdir(), 'weavex-test-'));
}

test('init creates the local project database and openStore rejects missing stores', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => openStore(root), /not initialized/);
  initStore(root);
  assert.equal(existsSync(databasePath(root)), true);
  const store = openStore(root);
  assert.deepEqual(store.list(), []);
  store.close();
});

test('saves and loads independent JSON snapshots by revision', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  const oldGraph = structuredClone(graph);
  store.save('abc123', oldGraph);
  store.save('WORKTREE', { ...graph, nodes: [{ ...graph.nodes[0], name: 'edited.js' }] });

  assert.deepEqual(store.load('abc123'), oldGraph);
  assert.equal(store.load().nodes[0].name, 'edited.js');
  assert.deepEqual(store.list(), ['abc123', 'WORKTREE']);
  store.close();
});

test('saving a revision replaces that revision atomically without adding a duplicate', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  store.save('WORKTREE', graph);
  store.save('WORKTREE', { ...graph, nodes: [] });
  assert.deepEqual(store.list(), ['WORKTREE']);
  assert.deepEqual(store.load().nodes, []);
  store.close();
});

test('validates revisions and graph structure, and enforces close', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  assert.throws(() => store.save('', graph), /revision/);
  assert.throws(() => store.save('WORKTREE', { nodes: [] }), /nodes and graph.edges/);
  store.close();
  assert.throws(() => store.list(), /closed/);
});
