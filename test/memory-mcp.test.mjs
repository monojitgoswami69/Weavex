import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeMcpTool, MCP_TOOLS } from '../src/mcp.mjs';
import { openStore } from '../src/store.mjs';
import { saveMemoryConfig } from '../src/memory.mjs';

const ROOT = '/Users/monojitgoswami/projects/Weavex';
const BIN = join(ROOT, 'bin/weavex.js');
let D;

before(() => {
  D = mkdtempSync(join(tmpdir(), 'weavex-mcp-mem-test-'));
  spawnSync('git', ['-C', D, 'init', '-q', '-b', 'main']);
  spawnSync('git', ['-C', D, 'config', 'commit.gpgSign', 'false']);
  writeFileSync(join(D, 'api.mjs'), 'export async function listUsers(req) {\n  return query("SELECT * FROM users");\n}\n');
  writeFileSync(join(D, 'db.mjs'), 'export function query(sql) { return []; }\n');
  spawnSync('git', ['-C', D, 'add', '-A']);
  spawnSync('git', ['-C', D, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  spawnSync(process.execPath, [BIN, 'init', D], { encoding: 'utf8' });
  spawnSync(process.execPath, [BIN, 'sync', D], { encoding: 'utf8' });
});
after(() => rmSync(D, { recursive: true, force: true }));

const NEW_TOOLS = ['get_task_context', 'get_session_briefing', 'record_engineering_memory', 'record_session_handover'];

test('MCP_TOOLS registers the 4 workflow tools with valid closed schemas', () => {
  const names = MCP_TOOLS.map((t) => t.name);
  for (const t of NEW_TOOLS) assert.ok(names.includes(t), `${t} registered`);
  assert.ok(names.includes('search_symbols'), 'existing tools preserved');
  const tc = MCP_TOOLS.find((t) => t.name === 'get_task_context');
  assert.deepEqual(tc.inputSchema.required, ['task']);
  assert.equal(tc.inputSchema.additionalProperties, false);
  const rec = MCP_TOOLS.find((t) => t.name === 'record_engineering_memory');
  assert.deepEqual(rec.inputSchema.properties.kind.enum, ['decision', 'failed_approach', 'fix', 'risk']);
});

test('MCP stdio protocol: initialize → tools/list discovers memory tools → offline tools/call', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp', D], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TERM: 'xterm-256color' } });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  let nextId = 1;
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 20000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  try {
    const init = await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'weavex');
    notify('notifications/initialized', {});
    const list = await send('tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    for (const t of NEW_TOOLS) assert.ok(names.includes(t), `discovered ${t}`);
    const ctx = await send('tools/call', { name: 'get_task_context', arguments: { task: 'listUsers' } });
    const ctxJson = JSON.parse(ctx.result.content[0].text);
    assert.equal(ctxJson.semantic.available, false, 'offline fallback');
    assert.ok(Array.isArray(ctxJson.memories));
    const brief = await send('tools/call', { name: 'get_session_briefing', arguments: { cue: 'x' } });
    assert.equal(JSON.parse(brief.result.content[0].text).available, false);
    const bad = await send('tools/call', { name: 'get_task_context', arguments: {} });
    assert.ok(/task/i.test(JSON.parse(bad.result.content[0].text).error), 'required validation');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('exit', r));
  }
});

// --- Mocked-online workflow tools via executeMcpTool (global fetch mocked in-process) ---
function withMockGeniffy(fn) {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.GENIFFY_API_KEY;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: u.pathname, method: opts.method, body, space: opts.headers['X-Geniffy-Space'] });
    const json = (obj, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj });
    if (u.pathname === '/v1/briefing') return json({ briefing: 'Working on user listing.', attempts: [{ text: 'Tried caching', why: 'stale reads', instead: 'invalidate on write' }], memories: [] });
    if (u.pathname === '/v1/search') return json({ memories: [{ id: 'm1', text: 'listUsers lists users from the database', kind: 'fact', labels: { entity: 'function:api.mjs:listUsers', category: 'symbol', project: 'demo' } }], saved: [] });
    if (u.pathname === '/v1/memories' && opts.method === 'POST') return json({ source: { id: 'src_mem', status: 'reading' } }, 201);
    if (u.pathname === '/v1/usage') return json({ plan: 'free' });
    return json({});
  };
  process.env.GENIFFY_API_KEY = 'gnf_live_MCP_MOCK_NOT_REAL';
  const store = openStore(D);
  saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  store.close();
  return Promise.resolve(fn(calls)).finally(() => {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
  });
}

test('get_task_context (mocked Geniffy) resolves recall to a current graph entity with relationships + attempts', () => withMockGeniffy(async (calls) => {
  const res = await executeMcpTool(D, 'get_task_context', { task: 'how does listUsers work' });
  assert.equal(res.semantic.available, true);
  assert.equal(res.semantic.source, 'geniffy');
  assert.ok(res.attempts.length >= 1);
  assert.equal(res.attempts[0].why, 'stale reads');
  const m = res.memories.find((x) => x.entity === 'function:api.mjs:listUsers');
  assert.ok(m, 'resolved to graph entity');
  assert.equal(m.currency, 'current');
  assert.equal(m.file, 'api.mjs');
  assert.ok(calls.some((c) => c.path === '/v1/search' && c.space === 'weavex_demo'));
  assert.ok(!JSON.stringify(res).includes('MCP_MOCK'), 'no key in result');
}));

test('get_session_briefing (mocked Geniffy) returns briefing + failed attempts', () => withMockGeniffy(async () => {
  const res = await executeMcpTool(D, 'get_session_briefing', { cue: 'continue user listing work' });
  assert.equal(res.available, true);
  assert.ok(res.briefing);
  assert.ok(res.attempts.some((a) => a.why === 'stale reads'));
}));

test('record_engineering_memory + record_session_handover (mocked Geniffy) write to the space', () => withMockGeniffy(async (calls) => {
  const rec = await executeMcpTool(D, 'record_engineering_memory', { kind: 'failed_approach', text: 'Caching without invalidation caused stale reads', refs: 'function:api.mjs:listUsers', verified: true });
  assert.equal(rec.ok, true);
  assert.equal(rec.category, 'failed_approach');
  const ho = await executeMcpTool(D, 'record_session_handover', { done: 'fixed listUsers', next: 'add tests', blocked: 'none', session: 's2' });
  assert.equal(ho.ok, true);
  assert.ok(ho.external_id.includes('handover:s2'));
  const adds = calls.filter((c) => c.path === '/v1/memories' && c.method === 'POST');
  assert.ok(adds.length >= 2);
  assert.ok(adds.every((c) => c.body.external_id.startsWith('weavex:')));
  assert.ok(adds.every((c) => c.space === 'weavex_demo'));
}));

test('record_engineering_memory rejects an invalid kind via schema validation', () => withMockGeniffy(async () => {
  const res = await executeMcpTool(D, 'record_engineering_memory', { kind: 'bogus', text: 'x' });
  assert.ok(res.error && /kind/i.test(res.error));
}));

test('memory tools without configuration report unavailable without affecting local tools', async () => {
  const savedKey = process.env.GENIFFY_API_KEY;
  delete process.env.GENIFFY_API_KEY;
  try {
    const store = openStore(D);
    saveMemoryConfig(store, { enabled: false });
    store.close();
    const brief = await executeMcpTool(D, 'get_session_briefing', { cue: 'x' });
    assert.equal(brief.available, false);
    const search = await executeMcpTool(D, 'search_symbols', { query: 'listUsers' });
    assert.ok(search.total >= 1 || (search.items ?? []).length >= 1, 'local search still works');
  } finally {
    if (savedKey !== undefined) process.env.GENIFFY_API_KEY = savedKey;
  }
});