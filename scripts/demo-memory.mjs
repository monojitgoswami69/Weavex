#!/usr/bin/env node
// PS-05 "Shared Memory for Coding Agents" demo: save → return → retrieve → continue across agents.
//
// Agent A investigates a bug, records a FAILED APPROACH (with why), a VERIFIED FIX, and a
// session HANDOVER. The session ends. A fresh Agent B — with no local knowledge of Agent A's
// reasoning — retrieves the shared project memory, is warned off the failed approach, gets the
// fix + next steps, validates them against the CURRENT code graph, and continues.
//
// Uses the real Weavex MCP tools. With GENIFFY_API_KEY set it talks to live Geniffy; otherwise it
// runs against a deterministic in-process mock so the workflow is reproducible offline.
//
// Run: node scripts/demo-memory.mjs            (mock, offline)
//      GENIFFY_API_KEY=gnf_live_… node scripts/demo-memory.mjs   (live Geniffy)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { executeMcpTool } from '../src/mcp.mjs';
import { saveMemoryConfig, syncMemory } from '../src/memory.mjs';
import { createGeniffyClient } from '../src/geniffy.mjs';

const LIVE = Boolean(process.env.GENIFFY_API_KEY);
const SPACE = process.env.GENIFFY_SPACE || 'weavex_demo';
const say = (s) => console.log(s);
const head = (s) => console.log(`\n\x1b[1m── ${s} ──\x1b[0m`);

const root = mkdtempSync(join(tmpdir(), 'weavex-memory-demo-'));
const git = (...a) => execFileSync('git', a, { cwd: root });
const write = (f, d) => writeFileSync(join(root, f), d);
const savedFetch = globalThis.fetch;

// Deterministic mock Geniffy space (persists across the two "sessions").
const space = { records: [] };
const tok = (s) => [...new Set(String(s).toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3))];
function mockFetch() {
  return async (url, opts) => {
    const u = new URL(url); const body = opts.body ? JSON.parse(opts.body) : {};
    const json = (o, s = 200) => ({ ok: s < 400, status: s, headers: { get: () => null }, json: async () => o });
    if (u.pathname === '/v1/memories/batch') { for (const it of body.items || []) space.records.push(it); return json({ results: (body.items || []).map((_, i) => ({ source: { id: `s${i}`, status: 'learned' } })), added: (body.items || []).length, failed: 0 }, 202); }
    if (u.pathname === '/v1/memories' && opts.method === 'POST') { space.records.push(body); return json({ source: { id: `s${space.records.length}`, status: 'learned' } }, 201); }
    if (u.pathname.startsWith('/v1/sources/')) return json({ source: { id: 's', status: 'learned', facts: 1 } });
    if (u.pathname === '/v1/sources' && opts.method === 'DELETE') return json({ deleted: 1 });
    if (u.pathname === '/v1/search') { const qt = tok(body.q); const sc = space.records.map((r) => { const rt = tok(`${r.title ?? ''} ${r.text}`); let n = 0; for (const t of qt) if (rt.includes(t)) n += 1; return { r, n }; }).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, body.limit || 10); return json({ memories: sc.map((x, i) => ({ id: `m${i}`, text: x.r.text, kind: 'fact', labels: x.r.labels })), saved: [] }); }
    if (u.pathname === '/v1/briefing') { const attempts = space.records.filter((r) => r.labels?.category === 'failed_approach').map((r) => ({ text: r.text, why: 'stale reads after writes', instead: 'invalidate cache on write' })); const memories = space.records.filter((r) => ['handover', 'fix'].includes(r.labels?.category)).map((r) => ({ id: r.external_id, text: r.text, kind: 'fact', labels: r.labels })); return json({ briefing: 'Resuming the user-listing cache work.', attempts, memories }); }
    if (u.pathname === '/v1/usage') return json({ plan: LIVE ? 'live' : 'mock' });
    return json({});
  };
}

try {
  head('0. Project fixture (a small user API)');
  write('api.mjs', 'export async function listUsers(req) {\n  return query("SELECT * FROM users");\n}\n');
  write('db.mjs', 'export function query(sql) { return []; }\n');
  git('init', '-q', '-b', 'main'); git('config', 'commit.gpgSign', 'false');
  git('add', '-A'); git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', 'commit', '-qm', 'user API');
  initStore(root);
  const store = openStore(root);
  await sync(root, store, createWorktreeAnalyzer({ store }));
  say(`Graph synced: ${store.load('WORKTREE').nodes.length} nodes (deterministic, local — no Geniffy needed).`);

  head('1. Opt-in to shared memory (Path 2: one project space)');
  saveMemoryConfig(store, { enabled: true, space: SPACE, project: 'user-api-demo', repoId: 'demo' });
  store.close();
  if (!LIVE) { globalThis.fetch = mockFetch(); process.env.GENIFFY_API_KEY = 'gnf_live_DEMO_MOCK_NOT_REAL'; }
  say(`Mode: ${LIVE ? 'LIVE Geniffy' : 'mock Geniffy (offline, deterministic)'}   space: ${SPACE}`);
  say('API key comes from the environment only — never written to the repo or the graph DB.');

  const client = LIVE ? createGeniffyClient({ apiKey: process.env.GENIFFY_API_KEY, space: SPACE }) : null;
  const st = openStore(root);
  const syncRes = await syncMemory({ root, store: st, graph: st.load('WORKTREE'), client: client ?? { addBatch: async (items) => { for (const it of items) space.records.push(it); return { results: items.map((_, i) => ({ source: { id: `s${i}`, status: 'learned' } })), added: items.length, failed: 0 }; }, deleteSource: async () => ({ deleted: 1 }), waitSource: async (id) => ({ source: { id, status: 'learned' } }) }, wait: 0 });
  st.close();
  say(`Synced ${syncRes.added ?? syncRes.total} evidence-based representations to Geniffy (incremental, hashed).`);

  head('2. AGENT A — investigates, fails, fixes, hands over (SAVE)');
  const failed = await executeMcpTool(root, 'record_engineering_memory', { kind: 'failed_approach', text: 'Tried caching listUsers without invalidation; it returned stale users after writes', refs: 'function:api.mjs:listUsers', verified: false, session: 'agentA' });
  say(`record failed_approach → ${failed.ok ? 'saved' : 'FAILED'} (external_id ${failed.external_id})`);
  const fix = await executeMcpTool(root, 'record_engineering_memory', { kind: 'fix', text: 'Invalidate the user cache on every write; verified by test/users.test.mjs passing', refs: 'function:api.mjs:listUsers', verified: true, session: 'agentA' });
  say(`record fix (verified) → ${fix.ok ? 'saved' : 'FAILED'}`);
  const ho = await executeMcpTool(root, 'record_session_handover', { done: 'fixed stale listUsers cache', next: 'add a regression test for cache invalidation', blocked: 'none', session: 'agentA' });
  say(`record handover (done/next/blocked) → ${ho.ok ? 'saved' : 'FAILED'}`);
  if (LIVE && client) {
    // Live Geniffy learns asynchronously (usually <1 min); wait so Agent B recalls learned facts.
    for (const sid of [failed.sourceId, fix.sourceId, ho.sourceId].filter(Boolean)) await client.waitSource(sid, 60);
    say('Waited for Geniffy to learn the recorded memories (live async learning).');
  }

  head('3. Session ends. A fresh AGENT B returns (RETURN → RETRIEVE)');
  say('Agent B has NO local knowledge of Agent A\'s reasoning — only the shared project space.');
  const briefing = await executeMcpTool(root, 'get_session_briefing', { cue: 'continue the listUsers cache work' });
  say(`briefing.available: ${briefing.available}`);
  for (const a of briefing.attempts ?? []) say(`  ⚠ failed approach surfaced: "${a.text}" (why: ${a.why})`);
  const ctx = await executeMcpTool(root, 'get_task_context', { task: 'continue listUsers cache invalidation work', limit: 6 });
  say(`task_context: ${ctx.memories.length} memories, semantic.available=${ctx.semantic?.available}`);
  for (const m of ctx.memories) say(`  • [${m.category ?? m.type}] ${m.entity ?? '(note)'} — currency=${m.currency}${m.file ? ` (${m.file}:${m.line})` : ''}`);

  head('4. AGENT B continues, avoiding the failed approach (CONTINUE)');
  // Geniffy learns rephrased facts, so assert on category + meaning, not verbatim strings.
  const ctxBlob = JSON.stringify(ctx);
  const warned = (ctx.attempts ?? []).some((a) => /without invalidation|caching listUsers|stale users/i.test(a.text));
  const gotFix = (ctx.memories ?? []).some((m) => m.category === 'fix' && /invalidat|cache/i.test(m.text ?? '')) || /invalidat\w* (the )?(user )?cache|cache on every write/i.test(ctxBlob);
  const gotNext = (ctx.memories ?? []).some((m) => m.category === 'handover') && /regression|cache invalidation|next/i.test(ctxBlob);
  const current = ctx.memories.some((m) => m.entity === 'function:api.mjs:listUsers' && m.currency === 'current');
  say(`Warned off failed approach: ${warned ? 'YES' : 'no'}`);
  say(`Retrieved verified fix:     ${gotFix ? 'YES' : 'no'}`);
  say(`Retrieved handover next:    ${gotNext ? 'YES' : 'no'}`);
  say(`Validated against current graph: ${current ? 'YES' : 'no'}`);
  const bytes = JSON.stringify(ctx).length;
  say(`Compact context payload: ${bytes} chars (~${Math.ceil(bytes / 4)} tokens, estimate) — no whole-file ingestion.`);
  const ok = warned && gotFix && gotNext && current;
  head(ok ? 'MEMORY MOMENT ✓  save → return → retrieve → continue' : 'DEMO INCOMPLETE');
  if (!ok) process.exitCode = 1;
} finally {
  globalThis.fetch = savedFetch;
  if (!LIVE) delete process.env.GENIFFY_API_KEY;
  rmSync(root, { recursive: true, force: true });
}