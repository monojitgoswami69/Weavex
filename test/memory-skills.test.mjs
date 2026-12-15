import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGeniffyClient, GENIFFY_BASE_URL } from '../src/geniffy.mjs';
import {
  validateMentions, recordSession, matchSkills, checkSkills, skillOutcome, correctMemory,
  loadManifest, saveMemoryConfig,
} from '../src/memory.mjs';
import { executeMcpTool, MCP_TOOLS } from '../src/mcp.mjs';
import { openStore } from '../src/store.mjs';

const KEY = 'gnf_live_SKILLS_TEST_NOT_REAL';
const ROOT = '/Users/monojitgoswami/projects/Weavex';
const BIN = join(ROOT, 'bin/weavex.js');

// ---------- client request shapes (mocked fetch) ----------
function mockFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
    const r = handler(url, opts, calls.length) || { status: 200, body: {} };
    return { ok: r.status < 400, status: r.status, headers: { get: (k) => (r.headers || {})[k.toLowerCase()] ?? null }, json: async () => r.body };
  };
  fn.calls = calls;
  return fn;
}
const ok = (body, status = 200, headers = {}) => ({ status, body, headers });
const client = (fetchImpl, extra = {}) => createGeniffyClient({ apiKey: KEY, space: 'weavex_test', fetchImpl, maxRetries: 2, ...extra });

test('saveSession POSTs messages + session metadata to /memories (session id is the idempotency key)', async () => {
  const f = mockFetch(() => ok({ source: { id: 'src_sess', status: 'reading' } }, 201));
  const c = client(f);
  const messages = [{ role: 'user', content: 'fix the stale reads' }, { role: 'assistant', content: 'invalidated cache', tool_calls: [{ name: 'edit' }] }];
  await c.saveSession({ messages, session: 's1', session_meta: { tool: 'cursor', branch: 'main', commits: 'abc', finished: true }, project: 'demo', title: 'fix session' });
  const call = f.calls[0];
  assert.equal(call.method, 'POST');
  assert.ok(call.url.endsWith('/v1/memories'));
  assert.deepEqual(call.body.messages, messages);
  assert.equal(call.body.session, 's1', 'session is the string id');
  assert.equal(call.body.session_meta.tool, 'cursor');
  assert.equal(call.body.session_meta.branch, 'main');
  assert.equal(call.body.project, 'demo');
  assert.equal(call.body.external_id, undefined, 'session and external_id are mutually exclusive');
  assert.equal(call.headers['X-Geniffy-Space'], 'weavex_test');
  assert.ok(!JSON.stringify(call.body).includes('SKILLS_TEST'), 'key never in body');
});

test('matchSkills POSTs error text (command on a "$ " line) to /skills/match (read-retryable)', async () => {
  let n = 0;
  const f = mockFetch(() => { n += 1; return n === 1 ? ok({ error: { code: 'memory_unavailable', message: 'down' } }, 502) : ok({ skills: [{ id: 'sk_1', card: '1. invalidate' }], attempts: [] }); });
  const c = client(f);
  const res = await c.matchSkills({ project: 'demo', text: 'TypeError: stale read\n$ npm test', k: 3, tool: 'weavex' });
  assert.equal(n, 2, 'read retried on transient 502');
  assert.ok(f.calls[0].url.endsWith('/v1/skills/match'));
  assert.equal(f.calls[0].body.text, 'TypeError: stale read\n$ npm test');
  assert.equal(f.calls[0].body.k, 3);
  assert.equal(f.calls[0].body.command, undefined, 'command is folded into text, not a separate field');
  assert.equal(f.calls[0].body.project, 'demo');
  assert.equal(res.skills[0].id, 'sk_1');
});

test('listSkills / listAttempts / listSessions / getSession use GET with space + filters', async () => {
  const f = mockFetch((url) => {
    if (url.includes('/v1/skills')) return ok({ skills: [] });
    if (url.includes('/v1/attempts')) return ok({ attempts: [] });
    if (url.includes('/v1/sessions/')) return ok({ id: 'sess_1', turns: [] });
    if (url.includes('/v1/sessions')) return ok({ sessions: [] });
    return ok({});
  });
  const c = client(f);
  await c.listSkills({ project: 'demo', limit: 50 });
  await c.listAttempts({ project: 'demo' });
  await c.listSessions({ project: 'demo', tool: 'agent' });
  await c.getSession('sess_1');
  assert.ok(f.calls[0].url.includes('/v1/skills?') && f.calls[0].url.includes('project=demo') && f.calls[0].url.includes('limit=50'));
  assert.ok(f.calls[1].url.includes('/v1/attempts?'));
  assert.ok(f.calls[2].url.includes('/v1/sessions?') && f.calls[2].url.includes('tool=agent'));
  assert.ok(f.calls[3].url.includes('/v1/sessions/sess_1'));
  assert.ok(f.calls.every((x) => x.method === 'GET'));
});

test('checkSkill POSTs ok/missing to /skills/{id}/check; skillOutcome POSTs helped to /outcome', async () => {
  const f = mockFetch((url) => url.includes('/check') ? ok({ id: 'sk_1', review: 'parked', status: 'current' }) : ok({ id: 'sk_1', helped: 1, failed: 0 }));
  const c = client(f);
  await c.checkSkill('sk_1', { ok: false, missing: ['gone.mjs'] });
  await c.skillOutcome('sk_1', true);
  assert.ok(f.calls[0].url.endsWith('/v1/skills/sk_1/check'));
  assert.equal(f.calls[0].body.ok, false);
  assert.deepEqual(f.calls[0].body.missing, ['gone.mjs']);
  assert.ok(f.calls[1].url.endsWith('/v1/skills/sk_1/outcome'));
  assert.equal(f.calls[1].body.helped, true);
});

test('correctMemory PATCHes the numeric memory id with the correction text', async () => {
  const f = mockFetch(() => ok({ source: { id: 'src_corr', status: 'reading' } }));
  const c = client(f);
  await c.correctMemory(42, 'Actually the cache is invalidated on write');
  assert.equal(f.calls[0].method, 'PATCH');
  assert.ok(f.calls[0].url.endsWith('/v1/memories/42'));
  assert.equal(f.calls[0].body.text, 'Actually the cache is invalidated on write');
});

// ---------- validateMentions (graph currency) ----------
const g = () => ({ files: { 'api.mjs': {}, 'src/db.mjs': {} }, nodes: [{ id: 'function:api.mjs:listUsers', name: 'listUsers', type: 'function' }, { id: 'function:src/db.mjs:query', name: 'query', type: 'function' }] });

test('validateMentions: files + symbols verified found/missing; commands not graph-checkable → found', () => {
  const { found, missing } = validateMentions(g(), ['api.mjs', 'listUsers', 'gone.mjs', 'removedFn', 'npm test', 'src/db.mjs']);
  assert.deepEqual(found.sort(), ['api.mjs', 'listUsers', 'npm test', 'src/db.mjs'].sort());
  assert.deepEqual(missing.sort(), ['gone.mjs', 'removedFn'].sort());
});

test('validateMentions: basename match + empty/undefined safe', () => {
  assert.deepEqual(validateMentions(g(), ['db.mjs']).found, ['db.mjs'], 'basename resolves');
  assert.deepEqual(validateMentions(g(), []), { found: [], missing: [] });
  assert.deepEqual(validateMentions(null, ['api.mjs']), { found: [], missing: ['api.mjs'] });
});

test('validateMentions: Geniffy object mentions {files,symbols,commands,errors}; method calls not graph-checkable', () => {
  const { found, missing } = validateMentions(g(), { files: ['api.mjs', 'gone.mjs'], symbols: ['listUsers', 'removedFn', 'cache.delete'], commands: ['npm test'], errors: ['FAIL stale'] });
  assert.deepEqual(found.sort(), ['api.mjs', 'cache.delete', 'listUsers', 'npm test'].sort());
  assert.deepEqual(missing.sort(), ['gone.mjs', 'removedFn'].sort());
});

// ---------- orchestration (fake client) ----------
function fakeStore() { const m = {}; return { getMeta: (k) => m[k] ?? null, setMeta: (k, v) => { m[k] = v; }, _m: m }; }
const cfg = (store, project = 'demo') => saveMemoryConfig(store, { enabled: true, space: 'weavex_skills', project, repoId: 'r1' });
const withKey = (fn) => { const s = process.env.GENIFFY_API_KEY; process.env.GENIFFY_API_KEY = KEY; try { return fn(); } finally { if (s === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = s; } };
function skillClient(overrides = {}) {
  const calls = { session: [], match: [], check: [], outcome: [], correct: [], list: [] };
  return {
    calls,
    async saveSession(input) { calls.session.push(input); return { source: { id: 'src_sess', status: 'reading' } }; },
    async matchSkills(input) { calls.match.push(input); return { skills: [{ id: 'sk_1', title: 'Invalidate cache on write', statement: 'Invalidate the users cache on write', applies_when: 'stale reads after write', review: 'live', card: '1. invalidate', mentions: { files: ['api.mjs'], symbols: ['listUsers'], commands: ['npm test'] } }, { id: 'sk_2', title: 'Old fix', mentions: { files: ['gone.mjs'], symbols: ['removedFn'] } }, { id: 'sk_3', title: 'Half', mentions: { files: ['api.mjs', 'gone.mjs'] } }], attempts: [{ id: 'at_1', line: 'Tried caching without invalidation', result: 'stale reads persisted', instead: 'invalidate on write', why: 'stale reads' }] }; },
    async listSkills(input) { calls.list.push(input); return { skills: [{ id: 'sk_1', title: 'Invalidate cache on write', mentions: { files: ['api.mjs'], symbols: ['listUsers'] } }, { id: 'sk_2', title: 'Old fix', mentions: { files: ['gone.mjs'] } }] }; },
    async checkSkill(id, input) { calls.check.push({ id, ...input }); return { id, review: input.ok ? 'live' : 'parked', status: 'current', checked_at: '2026-12-15T00:00:00Z' }; },
    async skillOutcome(id, helped) { calls.outcome.push({ id, helped }); return { id, helped: helped ? 1 : 0, failed: helped ? 0 : 1, status: 'current' }; },
    async correctMemory(id, text) { calls.correct.push({ id, text }); return { source: { id: 'src_corr' } }; },
    ...overrides,
  };
}

test('recordSession saves whole session, sanitizes tool, writes a memory:true manifest entry', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = skillClient();
  const messages = [{ role: 'user', content: 'fix' }, { role: 'assistant', content: 'done', tool_calls: [{ name: 'edit' }] }];
  const res = await recordSession({ root: '/tmp/repo', store, client: c, messages, session: { id: 's1', tool: 'cursor', branch: 'main', commits: 'abc' }, title: 'fix session' });
  assert.equal(res.ok, true);
  assert.equal(res.sessionRef, 's1');
  assert.equal(res.external_id, 'weavex:r1:session:s1');
  assert.equal(c.calls.session[0].session, 's1', 'session is the string id');
  assert.equal(c.calls.session[0].session_meta.tool, 'cursor');
  assert.equal(c.calls.session[0].session_meta.branch, 'main');
  assert.deepEqual(c.calls.session[0].messages, messages);
  assert.equal(c.calls.session[0].external_id, undefined, 'session id is the source key; no external_id sent');
  assert.equal(c.calls.session[0].said_at, undefined, 'said_at is incompatible with sessions');
  const entry = loadManifest(store).records[res.external_id];
  assert.equal(entry.kind, 'session');
  assert.equal(entry.memory, true, 'session survives re-sync (memory:true)');
  // custom tool names are allowed ("or your own name for it"); default is agent
  const res2 = await recordSession({ root: '/tmp/repo', store, client: c, messages, session: { id: 's2', tool: 'bogus-tool' } });
  assert.equal(c.calls.session[1].session_meta.tool, 'bogus-tool');
  const res3 = await recordSession({ root: '/tmp/repo', store, client: c, messages, session: { id: 's3' } });
  assert.equal(c.calls.session[2].session_meta.tool, 'agent', 'defaults to agent');
  assert.equal(res2.ok, true);
  assert.equal(res3.ok, true);
}));

test('recordSession rejects empty messages and missing client', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = skillClient();
  assert.equal((await recordSession({ root: '/tmp/repo', store, client: c, messages: [] })).ok, false);
  assert.equal((await recordSession({ root: '/tmp/repo', store, client: c, messages: 'not-array' })).ok, false);
  assert.equal((await recordSession({ root: '/tmp/repo', store, client: null, messages: [{ role: 'user', content: 'x' }] })).ok, false);
}));

test('matchSkills validates skill mentions against the graph (current/partial/stale) + maps attempts', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = skillClient();
  const res = await matchSkills({ root: '/tmp/repo', store, graph: g(), client: c, error: 'TypeError: stale read', command: 'npm test' });
  assert.equal(res.semantic.available, true);
  assert.equal(c.calls.match[0].text, 'TypeError: stale read\n$ npm test');
  assert.equal(c.calls.match[0].k, 3);
  const byId = Object.fromEntries(res.skills.map((s) => [s.id, s]));
  assert.equal(byId.sk_1.currency, 'current');
  assert.equal(byId.sk_2.currency, 'stale');
  assert.equal(byId.sk_3.currency, 'partial');
  assert.deepEqual(byId.sk_1.mentionsMissing, []);
  assert.deepEqual(byId.sk_2.mentionsMissing.sort(), ['gone.mjs', 'removedFn'].sort());
  assert.equal(res.attempts[0].why, 'stale reads');
  assert.equal(res.attempts[0].instead, 'invalidate on write');
}));

test('matchSkills degrades safely without a client or on API error', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const off = await matchSkills({ root: '/tmp/repo', store, graph: g(), client: null, error: 'x' });
  assert.equal(off.semantic.available, false);
  assert.equal(off.semantic.source, 'local');
  const c = skillClient({ async matchSkills() { const e = new Error('Geniffy down'); e.code = 'memory_unavailable'; throw e; } });
  const err = await matchSkills({ root: '/tmp/repo', store, graph: g(), client: c, error: 'x' });
  assert.equal(err.semantic.available, false);
  assert.equal(err.semantic.code, 'memory_unavailable');
  assert.deepEqual(err.skills, []);
}));

test('checkSkills lists active skills and reports found/missing to Geniffy per skill', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = skillClient();
  const res = await checkSkills({ root: '/tmp/repo', store, graph: g(), client: c });
  assert.equal(res.ok, true);
  assert.equal(res.total, 2);
  assert.equal(c.calls.list[0].limit, 100);
  const sk1 = c.calls.check.find((x) => x.id === 'sk_1');
  assert.equal(sk1.ok, true);
  assert.deepEqual(sk1.missing, []);
  const sk2 = c.calls.check.find((x) => x.id === 'sk_2');
  assert.equal(sk2.ok, false);
  assert.deepEqual(sk2.missing, ['gone.mjs']);
  assert.equal(res.checked.find((x) => x.id === 'sk_1').skillState, 'live');
  assert.equal(res.checked.find((x) => x.id === 'sk_2').skillState, 'parked');
}));

test('skillOutcome requires an id and reports helped/failed', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = skillClient();
  assert.equal((await skillOutcome({ client: c, id: '', helped: true })).ok, false);
  const good = await skillOutcome({ client: c, id: 'sk_1', helped: true });
  assert.equal(good.ok, true);
  assert.equal(c.calls.outcome[0].helped, true);
  const bad = await skillOutcome({ client: c, id: 'sk_1', helped: false });
  assert.equal(bad.failed, 1);
  assert.equal((await skillOutcome({ client: null, id: 'sk_1', helped: true })).ok, false);
}));

test('correctMemory requires id + text and forwards to the client', () => withKey(async () => {
  const store = fakeStore(); cfg(store);
  const c = skillClient();
  assert.equal((await correctMemory({ root: '/tmp/repo', store, client: c, id: null, text: 'x' })).ok, false);
  assert.equal((await correctMemory({ root: '/tmp/repo', store, client: c, id: 42, text: '  ' })).ok, false);
  const res = await correctMemory({ root: '/tmp/repo', store, client: c, id: 42, text: 'Actually invalidated on write' });
  assert.equal(res.ok, true);
  assert.equal(c.calls.correct[0].id, 42);
  assert.equal(c.calls.correct[0].text, 'Actually invalidated on write');
  assert.equal((await correctMemory({ root: '/tmp/repo', store, client: null, id: 42, text: 'x' })).ok, false);
}));

// ---------- MCP tools (real temp repo + mocked Geniffy fetch) ----------
let D;
before(() => {
  D = mkdtempSync(join(tmpdir(), 'weavex-skills-mcp-'));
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

const SKILL_TOOLS = ['match_skills', 'record_session', 'check_skills', 'record_skill_outcome', 'correct_memory'];

test('MCP_TOOLS registers the 5 skill/session tools with closed schemas', () => {
  const names = MCP_TOOLS.map((t) => t.name);
  for (const t of SKILL_TOOLS) assert.ok(names.includes(t), `${t} registered`);
  const match = MCP_TOOLS.find((t) => t.name === 'match_skills');
  assert.deepEqual(match.inputSchema.required, ['error']);
  assert.equal(match.inputSchema.additionalProperties, false);
  const outcome = MCP_TOOLS.find((t) => t.name === 'record_skill_outcome');
  assert.deepEqual(outcome.inputSchema.required, ['id', 'helped']);
  assert.equal(outcome.inputSchema.properties.helped.type, 'boolean');
  const sess = MCP_TOOLS.find((t) => t.name === 'record_session');
  assert.deepEqual(sess.inputSchema.required, ['messages']);
  assert.equal(sess.inputSchema.properties.messages.type, 'array');
});

function withMockGeniffy(fn) {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.GENIFFY_API_KEY;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: u.pathname, method: opts.method, body, space: opts.headers['X-Geniffy-Space'] });
    const json = (obj, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => obj });
    if (u.pathname === '/v1/skills/match') return json({ skills: [{ id: 'sk_1', title: 'Invalidate cache on write', applies_when: 'stale reads after write', review: 'live', card: '1. invalidate on write', mentions: { files: ['api.mjs'], symbols: ['listUsers'], commands: ['npm test'] } }], attempts: [{ id: 'at_1', line: 'Tried caching without invalidation', instead: 'invalidate on write', why: 'stale reads' }], project: 'demo' });
    if (u.pathname === '/v1/skills' && opts.method === 'GET') return json({ skills: [{ id: 'sk_1', title: 'Invalidate cache on write', review: 'live', mentions: { files: ['api.mjs'], symbols: ['listUsers'] }, helped: 1, failed: 0 }] });
    if (u.pathname === '/v1/skills/sk_1/check') return json({ id: 'sk_1', review: 'live', status: 'current', checked_at: '2026-12-15T00:00:00Z', missing: [] });
    if (u.pathname === '/v1/skills/sk_1/outcome') return json({ id: 'sk_1', helped: body.helped ? 1 : 0, failed: body.helped ? 0 : 1, status: 'current' });
    if (u.pathname === '/v1/memories' && opts.method === 'POST') return json({ source: { id: 'src_sess', status: 'reading' } }, 201);
    if (u.pathname === '/v1/memories/42' && opts.method === 'PATCH') return json({ source: { id: 'src_corr', status: 'reading' } });
    if (u.pathname === '/v1/usage') return json({ plan: 'pro' });
    return json({});
  };
  process.env.GENIFFY_API_KEY = 'gnf_live_SKILLS_MCP_NOT_REAL';
  const store = openStore(D);
  saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
  store.close();
  return Promise.resolve(fn(calls)).finally(() => {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
  });
}

test('match_skills (mocked) returns a graph-validated proven fix + failed attempts on an error', () => withMockGeniffy(async (calls) => {
  const res = await executeMcpTool(D, 'match_skills', { error: 'TypeError: stale read after write', command: 'npm test' });
  assert.equal(res.semantic.available, true);
  assert.equal(res.skills[0].id, 'sk_1');
  assert.equal(res.skills[0].currency, 'current', 'api.mjs + listUsers exist in the graph');
  assert.deepEqual(res.skills[0].mentionsMissing, []);
  assert.ok(res.skills[0].card);
  assert.equal(res.attempts[0].why, 'stale reads');
  assert.ok(calls.some((c) => c.path === '/v1/skills/match' && c.space === 'weavex_demo'));
  assert.ok(!JSON.stringify(res).includes('SKILLS_MCP'), 'no key in result');
}));

test('record_session (mocked) saves the whole session with tool calls to the space', () => withMockGeniffy(async (calls) => {
  const messages = [{ role: 'user', content: 'fix stale reads' }, { role: 'assistant', content: 'invalidated cache on write', tool_calls: [{ name: 'edit', arguments: { file: 'api.mjs' } }] }, { role: 'tool', content: 'npm test passed' }];
  const res = await executeMcpTool(D, 'record_session', { messages, session: { id: 's1', tool: 'agent', branch: 'main', commits: 'abc123' }, title: 'fix stale reads' });
  assert.equal(res.ok, true);
  assert.equal(res.sessionRef, 's1');
  const post = calls.find((c) => c.path === '/v1/memories' && c.method === 'POST');
  assert.deepEqual(post.body.messages, messages);
  assert.equal(post.body.session, 's1', 'session is the string id');
  assert.equal(post.body.session_meta.tool, 'agent');
  assert.equal(post.body.external_id, undefined, 'session id is the source key; no external_id');
  assert.equal(post.space, 'weavex_demo');
}));

test('check_skills (mocked) validates skill mentions against the current graph', () => withMockGeniffy(async (calls) => {
  const res = await executeMcpTool(D, 'check_skills', {});
  assert.equal(res.ok, true);
  assert.equal(res.total, 1);
  assert.equal(res.checked[0].skillState, 'live');
  assert.deepEqual(res.checked[0].mentionsFound.sort(), ['api.mjs', 'listUsers'].sort());
  const check = calls.find((c) => c.path === '/v1/skills/sk_1/check');
  assert.equal(check.body.ok, true);
  assert.deepEqual(check.body.missing, []);
}));

test('record_skill_outcome + correct_memory (mocked) write to the space', () => withMockGeniffy(async (calls) => {
  const out = await executeMcpTool(D, 'record_skill_outcome', { id: 'sk_1', helped: true });
  assert.equal(out.ok, true);
  assert.equal(out.helped, true);
  const corr = await executeMcpTool(D, 'correct_memory', { id: 42, text: 'Actually the cache is invalidated on every write' });
  assert.equal(corr.ok, true);
  assert.ok(calls.some((c) => c.path === '/v1/skills/sk_1/outcome' && c.body.helped === true));
  const patch = calls.find((c) => c.path === '/v1/memories/42' && c.method === 'PATCH');
  assert.equal(patch.body.text, 'Actually the cache is invalidated on every write');
}));

test('skill/session tools enforce schema validation (required + types + closed objects)', () => withMockGeniffy(async () => {
  assert.ok(/error/i.test((await executeMcpTool(D, 'match_skills', {})).error));
  assert.ok(/helped/i.test((await executeMcpTool(D, 'record_skill_outcome', { id: 'sk_1' })).error));
  assert.ok(/helped/i.test((await executeMcpTool(D, 'record_skill_outcome', { id: 'sk_1', helped: 'yes' })).error), 'boolean enforced');
  assert.ok(/text/i.test((await executeMcpTool(D, 'correct_memory', { id: 42 })).error));
  assert.ok(/messages/i.test((await executeMcpTool(D, 'record_session', {})).error));
  assert.ok(/bogus|additional|unknown/i.test((await executeMcpTool(D, 'match_skills', { error: 'x', bogus: 1 })).error), 'closed object');
}));

test('skill/session tools without a key report unavailable; local tools still work', async () => {
  const savedKey = process.env.GENIFFY_API_KEY;
  delete process.env.GENIFFY_API_KEY;
  try {
    const store = openStore(D);
    saveMemoryConfig(store, { enabled: true, space: 'weavex_demo', project: 'demo', repoId: 'r1' });
    store.close();
    const match = await executeMcpTool(D, 'match_skills', { error: 'x' });
    assert.equal(match.semantic.available, false);
    assert.equal((await executeMcpTool(D, 'record_session', { messages: [{ role: 'user', content: 'x' }] })).ok, false);
    assert.equal((await executeMcpTool(D, 'correct_memory', { id: 42, text: 'x' })).ok, false);
    assert.equal((await executeMcpTool(D, 'check_skills', {})).ok, false);
    const search = await executeMcpTool(D, 'search_symbols', { query: 'listUsers' });
    assert.ok(search.total >= 1 || (search.items ?? []).length >= 1, 'local search still works');
  } finally {
    if (savedKey !== undefined) process.env.GENIFFY_API_KEY = savedKey;
  }
});
