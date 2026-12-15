import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  syncMemory, recordMemory, recordHandover, taskContext, loadManifest, saveMemoryConfig,
} from '../src/memory.mjs';
import { buildRepresentations } from '../src/memory-representations.mjs';
import { loadMemoryEnv } from '../src/geniffy.mjs';

// Regression tests for the from-scratch architecture re-audit. Each reproduces a concrete bug.
const KEY = 'gnf_live_AUDIT_TEST_NOT_REAL';
function fakeStore() { const m = {}; return { getMeta: (k) => m[k] ?? null, setMeta: (k, v) => { m[k] = v; }, _m: m }; }
function graph() {
  return {
    worktreeKey: 'rev1', files: { 'a.mjs': {} },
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
  const calls = { batch: [], delete: [], wait: [], add: [], search: [], briefing: [] };
  let n = 0;
  return {
    calls,
    async addBatch(items) { calls.batch.push(...items); return { results: items.map((it, i) => ({ index: i, source: { id: `src_${++n}`, status: 'reading' } })), added: items.length, failed: 0 }; },
    async addMemory(input) { calls.add.push(input); return { source: { id: `mem_${++n}`, status: 'reading' } }; },
    async deleteSource({ external_id }) { calls.delete.push(external_id); return { deleted: 1 }; },
    async waitSource(id) { calls.wait.push(id); return { source: { id, status: 'learned', facts: 1 } }; },
    async search(args) { calls.search.push(args); return { memories: [], saved: [] }; },
    async briefing(args) { calls.briefing.push(args); return { briefing: 'b', memories: [], attempts: [] }; },
    async ping() { return { ok: true, latencyMs: 4, plan: 'pro' }; },
    ...overrides,
  };
}
const cfg = (store, project = 'demo') => saveMemoryConfig(store, { enabled: true, space: 'weavex_audit', project, repoId: 'r1' });
const withKey = (fn) => { const s = process.env.GENIFFY_API_KEY; process.env.GENIFFY_API_KEY = KEY; try { return fn(); } finally { if (s === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = s; } };

test('AUDIT #1 (CRITICAL): re-sync preserves recorded engineering memories — no data loss', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = fakeClient();
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  const rec = await recordMemory({ root: '/tmp/repo', store, client: c, kind: 'fix', text: 'Invalidate the cache on every write', refs: ['function:a.mjs:foo'], verified: true });
  const ho = await recordHandover({ root: '/tmp/repo', store, client: c, done: ['fixed'], next: ['test'], session: 'agentA' });
  assert.ok(rec.ok && ho.ok);
  assert.ok(loadManifest(store).records[rec.external_id], 'fix recorded in manifest');
  assert.ok(loadManifest(store).records[ho.external_id], 'handover recorded in manifest');
  c.calls.delete.length = 0;
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c }); // re-sync, same graph
  const man = loadManifest(store);
  assert.ok(man.records[rec.external_id], 'fix SURVIVES re-sync');
  assert.ok(man.records[ho.external_id], 'handover SURVIVES re-sync');
  assert.ok(!c.calls.delete.includes(rec.external_id), 'fix not deleted remotely');
  assert.ok(!c.calls.delete.includes(ho.external_id), 'handover not deleted remotely');
}));

test('AUDIT #2: batch results are mapped by their index, not array position', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  let uploaded = [];
  const c = fakeClient({ async addBatch(items) { uploaded = items.map((i) => i.external_id); const results = items.map((it, i) => ({ index: i, source: { id: `src_${i}`, status: 'reading' } })); return { results: results.reverse(), added: items.length, failed: 0 }; } });
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  const man = loadManifest(store);
  uploaded.forEach((ext, i) => assert.equal(man.records[ext]?.sourceId, `src_${i}`, `${ext} must map to index ${i}`));
}));

test('AUDIT #3: search project label matches representations for long/special project names', () => withKey(async () => {
  const longProject = 'My Very Long Project Name With Spaces & Special_chars_that_exceeds_the_sixty_character_limit';
  const store = fakeStore(); cfg(store, longProject);
  const repProject = buildRepresentations(graph(), { repoId: 'r1', project: longProject })[0].labels.project;
  let searchLabels = null;
  const c = fakeClient({ async search(args) { searchLabels = args.labels; return { memories: [], saved: [] }; } });
  await taskContext({ root: '/tmp/repo', store, graph: graph(), client: c, task: 'foo' });
  assert.equal(searchLabels.project, repProject, 'search filter label must equal the representation label');
}));

test('AUDIT #19: route guards (protects/intercepts) are grounded in representations', () => {
  const g = { files: { 'r.mjs': {} }, nodes: [
    { id: 'route:r.mjs:GET /x', type: 'route', name: 'GET /x', file: 'r.mjs', metadata: { method: 'GET', path: '/x' } },
    { id: 'function:r.mjs:authGuard', type: 'function', name: 'authGuard', file: 'r.mjs' },
  ], edges: [{ source: 'function:r.mjs:authGuard', target: 'route:r.mjs:GET /x', label: 'protects', provenance: 'EXTRACTED' }] };
  const route = buildRepresentations(g, { repoId: 'r1', project: 'demo' }).find((r) => r.kind === 'route');
  assert.ok(/Guarded\/intercepted by/.test(route.text), 'guards represented');
  assert.ok(/authGuard/.test(route.text), 'guard named');
});

test('AUDIT #18: undefined communityId does not associate every route with every service', () => {
  const g = { files: { 'a.mjs': {} }, nodes: [
    { id: 'application:a', type: 'application', name: 'AppA' },
    { id: 'route:a:GET /y', type: 'route', name: 'GET /y', metadata: { method: 'GET', path: '/y' } },
  ], edges: [] };
  const svc = buildRepresentations(g, { repoId: 'r1', project: 'demo' }).find((r) => r.kind === 'service');
  assert.ok(!svc.refs.includes('route:a:GET /y'), 'route not wrongly associated via undefined communityId');
});

test('AUDIT #14: uploaded count excludes only upload failures, not learn failures', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = fakeClient({ async waitSource(id) { return { source: { id, status: 'failed', error: 'boom' } }; } });
  const r = await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c, wait: 2 });
  assert.equal(r.uploaded, r.total, 'all uploads succeeded despite learn failures');
}));

test('AUDIT #28: manifest entries carry their external_id for fallback resolution', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: fakeClient() });
  for (const [ext, rec] of Object.entries(loadManifest(store).records)) assert.equal(rec.external_id, ext, 'entry stores its external_id');
}));

test('AUDIT #1b: a memory survives re-sync when its referenced entity is removed; currency=missing', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = fakeClient();
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  const rec = await recordMemory({ root: '/tmp/repo', store, client: c, kind: 'decision', text: 'Use foo for caching', refs: ['function:a.mjs:foo'] });
  const g2 = graph(); g2.nodes = g2.nodes.filter((n) => n.id !== 'function:a.mjs:foo'); g2.edges = g2.edges.filter((e) => e.target !== 'function:a.mjs:foo');
  await syncMemory({ root: '/tmp/repo', store, graph: g2, client: c });
  assert.ok(loadManifest(store).records[rec.external_id], 'memory survives though foo was removed');
  assert.ok(c.calls.delete.some((id) => id.includes('foo') && !id.includes(':memory:')), 'structural rep for foo deleted');
  const recall = fakeClient({
    async search() { return { memories: [{ text: 'Use foo for caching', source: { id: 'x', labels: { category: 'decision', entity: 'function:a.mjs:foo', project: 'demo' } } }], saved: [] }; },
    async briefing() { return { briefing: null, memories: [], attempts: [] }; },
  });
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: g2, client: recall, task: 'caching' });
  const m = ctx.memories.find((x) => x.category === 'decision');
  assert.ok(m, 'decision memory recalled');
  assert.equal(m.currency, 'missing', 'referenced entity gone → missing');
}));

test('AUDIT: empty graph syncs an overview without crashing; re-sync is stable', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = fakeClient();
  const empty = { worktreeKey: 'r0', files: {}, nodes: [], edges: [] };
  const r = await syncMemory({ root: '/tmp/repo', store, graph: empty, client: c });
  assert.ok(r.total >= 1, 'overview record exists');
  assert.equal(r.failed.length, 0);
  const r2 = await syncMemory({ root: '/tmp/repo', store, graph: empty, client: c });
  assert.equal(r2.added, 0, 're-sync stable');
}));

test('AUDIT: when both briefing and search fail, taskContext degrades to local graph evidence', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = fakeClient({ async briefing() { throw new Error('network down'); }, async search() { throw new Error('network down'); } });
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: graph(), client: c, task: 'foo' });
  assert.equal(ctx.semantic.available, false);
  assert.equal(ctx.semantic.source, 'geniffy');
  assert.ok(ctx.memories.length >= 1, 'local graph evidence returned');
  assert.ok(ctx.memories.every((m) => m.source === 'local-graph'));
}));

test('AUDIT #31: failed approach surfaced from saved-only recall (empty labels) via title/manifest', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = fakeClient();
  await syncMemory({ root: '/tmp/repo', store, graph: graph(), client: c });
  const rec = await recordMemory({ root: '/tmp/repo', store, client: c, kind: 'failed_approach', text: 'Caching listUsers without invalidation returned stale users.', refs: ['function:a.mjs:foo'] });
  // Live shape: a verbatim saved entry carries EMPTY source.labels but keeps title + source.id.
  const recall = fakeClient({
    async search() { return { memories: [], saved: [{ text: 'Caching listUsers without invalidation returned stale users.', source: { id: rec.sourceId, title: 'failed_approach: Caching listUsers', labels: {} } }] }; },
    async briefing() { return { briefing: null, memories: [], attempts: [] }; },
  });
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: graph(), client: recall, task: 'listUsers cache' });
  assert.ok((ctx.attempts ?? []).length >= 1, 'failed approach surfaced from saved-only recall');
}));

test('AUDIT #32: loadMemoryEnv parses an optional `export ` prefix and never overrides existing env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-env-'));
  const savedKey = process.env.GENIFFY_API_KEY; const savedBase = process.env.GENIFFY_API_BASE;
  delete process.env.GENIFFY_API_KEY; delete process.env.GENIFFY_API_BASE;
  try {
    writeFileSync(join(dir, '.env'), 'export GENIFFY_API_KEY=gnf_live_EXPORT_TEST_NOT_REAL\nGENIFFY_API_BASE=https://example.test/v1\n');
    loadMemoryEnv(dir);
    assert.equal(process.env.GENIFFY_API_KEY, 'gnf_live_EXPORT_TEST_NOT_REAL', 'export prefix parsed');
    assert.equal(process.env.GENIFFY_API_BASE, 'https://example.test/v1');
    process.env.GENIFFY_API_KEY = 'gnf_live_ALREADY_SET';
    loadMemoryEnv(dir);
    assert.equal(process.env.GENIFFY_API_KEY, 'gnf_live_ALREADY_SET', 'existing env wins');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
    if (savedBase === undefined) delete process.env.GENIFFY_API_BASE; else process.env.GENIFFY_API_BASE = savedBase;
  }
});
