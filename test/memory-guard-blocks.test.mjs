import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  recordGuardBlock, listGuardBlocks, recordMemory, loadManifest, saveMemoryConfig,
} from '../src/memory.mjs';
import { executeMcpTool, MCP_TOOLS } from '../src/mcp.mjs';
import { openStore } from '../src/store.mjs';

const ROOT = '/Users/monojitgoswami/projects/Weavex';
const BIN = join(ROOT, 'bin/weavex.js');

// ---------- orchestration (fake client) ----------
function fakeStore() { const m = {}; return { getMeta: (k) => m[k] ?? null, setMeta: (k, v) => { m[k] = v; }, _m: m }; }
const cfg = (store, project = 'demo') => saveMemoryConfig(store, { enabled: true, space: 'weavex_guard', project, repoId: 'r1' });
function guardClient(overrides = {}) {
  const calls = { add: [] };
  return { calls, async addMemory(input) { calls.add.push(input); return { source: { id: 'src_block', status: 'reading' } }; }, ...overrides };
}
const HIGH = {
  id: 'symbol:removed-used:n1', category: 'removed-used-symbol', severity: 'HIGH', confidence: 'confirmed',
  title: 'Removed function "listUsers" still has surviving consumers',
  explanation: 'listUsers was removed but 2 production callers still import it.',
  file: 'api.mjs', line: 3, nodeIds: ['function:api.mjs:listUsers', 'function:consumer.mjs:main'],
  remediation: 'Restore listUsers or migrate the 2 callers first.',
};
const MEDIUM = {
  id: 'signature:required-param:n2', category: 'signature-breaking', severity: 'MEDIUM',
  title: 'Added required parameter on writeUser()', explanation: 'writeUser now requires 2 params.',
  file: 'api.mjs', nodeIds: ['function:api.mjs:writeUser'], remediation: 'Make the parameter optional.',
};

test('recordGuardBlock records HIGH findings as a verified failed_approach with why/instead/guard labels + graph refs', async () => {
  const store = fakeStore(); cfg(store);
  const c = guardClient();
  const res = await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [HIGH, MEDIUM], mode: 'pre-commit', breakingCount: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.recorded, true);
  assert.equal(res.mode, 'pre-commit');
  assert.equal(res.breakingCount, 1);
  const add = c.calls.add[0];
  assert.equal(add.labels.category, 'failed_approach');
  assert.equal(add.labels.verified, 'true', 'the guard confirmed the break deterministically');
  assert.equal(add.labels.guard, 'pre-commit');
  assert.equal(add.labels.blocked, 'true');
  assert.match(add.labels.why, /listUsers was removed/);
  assert.match(add.labels.instead, /Restore listUsers/);
  assert.match(add.text, /Git Guard blocked a commit/);
  assert.match(add.text, /Removed function "listUsers"/);
  assert.ok(!add.text.includes('Added required parameter'), 'MEDIUM (non-blocking) findings are not recorded');
  assert.ok(add.external_id.startsWith('weavex:r1:memory:failed_approach:'));
  assert.ok(add.text.length < 2000000);
  const entry = loadManifest(store).records[add.external_id];
  assert.equal(entry.kind, 'failed_approach');
  assert.equal(entry.guard, 'pre-commit');
  assert.match(entry.summary, /Removed function "listUsers"/);
  assert.equal(entry.memory, true, 'survives re-sync');
  assert.ok(entry.refs.includes('function:api.mjs:listUsers'));
  assert.ok(entry.refs.includes('api.mjs'));
  assert.ok(!JSON.stringify(add).includes('GENIFFY'), 'no key material');
});

test('recordGuardBlock is idempotent: identical findings reuse the same external_id (one manifest entry)', async () => {
  const store = fakeStore(); cfg(store);
  const c = guardClient();
  const r1 = await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [HIGH], mode: 'pre-commit' });
  const r2 = await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [HIGH], mode: 'pre-commit' });
  assert.equal(r1.external_id, r2.external_id, 'deterministic content hash → same idempotency key');
  assert.equal(c.calls.add.length, 2, 'both sent; Geniffy dedups server-side by external_id');
  assert.equal(Object.keys(loadManifest(store).records).length, 1, 'manifest holds one entry');
});

test('recordGuardBlock skips MEDIUM-only findings; records an incomplete pre-push hold', async () => {
  const store = fakeStore(); cfg(store);
  const c = guardClient();
  const med = await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [MEDIUM], mode: 'pre-commit' });
  assert.equal(med.ok, false);
  assert.equal(med.skipped, true);
  assert.equal(c.calls.add.length, 0, 'nothing recorded for non-blocking findings');
  const inc = await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [], mode: 'pre-push', incomplete: true });
  assert.equal(inc.ok, true);
  assert.equal(inc.recorded, true);
  assert.match(c.calls.add[0].text, /incomplete/i);
  assert.equal(c.calls.add[0].labels.guard, 'pre-push');
});

test('recordGuardBlock degrades safely without a client or on API error (the block stands regardless)', async () => {
  const store = fakeStore(); cfg(store);
  const off = await recordGuardBlock({ root: '/tmp/repo', store, client: null, findings: [HIGH] });
  assert.equal(off.ok, false);
  assert.equal(off.skipped, true);
  const c = guardClient({ async addMemory() { const e = new Error('Geniffy down'); e.code = 'memory_unavailable'; throw e; } });
  const err = await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [HIGH] });
  assert.equal(err.ok, false);
  assert.equal(err.code, 'memory_unavailable');
});

test('recordMemory merges meta labels (why/instead/guard) and stores guard+summary in the manifest', async () => {
  const store = fakeStore(); cfg(store);
  const c = guardClient();
  const res = await recordMemory({ root: '/tmp/repo', store, client: c, kind: 'failed_approach', text: 'tried removing listUsers', refs: ['function:api.mjs:listUsers'], verified: true, meta: { why: 'callers break', instead: 'migrate callers', guard: 'pre-push', summary: 'removed-used break' } });
  assert.equal(res.ok, true);
  const add = c.calls.add[0];
  assert.equal(add.labels.why, 'callers break');
  assert.equal(add.labels.instead, 'migrate callers');
  assert.equal(add.labels.guard, 'pre-push');
  const entry = loadManifest(store).records[res.external_id];
  assert.equal(entry.guard, 'pre-push');
  assert.equal(entry.summary, 'removed-used break');
});

test('listGuardBlocks reads remembered blocks offline from the manifest (newest first, limit)', async () => {
  const store = fakeStore(); cfg(store);
  const c = guardClient();
  await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [HIGH], mode: 'pre-commit' });
  const other = { ...HIGH, id: 'symbol:removed-used:n9', title: 'Removed function "writeUser" still has consumers', explanation: 'writeUser removed.', nodeIds: ['function:api.mjs:writeUser'] };
  await recordGuardBlock({ root: '/tmp/repo', store, client: c, findings: [other], mode: 'pre-push' });
  const res = listGuardBlocks({ store });
  assert.equal(res.ok, true);
  assert.equal(res.total, 2);
  assert.ok(res.blocks.every((b) => b.guard && b.summary && Array.isArray(b.refs)));
  assert.ok(res.blocks.some((b) => b.guard === 'pre-commit') && res.blocks.some((b) => b.guard === 'pre-push'));
  assert.equal(listGuardBlocks({ store, limit: 1 }).total, 1);
  // a non-guard failed_approach is not listed as a guard block
  await recordMemory({ root: '/tmp/repo', store, client: c, kind: 'failed_approach', text: 'manual approach', refs: [] });
  assert.equal(listGuardBlocks({ store }).total, 2, 'only guard-labelled blocks listed');
});

// ---------- MCP tools (real temp repo + mocked Geniffy fetch) ----------
let D;
const API_SRC = 'export async function listUsers(req) {\n  return query("SELECT * FROM users");\n}\n';
before(() => {
  D = mkdtempSync(join(tmpdir(), 'weavex-guard-mcp-'));
  spawnSync('git', ['-C', D, 'init', '-q', '-b', 'main']);
  spawnSync('git', ['-C', D, 'config', 'commit.gpgSign', 'false']);
  writeFileSync(join(D, 'api.mjs'), API_SRC);
  writeFileSync(join(D, 'db.mjs'), 'export function query(sql) { return []; }\n');
  spawnSync('git', ['-C', D, 'add', '-A']);
  spawnSync('git', ['-C', D, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  spawnSync(process.execPath, [BIN, 'init', D], { encoding: 'utf8' });
  spawnSync(process.execPath, [BIN, 'sync', D], { encoding: 'utf8' });
});
after(() => rmSync(D, { recursive: true, force: true }));

function withMockGeniffy(fn) {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.GENIFFY_API_KEY;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: u.pathname, method: opts.method, body, space: opts.headers['X-Geniffy-Space'] });
    const json = (obj, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj });
    if (u.pathname === '/v1/briefing') return json({
      briefing: 'Refactor the users API.', now: [], due: [], lessons: [], attempts: [],
      memories: [{ id: 101, text: 'Git Guard blocked a commit (strict mode): 1 breaking change(s). Removed function "listUsers" still has surviving consumers.', labels: { category: 'failed_approach', verified: 'true', guard: 'pre-commit', blocked: 'true', why: 'listUsers removed but 2 callers remain', instead: 'Restore listUsers or migrate callers first' } }],
    });
    if (u.pathname === '/v1/memories' && opts.method === 'POST') return json({ source: { id: 'src_block', status: 'reading' } }, 201);
    if (u.pathname === '/v1/usage') return json({ plan: 'pro' });
    return json({});
  };
  process.env.GENIFFY_API_KEY = 'gnf_live_GUARD_MCP_NOT_REAL';
  const store = openStore(D);
  saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  store.close();
  return Promise.resolve(fn(calls)).finally(() => {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
  });
}

test('get_session_briefing surfaces a remembered Git Guard block as a prior failed attempt (why/instead)', () => withMockGeniffy(async () => {
  const res = await executeMcpTool(D, 'get_session_briefing', { cue: 'refactor the users API' });
  assert.equal(res.available, true);
  const block = res.attempts.find((a) => /Git Guard blocked/.test(a.text));
  assert.ok(block, 'the guard block appears in the briefing attempts');
  assert.match(block.why, /listUsers removed/);
  assert.match(block.instead, /Restore listUsers/);
  assert.ok(!JSON.stringify(res).includes('GUARD_MCP'), 'no key in result');
}));

test('record_engineering_memory forwards why/instead as labels (mocked)', () => withMockGeniffy(async (calls) => {
  const res = await executeMcpTool(D, 'record_engineering_memory', { kind: 'failed_approach', text: 'Removing listUsers breaks consumers', why: '2 callers import it', instead: 'migrate callers first', verified: true });
  assert.equal(res.ok, true);
  const post = calls.find((c) => c.path === '/v1/memories' && c.method === 'POST');
  assert.equal(post.body.labels.category, 'failed_approach');
  assert.equal(post.body.labels.why, '2 callers import it');
  assert.equal(post.body.labels.instead, 'migrate callers first');
  assert.equal(post.body.labels.verified, 'true');
  assert.equal(post.space, 'weavex_demo');
}));

test('record_engineering_memory schema accepts why/instead and stays closed', () => withMockGeniffy(async () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'record_engineering_memory');
  assert.equal(tool.inputSchema.properties.why.type, 'string');
  assert.equal(tool.inputSchema.properties.instead.type, 'string');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match((await executeMcpTool(D, 'record_engineering_memory', { kind: 'decision', text: 'x', bogus: 1 })).error, /bogus|additional|unknown/i);
}));

// ---------- CLI: deterministic block + graceful auto-record degradation (offline, no key) ----------
test('weavex check --strict blocks a real breaking change offline; nothing recorded without a key', () => {
  const E = mkdtempSync(join(tmpdir(), 'weavex-guard-cli-'));
  try {
    spawnSync('git', ['-C', E, 'init', '-q', '-b', 'main']);
    spawnSync('git', ['-C', E, 'config', 'commit.gpgSign', 'false']);
    writeFileSync(join(E, 'api.mjs'), 'export function listUsers(q) { return q; }\n');
    writeFileSync(join(E, 'consumer.mjs'), 'import { listUsers } from "./api.mjs";\nexport function main() { return listUsers({}); }\n');
    spawnSync('git', ['-C', E, 'add', '-A']);
    spawnSync('git', ['-C', E, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
    spawnSync(process.execPath, [BIN, 'init', E], { encoding: 'utf8' });
    spawnSync(process.execPath, [BIN, 'sync', E], { encoding: 'utf8' });
    // enable memory but provide NO key → auto-record must degrade gracefully, block must stand
    const st = openStore(E); saveMemoryConfig(st, { enabled: true, space: 'weavex_cli', project: 'demo', repoId: 'r1' }); st.close();
    // breaking change: remove the used export
    writeFileSync(join(E, 'api.mjs'), 'export function writeUser(u) { return u; }\n');
    spawnSync('git', ['-C', E, 'add', '-A']);
    const env = { ...process.env, GENIFFY_API_KEY: '', NO_COLOR: '1', TERM: 'dumb' };
    const r = spawnSync(process.execPath, [BIN, 'check', '--staged', '--strict', '--json', E], { encoding: 'utf8', env });
    assert.equal(r.status, 1, 'strict mode blocks the breaking commit');
    const payload = JSON.parse(r.stdout);
    assert.ok((payload.summary?.breakingChanges ?? 0) > 0, 'a breaking change was detected');
    const blocks = spawnSync(process.execPath, [BIN, 'memory', 'blocks', '--dir', E, '--json'], { encoding: 'utf8', env });
    assert.equal(JSON.parse(blocks.stdout).total, 0, 'no key → nothing recorded, but the block stood');
  } finally {
    rmSync(E, { recursive: true, force: true });
  }
});