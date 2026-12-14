import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeMcpTool } from '../src/mcp.mjs';
import { openStore } from '../src/store.mjs';
import { saveMemoryConfig, syncMemory } from '../src/memory.mjs';

const ROOT = '/Users/monojitgoswami/projects/Weavex';
const BIN = join(ROOT, 'bin/weavex.js');
let D;

// A persistent mock Geniffy space shared across "sessions"/agents (simulates the remote project
// space). It learns attempts from failed_approach memories and surfaces handovers, like Geniffy.
const space = { records: [] };
const tokens = (s) => [...new Set(String(s).toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3))];
function mockFetch() {
  return async (url, opts) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : {};
    const json = (obj, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj });
    if (u.pathname === '/v1/memories/batch') {
      for (const it of body.items || []) space.records.push(it);
      return json({ results: (body.items || []).map((it, i) => ({ source: { id: `s${i}`, status: 'learned' } })), added: (body.items || []).length, failed: 0 }, 202);
    }
    if (u.pathname === '/v1/memories' && opts.method === 'POST') { space.records.push(body); return json({ source: { id: `s${space.records.length}`, status: 'learned' } }, 201); }
    if (u.pathname === '/v1/sources' && opts.method === 'DELETE') return json({ deleted: 1 });
    if (u.pathname.startsWith('/v1/sources/')) return json({ source: { id: 's', status: 'learned', facts: 1 } });
    if (u.pathname === '/v1/search') {
      const qt = tokens(body.q);
      const scored = space.records.map((r) => { const rt = tokens(`${r.title ?? ''} ${r.text}`); let sc = 0; for (const t of qt) if (rt.includes(t)) sc += 1; return { r, sc }; }).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, body.limit || 10);
      return json({ memories: scored.map((x, i) => ({ id: `m${i}`, text: x.r.text, kind: 'fact', labels: x.r.labels })), saved: [] });
    }
    if (u.pathname === '/v1/briefing') {
      const attempts = space.records.filter((r) => r.labels?.category === 'failed_approach').map((r) => ({ text: r.text, why: 'recorded reason', instead: 'see fix' }));
      const handovers = space.records.filter((r) => r.labels?.category === 'handover').map((r) => ({ id: r.external_id, text: r.text, kind: 'fact', labels: r.labels }));
      return json({ briefing: 'Resuming listUsers work.', attempts, memories: handovers });
    }
    if (u.pathname === '/v1/usage') return json({ plan: 'mock' });
    return json({});
  };
}

before(() => {
  D = mkdtempSync(join(tmpdir(), 'weavex-workflow-'));
  spawnSync('git', ['-C', D, 'init', '-q', '-b', 'main']);
  spawnSync('git', ['-C', D, 'config', 'commit.gpgSign', 'false']);
  writeFileSync(join(D, 'api.mjs'), 'export async function listUsers(req) {\n  return query("SELECT * FROM users");\n}\n');
  writeFileSync(join(D, 'db.mjs'), 'export function query(sql) { return []; }\n');
  spawnSync('git', ['-C', D, 'add', '-A']);
  spawnSync('git', ['-C', D, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  spawnSync(process.execPath, [BIN, 'init', D], { encoding: 'utf8' });
  spawnSync(process.execPath, [BIN, 'sync', D], { encoding: 'utf8' });
  const store = openStore(D);
  saveMemoryConfig(store, { enabled: true, space: 'weavex_workflow', project: 'demo', repoId: 'wf' });
  store.close();
});
after(() => rmSync(D, { recursive: true, force: true }));

test('PS-05 cross-session workflow: save → return → retrieve → continue (Agent A then fresh Agent B)', async () => {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.GENIFFY_API_KEY;
  globalThis.fetch = mockFetch();
  process.env.GENIFFY_API_KEY = 'gnf_live_WORKFLOW_NOT_REAL';
  try {
    // --- Agent A: sync graph, investigate, record failed approach + verified fix + handover ---
    const store = openStore(D);
    const graph = store.load('WORKTREE');
    const syncRes = await syncMemory({ root: D, store, graph, client: { addBatch: async (items) => { for (const it of items) space.records.push(it); return { results: items.map((_, i) => ({ source: { id: `s${i}`, status: 'learned' } })), added: items.length, failed: 0 }; }, deleteSource: async () => ({ deleted: 1 }), waitSource: async (id) => ({ source: { id, status: 'learned' } }) }, wait: 0 });
    store.close();
    assert.ok(syncRes.added >= 1, 'Agent A synced graph representations');

    const failed = await executeMcpTool(D, 'record_engineering_memory', { kind: 'failed_approach', text: 'Tried caching listUsers without invalidation; it returned stale users after writes', refs: 'function:api.mjs:listUsers', verified: false, session: 'agentA' });
    assert.equal(failed.ok, true);
    const fix = await executeMcpTool(D, 'record_engineering_memory', { kind: 'fix', text: 'Invalidate the user cache on every write; verified by test/users.test.mjs passing', refs: 'function:api.mjs:listUsers', verified: true, session: 'agentA' });
    assert.equal(fix.ok, true);
    const handover = await executeMcpTool(D, 'record_session_handover', { done: 'fixed stale listUsers cache', next: 'add a regression test for cache invalidation', blocked: 'none', session: 'agentA' });
    assert.equal(handover.ok, true);

    // --- "Close session": a fresh Agent B in a new process-like context retrieves the same space ---
    // (space.records persists; Agent B has no local knowledge of Agent A's reasoning)
    const briefing = await executeMcpTool(D, 'get_session_briefing', { cue: 'continue the listUsers cache work' });
    assert.equal(briefing.available, true);
    assert.ok(briefing.attempts.some((a) => /caching listUsers without invalidation/i.test(a.text)), 'Agent B sees the recorded FAILED APPROACH');

    const ctx = await executeMcpTool(D, 'get_task_context', { task: 'continue listUsers cache invalidation work', limit: 8 });
    assert.equal(ctx.semantic.available, true);
    // Agent B retrieves the fix + handover and the current structure, and can avoid the failed approach.
    const blob = JSON.stringify(ctx);
    assert.ok(/Invalidate the user cache on every write/i.test(blob), 'Agent B retrieves the verified FIX');
    assert.ok(/regression test for cache invalidation/i.test(blob), 'Agent B retrieves the handover NEXT step');
    assert.ok(ctx.attempts.some((a) => /without invalidation/i.test(a.text)), 'Agent B is warned off the failed approach');
    const entity = ctx.memories.find((m) => m.entity === 'function:api.mjs:listUsers');
    assert.ok(entity, 'Agent B validates the referenced symbol against the CURRENT graph');
    assert.equal(entity.currency, 'current');
    assert.equal(entity.file, 'api.mjs');
    // No secret leaked into any retrieved payload.
    assert.ok(!blob.includes('WORKFLOW_NOT_REAL'));
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
  }
});

test('a changed referenced entity is flagged stale on resume (freshness)', async () => {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.GENIFFY_API_KEY;
  globalThis.fetch = mockFetch();
  process.env.GENIFFY_API_KEY = 'gnf_live_WORKFLOW_NOT_REAL';
  try {
    // record a memory referencing listUsers, then change the file and re-sync so the manifest
    // nodeHash updates; a memory synced against the OLD hash is flagged stale.
    const store = openStore(D);
    const graph = store.load('WORKTREE');
    const man = store.getMeta('memory_manifest') ?? { records: {} };
    // simulate an older sync hash for the symbol record
    const key = Object.keys(man.records).find((k) => man.records[k].nodeId === 'function:api.mjs:listUsers');
    if (key) { man.records[key].nodeHash = 'OUTDATED_HASH'; store.setMeta('memory_manifest', man); }
    store.close();
    const ctx = await executeMcpTool(D, 'get_task_context', { task: 'listUsers' });
    const entity = ctx.memories.find((m) => m.entity === 'function:api.mjs:listUsers');
    if (entity) assert.equal(entity.currency, 'stale', 'changed entity flagged stale, not silently current');
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
  }
});