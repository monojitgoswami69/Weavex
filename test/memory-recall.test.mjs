import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskContext, recordMemory, recordHandover, checkFreshness, saveMemoryConfig, saveManifest, loadManifest } from '../src/memory.mjs';

function fakeStore() { const m = {}; return { getMeta: (k) => m[k] ?? null, setMeta: (k, v) => { m[k] = v; }, _m: m }; }
function graph(n = 2) {
  const nodes = [];
  const edges = [];
  for (let i = 0; i < n; i += 1) {
    nodes.push({ id: `function:a.mjs:fn${i}`, type: 'function', name: `fn${i}`, file: 'a.mjs', line: i + 1, endLine: i + 2, symbolHash: `h${i}` });
    edges.push({ source: 'file:a.mjs', target: `function:a.mjs:fn${i}`, label: 'exports', provenance: 'EXTRACTED' });
  }
  if (n >= 2) edges.push({ source: 'function:a.mjs:fn0', target: 'function:a.mjs:fn1', label: 'calls', provenance: 'RESOLVED' });
  return { worktreeKey: 'rev1', files: { 'a.mjs': {} }, nodes, edges };
}
function configuredStore(g) {
  const store = fakeStore();
  saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  const records = {};
  for (const node of g.nodes) records[`weavex:r1:symbol:${node.id}`] = { hash: 'x', nodeHash: node.symbolHash, kind: 'symbol', file: node.file, nodeId: node.id, sourceId: 's' };
  saveManifest(store, { records, lastSyncAt: 'now', lastSyncRevision: 'rev1' });
  return store;
}
function recallClient(opts = {}) {
  return {
    async briefing() { if (opts.throw) throw new Error('down'); return { briefing: opts.briefing ?? 'Working on fn0.', attempts: opts.attempts ?? [{ text: 'Tried X', why: 'broke Y', instead: 'did Z' }], memories: [] }; },
    async search() { if (opts.throw) throw new Error('down'); return { memories: opts.memories ?? [], saved: opts.saved ?? [] }; },
    async addMemory(input) { return { source: { id: 'src_new', status: 'reading' } }; },
  };
}
const mem = (entity, text, extra = {}) => ({ id: `m_${entity}`, text, kind: 'fact', labels: { entity, category: 'symbol', project: 'demo' }, ...extra });

test('taskContext resolves Geniffy recall to graph entities with currency + relationships + attempts', async () => {
  const g = graph(2); const store = configuredStore(g);
  const client = recallClient({ memories: [mem('function:a.mjs:fn0', 'fn0 calls fn1 to do work')] });
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: g, client, task: 'how does fn0 work' });
  assert.equal(ctx.semantic.available, true);
  assert.equal(ctx.semantic.source, 'geniffy');
  assert.ok(ctx.briefing);
  assert.equal(ctx.attempts.length, 1);
  assert.equal(ctx.attempts[0].why, 'broke Y');
  const m = ctx.memories.find((x) => x.entity === 'function:a.mjs:fn0');
  assert.ok(m);
  assert.equal(m.currency, 'current');
  assert.equal(m.file, 'a.mjs');
  assert.ok(m.relationships.some((r) => r.label === 'calls' && r.target === 'fn1'));
});

test('paraphrased query still resolves the same entity (semantic recall, not keyword)', async () => {
  const g = graph(2); const store = configuredStore(g);
  const client = recallClient({ memories: [mem('function:a.mjs:fn0', 'the primary entry routine')] });
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: g, client, task: 'where is the main entry point logic' });
  assert.ok(ctx.memories.some((x) => x.entity === 'function:a.mjs:fn0'));
});

test('changed entity is marked stale; deleted entity is marked missing', async () => {
  const g = graph(2); const store = configuredStore(g);
  // make manifest nodeHash differ for fn0 → stale
  const man = loadManifest(store);
  man.records['weavex:r1:symbol:function:a.mjs:fn0'].nodeHash = 'OLD';
  saveManifest(store, man);
  const client = recallClient({ memories: [mem('function:a.mjs:fn0', 'fn0 work'), mem('function:a.mjs:gone', 'unrelated zzz nothing')] });
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: g, client, task: 'fn0' });
  assert.equal(ctx.memories.find((x) => x.entity === 'function:a.mjs:fn0').currency, 'stale');
  assert.equal(ctx.memories.find((x) => x.entity === 'function:a.mjs:gone').currency, 'missing');
});

test('responses are bounded by limit and budgetChars with explicit truncation', async () => {
  const g = graph(6); const store = configuredStore(g);
  const memories = g.nodes.map((n) => mem(n.id, `${n.name} does work`));
  const client = recallClient({ memories });
  const byLimit = await taskContext({ root: '/tmp/repo', store, graph: g, client, task: 'fn', limit: 2, budgetChars: 100000 });
  assert.equal(byLimit.memories.length, 2);
  assert.equal(byLimit.truncated, true);
  assert.equal(byLimit.total, 6);
  const byBudget = await taskContext({ root: '/tmp/repo', store, graph: g, client, task: 'fn', limit: 25, budgetChars: 600 });
  assert.ok(byBudget.truncated, 'budget truncation flagged');
  assert.ok(byBudget.memories.length < 6);
});

test('offline (no client) falls back to local graph evidence with semantic.available=false', async () => {
  const g = graph(2); const store = configuredStore(g);
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: g, client: null, task: 'fn0' });
  assert.equal(ctx.semantic.available, false);
  assert.equal(ctx.semantic.source, 'local-fallback');
  assert.ok(ctx.memories.some((x) => x.entity === 'function:a.mjs:fn0'));
  assert.equal(ctx.memories[0].source, 'local-graph');
});

test('Geniffy unavailable degrades to local evidence and reports the error', async () => {
  const g = graph(2); const store = configuredStore(g);
  const ctx = await taskContext({ root: '/tmp/repo', store, graph: g, client: recallClient({ throw: true }), task: 'fn0' });
  assert.equal(ctx.semantic.available, false);
  assert.ok(ctx.semantic.error);
  assert.ok(ctx.memories.length >= 1, 'local fallback still returns evidence');
});

test('checkFreshness reports current/stale/missing per referenced entity', () => {
  const g = graph(2); const store = configuredStore(g);
  const man = loadManifest(store);
  man.records['weavex:r1:symbol:function:a.mjs:fn0'].nodeHash = 'OLD';
  saveManifest(store, man);
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const res = checkFreshness(g, byId, ['function:a.mjs:fn0', 'function:a.mjs:fn1', 'function:a.mjs:gone'], loadManifest(store));
  assert.equal(res.find((r) => r.ref.endsWith('fn0')).currency, 'stale');
  assert.equal(res.find((r) => r.ref.endsWith('fn1')).currency, 'current');
  assert.equal(res.find((r) => r.ref.endsWith('gone')).currency, 'missing');
});

test('recordMemory writes a deduplicated, labelled memory and updates the manifest', async () => {
  const g = graph(2); const store = configuredStore(g);
  const client = recallClient();
  const r1 = await recordMemory({ root: '/tmp/repo', store, client, kind: 'failed_approach', text: 'Caching without invalidation caused stale reads', refs: ['function:a.mjs:fn0'], verified: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.category, 'failed_approach');
  assert.ok(r1.external_id.startsWith('weavex:r1:memory:failed_approach:'));
  const r2 = await recordMemory({ root: '/tmp/repo', store, client, kind: 'failed_approach', text: 'Caching without invalidation caused stale reads', refs: ['function:a.mjs:fn0'], verified: true });
  assert.equal(r1.external_id, r2.external_id, 'identical memory deduplicated by external_id');
  assert.ok(loadManifest(store).records[r1.external_id]);
});

test('recordHandover preserves done/next/blocked and is session-scoped', async () => {
  const g = graph(2); const store = configuredStore(g);
  const client = recallClient();
  const r = await recordHandover({ root: '/tmp/repo', store, client, done: ['fixed fn0'], next: ['add tests'], blocked: ['need API key'], session: 's2' });
  assert.equal(r.ok, true);
  assert.ok(r.external_id.includes('handover:s2'));
});

test('record without a client returns ok:false and does not throw', async () => {
  const g = graph(2); const store = configuredStore(g);
  const r = await recordMemory({ root: '/tmp/repo', store, client: null, kind: 'decision', text: 'x' });
  assert.equal(r.ok, false);
  const h = await recordHandover({ root: '/tmp/repo', store, client: null, done: ['a'] });
  assert.equal(h.ok, false);
});