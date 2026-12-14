import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setupMemory, memoryStatus, syncMemory, forgetMemory, loadMemoryConfig, loadManifest,
  saveMemoryConfig, repoIdFor, EGRESS_NOTICE,
} from '../src/memory.mjs';
import { deriveSpaceName } from '../src/geniffy.mjs';

const KEY = 'gnf_live_SYNC_TEST_NOT_REAL';
function fakeStore() { const m = {}; return { getMeta: (k) => m[k] ?? null, setMeta: (k, v) => { m[k] = v; }, _m: m }; }
function graph() {
  return {
    worktreeKey: 'rev1',
    files: { 'a.mjs': {} },
    nodes: [
      { id: 'function:a.mjs:foo', type: 'function', name: 'foo', file: 'a.mjs', line: 1, endLine: 3, symbolHash: 'h1' },
      { id: 'function:a.mjs:bar', type: 'function', name: 'bar', file: 'a.mjs', line: 5, symbolHash: 'h2' },
    ],
    edges: [
      { source: 'file:a.mjs', target: 'function:a.mjs:foo', label: 'exports', provenance: 'EXTRACTED' },
      { source: 'file:a.mjs', target: 'function:a.mjs:bar', label: 'exports', provenance: 'EXTRACTED' },
    ],
  };
}
function fakeClient(overrides = {}) {
  const calls = { batch: [], delete: [], wait: [], forgetSpace: [], deleteLabel: [] };
  let n = 0;
  return {
    calls,
    async addBatch(items) { calls.batch.push(...items); return { results: items.map(() => ({ source: { id: `src_${++n}`, status: 'reading' } })), added: items.length, failed: 0 }; },
    async deleteSource({ external_id }) { calls.delete.push(external_id); return { deleted: 1 }; },
    async waitSource(id) { calls.wait.push(id); return { source: { id, status: 'learned', facts: 1 } }; },
    async forgetSpace(s) { calls.forgetSpace.push(s); return { deleted: 7 }; },
    async deleteSourcesByLabel(l) { calls.deleteLabel.push(l); return { deleted: 3, more: false }; },
    async ping() { return { ok: true, latencyMs: 4, plan: 'free' }; },
    ...overrides,
  };
}
const withKey = (fn) => { const s = process.env.GENIFFY_API_KEY; process.env.GENIFFY_API_KEY = KEY; try { return fn(); } finally { if (s === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = s; } };

test('setup is opt-in: without --yes it refuses and shows egress notice', () => withKey(() => {
  const store = fakeStore();
  const r = setupMemory({ root: '/tmp/repo', store, yes: false });
  assert.equal(r.ok, false);
  assert.ok(r.egress.includes('NOT sent'));
  assert.equal(loadMemoryConfig(store).enabled, false);
}));

test('setup dry-run previews without enabling', () => withKey(() => {
  const store = fakeStore();
  const r = setupMemory({ root: '/tmp/repo', store, dryRun: true, space: 'weavex_demo' });
  assert.equal(r.dryRun, true);
  assert.equal(loadMemoryConfig(store).enabled, false);
}));

test('setup without a key refuses and does not enable', () => {
  const s = process.env.GENIFFY_API_KEY; delete process.env.GENIFFY_API_KEY;
  try {
    const store = fakeStore();
    const r = setupMemory({ root: '/tmp/repo', store, yes: true, space: 'weavex_demo' });
    assert.equal(r.ok, false);
    assert.equal(loadMemoryConfig(store).enabled, false);
  } finally { if (s !== undefined) process.env.GENIFFY_API_KEY = s; }
});

test('setup with consent + key enables and NEVER persists the key', () => withKey(() => {
  const store = fakeStore();
  const r = setupMemory({ root: '/tmp/repo', store, yes: true, space: 'weavex_demo', project: 'demo' });
  assert.equal(r.ok, true);
  const cfg = loadMemoryConfig(store);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.space, 'weavex_demo');
  assert.ok(!JSON.stringify(store._m).includes('SYNC_TEST'), 'no key anywhere in store meta');
}));

test('setup rejects an invalid space name', () => withKey(() => {
  const r = setupMemory({ root: '/tmp/repo', store: fakeStore(), yes: true, space: 'bad space' });
  assert.equal(r.ok, false);
}));

test('status reports config/key-presence/records without exposing the key', () => withKey(async () => {
  const store = fakeStore();
  setupMemory({ root: '/tmp/repo', store, yes: true, space: 'weavex_demo', project: 'demo' });
  const st = await memoryStatus({ root: '/tmp/repo', store, client: fakeClient(), probe: true });
  assert.equal(st.enabled, true);
  assert.equal(st.keyPresent, true);
  assert.equal(st.space, 'weavex_demo');
  assert.equal(st.connectivity.ok, true);
  assert.ok(!JSON.stringify(st).includes('SYNC_TEST'));
}));

test('sync dry-run reports counts + preview and uploads nothing', () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  return syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c, dryRun: true }).then((r) => {
    assert.equal(r.dryRun, true);
    assert.ok(r.added >= 2);
    assert.equal(c.calls.batch.length, 0);
    assert.ok(r.preview.length > 0);
  });
});

test('sync without a client uploads nothing and reports offline-safe error', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const r = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: null });
  assert.ok(r.error);
  assert.equal(r.added, 0);
});

test('sync uploads new records and writes a manifest with hashes + source ids (no secrets)', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  const r = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  assert.ok(r.added >= 2);
  assert.equal(r.failed.length, 0);
  const man = loadManifest(store);
  assert.ok(Object.keys(man.records).length >= 2);
  const rec = Object.values(man.records).find((x) => x.nodeId === 'function:a.mjs:foo');
  assert.ok(rec.hash && rec.sourceId && rec.nodeHash === 'h1');
  assert.ok(!JSON.stringify(store._m).includes('SYNC_TEST'));
});

test('re-sync of unchanged graph uploads nothing (no duplicates)', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  const before = c.calls.batch.length;
  const r2 = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  assert.equal(r2.added, 0);
  assert.equal(r2.updated, 0);
  assert.ok(r2.unchanged >= 2);
  assert.equal(c.calls.batch.length, before, 'no duplicate uploads');
});

test('changed entity is updated; removed entity is deleted; rename = delete + add', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  // change foo content
  const g2 = graph(); g2.nodes[0].symbolHash = 'h1b';
  const r2 = await syncMemory({ root: '/tmp/repo', store, graph: g2, client: c });
  assert.ok(r2.updated >= 1, 'changed updated');
  // remove bar
  const g3 = graph(); g3.nodes = g3.nodes.filter((n) => n.id !== 'function:a.mjs:bar'); g3.edges = g3.edges.filter((e) => e.target !== 'function:a.mjs:bar');
  const r3 = await syncMemory({ root: '/tmp/repo', store, graph: g3, client: c });
  assert.ok(r3.deleted >= 1, 'removed deleted');
  assert.ok(c.calls.delete.some((id) => id.includes('bar')), 'deleteSource called for removed');
  assert.ok(!loadManifest(store).records || !Object.values(loadManifest(store).records).some((x) => x.nodeId === 'function:a.mjs:bar'));
});

test('bounded readiness wait reports learned/pending and never hangs', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  const r = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c, wait: 2 });
  assert.ok(r.learned >= 1);
  assert.ok(c.calls.wait.length >= 1);
});

test('a failed batch item is reported without losing the rest', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient({ async addBatch(items) { return { results: items.map((it, i) => i === 0 ? { error: { code: 'bad_labels', message: 'bad label' } } : { source: { id: `s${i}`, status: 'reading' } }), added: items.length - 1, failed: 1 }; } });
  const r = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  assert.ok(r.failed.length >= 1);
  assert.ok(r.failed[0].error);
});

test('forget clears the manifest (project label) or whole space', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  const f = await forgetMemory({ root: '/tmp/repo', store, client: c });
  assert.equal(f.ok, true);
  assert.equal(Object.keys(loadManifest(store).records).length, 0);
  assert.ok(c.calls.deleteLabel.length >= 1);
  const c2 = fakeClient();
  const f2 = await forgetMemory({ root: '/tmp/repo', store, client: c2, wholeSpace: true });
  assert.equal(f2.mode, 'space');
  assert.deepEqual(c2.calls.forgetSpace, ['weavex_demo']);
});

test('different repositories derive isolated spaces', () => {
  const a = deriveSpaceName('git@github.com:org/a.git');
  const b = deriveSpaceName('git@github.com:org/b.git');
  assert.notEqual(a, b);
});

test('sync resumes: a partial manifest only uploads the missing records', async () => {
  const store = fakeStore(); saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const c = fakeClient();
  const full = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  // simulate a crashed sync: keep only one record in the manifest
  const man = loadManifest(store);
  const keep = Object.entries(man.records)[0];
  saveMemoryConfig(store, loadMemoryConfig(store));
  store.setMeta('memory_manifest', { records: { [keep[0]]: keep[1] }, lastSyncAt: man.lastSyncAt, lastSyncRevision: man.lastSyncRevision });
  const c2 = fakeClient();
  const r = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c2 });
  assert.ok(r.added >= 1, 'missing records re-uploaded');
  assert.ok(r.unchanged >= 1, 'already-synced record skipped');
});