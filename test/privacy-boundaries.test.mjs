import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initStore, openStore, databasePath } from '../src/store.mjs';

const marker = 'FAKE_ROUTE_MARKER';
const tempProject = () => mkdtempSync(join(tmpdir(), 'weavex-privacy-'));
const graphWithRoute = () => {
  const encodedMarker = `%2F${marker}`;
  const routeId = `route:src/app.js:GET:%2Ftest%3Ftoken%3D${encodedMarker}`;
  return {
    files: { 'src/app.js': 'hash-1' },
    nodes: [
      { id: 'file:src/app.js', type: 'file', name: 'app.js', file: 'src/app.js' },
      { id: routeId, type: 'route', name: `GET /test?token=${marker}`, path: `/test?token=${marker}`, file: 'src/app.js' },
      { id: 'function:src/app.js:handler#2', type: 'function', name: 'handler', file: 'src/app.js', path: `/encoded/%3Ftoken%3D${encodedMarker}` },
    ],
    edges: [
      { source: 'file:src/app.js', target: routeId, label: 'routes' },
      { source: routeId, target: 'function:src/app.js:handler#2', label: 'handles' },
    ],
  };
};

test('save sanitizes raw and encoded route markers despite a forged sanitizer version and preserves graph links', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  const graph = graphWithRoute();
  const originalRouteId = graph.nodes[1].id;
  graph.sanitizedVersion = 2;

  store.save('WORKTREE', graph);
  const loaded = store.load();
  const route = loaded.nodes.find((node) => node.type === 'route');
  assert.equal(route.id.includes(marker), false);
  assert.equal(route.name.includes(marker), false);
  assert.equal(route.path.includes(marker), false);
  assert.notEqual(route.id, originalRouteId);
  assert.ok(loaded.edges.some((edge) => edge.source === route.id || edge.target === route.id));
  assert.equal(loaded.nodes.find((node) => node.id.endsWith('handler#2')).id, 'function:src/app.js:handler#2');
  assert.equal(JSON.stringify(loaded).includes(marker), false);
  store.close();
});

test('load sanitizes legacy stored snapshots even when the version field claims they are clean', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const graph = graphWithRoute();
  graph.sanitizedVersion = 2;
  const db = new DatabaseSync(databasePath(root));
  db.prepare('INSERT INTO snapshots (revision, graph_json) VALUES (?, ?)').run('WORKTREE', JSON.stringify(graph));
  db.close();

  const store = openStore(root);
  const loaded = store.load();
  const route = loaded.nodes.find((node) => node.type === 'route');
  assert.equal(JSON.stringify(loaded).includes(marker), false);
  assert.ok(loaded.edges.some((edge) => edge.source === route.id || edge.target === route.id));
  store.close();
});
