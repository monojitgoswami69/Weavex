import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initStore, openStore, databasePath } from '../src/store.mjs';
import { answerQuestion } from '../src/server.mjs';

const marker = 'FAKE_ROUTE_MARKER';
const savedEnv = () => Object.fromEntries(['WEAVEX_AI_URL', 'WEAVEX_AI_MODEL', 'WEAVEX_AI_KEY'].map((key) => [key, process.env[key]]));
const restoreEnv = (saved) => Object.entries(saved).forEach(([key, value]) => value === undefined ? delete process.env[key] : process.env[key] = value);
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
const response = (text) => ({ ok: true, json: async () => ({ choices: [{ message: { content: text } }] }) });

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

test('sanitize before on-demand chat so raw and encoded markers never enter mocked payloads', async (t) => {
  const saved = savedEnv();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; restoreEnv(saved); });
  process.env.WEAVEX_AI_URL = 'https://ai.example/v1/chat/completions';
  process.env.WEAVEX_AI_MODEL = 'mock-model';
  delete process.env.WEAVEX_AI_KEY;
  const payloads = [];
  let round = 0;
  globalThis.fetch = async (_url, options) => {
    payloads.push(options.body);
    round++;
    if (round === 1) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'search_nodes', arguments: '{"query":"handler"}' } }],
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return response('The GET /test endpoint handles requests via handler.');
  };

  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  const graph = graphWithRoute();
  graph.sanitizedVersion = 2;
  store.save('WORKTREE', graph);
  const loaded = store.load('WORKTREE');

  const res = await answerQuestion(
    { question: 'Where does handler live?', revision: 'WORKTREE' },
    { loadRevision: () => loaded, listRevisions: () => ['WORKTREE'] },
  );
  assert.equal(res.mode, 'ai');
  assert.ok(payloads.length >= 2);
  assert.equal(payloads.some((payload) => payload.includes(marker)), false);
  assert.equal(JSON.stringify(loaded).includes(marker), false);
});
