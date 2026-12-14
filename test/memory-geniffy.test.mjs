import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGeniffyClient, GeniffyError, isValidSpaceName, deriveSpaceName,
  clientFromEnv, loadMemoryEnv, GENIFFY_BASE_URL,
} from '../src/geniffy.mjs';

const KEY = 'gnf_live_UNIT_TEST_KEY_NOT_REAL';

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

test('client sends Bearer auth + X-Geniffy-Space; key never in body', async () => {
  const f = mockFetch(() => ok({ plan: 'free' }));
  const c = client(f);
  await c.usage();
  assert.equal(f.calls[0].headers.Authorization, `Bearer ${KEY}`);
  assert.equal(f.calls[0].headers['X-Geniffy-Space'], 'weavex_test');
  assert.ok(f.calls[0].url.startsWith(GENIFFY_BASE_URL));
  assert.ok(!JSON.stringify(f.calls[0].body ?? {}).includes('UNIT_TEST_KEY'));
});

test('bad_key 401 surfaces code/status/requestId without leaking the key', async () => {
  const c = client(mockFetch(() => ok({ error: { code: 'bad_key', message: 'Invalid API key', request_id: 'req_abc' } }, 401, { 'x-request-id': 'req_abc' })));
  await assert.rejects(() => c.search({ q: 'x' }), (e) => {
    assert.ok(e instanceof GeniffyError);
    assert.equal(e.code, 'bad_key');
    assert.equal(e.status, 401);
    assert.equal(e.requestId, 'req_abc');
    assert.ok(!e.message.includes('UNIT_TEST_KEY'), 'error message must not contain key');
    return true;
  });
});

test('revoked/expired (403 wrong_key) and out_of_scope are surfaced', async () => {
  for (const [status, code] of [[403, 'wrong_key'], [403, 'out_of_scope'], [402, 'allowance_used']]) {
    const c = client(mockFetch(() => ok({ error: { code, message: 'no' } }, status)));
    await assert.rejects(() => c.briefing({ cue: 'x' }), (e) => e.code === code && e.status === status && !e.message.includes('UNIT_TEST_KEY'));
  }
});

test('429 busy with Retry-After is retried then succeeds', async () => {
  let n = 0;
  const c = client(mockFetch(() => { n += 1; return n === 1 ? ok({ error: { code: 'busy', message: 'slow' } }, 429, { 'retry-after': '0' }) : ok({ memories: [{ id: 'm1' }] }); }));
  const res = await c.search({ q: 'x' });
  assert.equal(n, 2);
  assert.equal(res.memories[0].id, 'm1');
});

test('502 memory_unavailable / 503 not_ready retried for reads', async () => {
  let n = 0;
  const c = client(mockFetch(() => { n += 1; return n === 1 ? ok({ error: { code: 'memory_unavailable', message: 'down' } }, 502) : ok({ memories: [] }); }));
  await c.search({ q: 'x' });
  assert.equal(n, 2);
});

test('network failure retries then reports offline-safe error', async () => {
  const c = client(mockFetch(() => { throw new Error('ECONNREFUSED'); }));
  await assert.rejects(() => c.search({ q: 'x' }), (e) => e instanceof GeniffyError && /Local graph tools still work/.test(e.message) && !e.message.includes('UNIT_TEST_KEY'));
});

test('non-idempotent add does not retry on 5xx; idempotent (external_id) add does', async () => {
  let n = 0;
  const c = client(mockFetch(() => { n += 1; return ok({ error: { code: 'memory_unavailable', message: 'down' } }, 502); }));
  await assert.rejects(() => c.addMemory({ text: 'hi' }));
  assert.equal(n, 1, 'non-idempotent add not retried on 502');
  let m = 0;
  const c2 = client(mockFetch(() => { m += 1; return m === 1 ? ok({ error: { code: 'busy', message: 'conflict' } }, 409) : ok({ source: { id: 's1' } }, 201); }));
  const res = await c2.addMemory({ text: 'hi', external_id: 'weavex:r:memory:x' });
  assert.equal(m, 2, 'idempotent add retried on 409 busy');
  assert.equal(res.source.id, 's1');
});

test('timeout produces a GeniffyError (no hang)', async () => {
  const c = createGeniffyClient({ apiKey: KEY, space: 'weavex_test', timeoutMs: 20, maxRetries: 0, fetchImpl: (url, opts) => new Promise((_, rej) => { opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }); }) });
  await assert.rejects(() => c.addMemory({ text: 'x' }), (e) => e instanceof GeniffyError && e.code === 'timeout');
});

test('space name validation and stable isolated derivation', () => {
  assert.equal(isValidSpaceName('weavex_abc.123@x+y-z'), true);
  assert.equal(isValidSpaceName(''), false);
  assert.equal(isValidSpaceName('bad space'), false);
  assert.equal(isValidSpaceName('_leading'), false);
  assert.equal(isValidSpaceName('a'.repeat(129)), false);
  const a = deriveSpaceName('git@github.com:org/repo.git');
  const b = deriveSpaceName('git@github.com:org/other.git');
  assert.equal(a, deriveSpaceName('git@github.com:org/repo.git'), 'stable');
  assert.notEqual(a, b, 'isolated per repo');
  assert.ok(isValidSpaceName(a));
});

test('createGeniffyClient rejects missing key / invalid space', () => {
  assert.throws(() => createGeniffyClient({ space: 'weavex_x', fetchImpl: mockFetch(() => ok({})) }), (e) => e.code === 'bad_key');
  assert.throws(() => createGeniffyClient({ apiKey: KEY, space: 'bad space', fetchImpl: mockFetch(() => ok({})) }), (e) => e.code === 'bad_space');
});

test('waitSource caps wait at 50s and deleteSource handles not_found', async () => {
  const f = mockFetch((url) => url.includes('/sources/') ? ok({ source: { id: 's1', status: 'learned', facts: 2 } }) : ok({ deleted: 1 }));
  const c = client(f);
  await c.waitSource('s1', 999);
  assert.ok(f.calls[0].url.includes('wait=50'), 'wait capped at 50');
  const c2 = client(mockFetch(() => ok({ error: { code: 'not_found', message: 'gone' } }, 404)));
  await assert.rejects(() => c2.deleteSource({ external_id: 'weavex:r:x' }), (e) => e.code === 'not_found' && e.status === 404);
});

test('batch, correct, forget, forgetSpace, createKey hit the right endpoints', async () => {
  const f = mockFetch((url, opts) => {
    if (url.endsWith('/memories/batch')) return ok({ results: [{ source: { id: 's1' } }], added: 1, failed: 0 }, 202);
    if (opts.method === 'PATCH') return ok({ id: 'm1', corrected: true });
    if (opts.method === 'DELETE' && url.includes('/spaces/')) return ok({ deleted: 9 });
    if (opts.method === 'DELETE') return ok({ deleted: 1 });
    if (url.endsWith('/keys')) return ok({ key: 'gnf_live_shown_once', id: 'k1' }, 201);
    return ok({});
  });
  const c = client(f);
  const b = await c.addBatch([{ text: 'a', external_id: 'weavex:r:a' }]);
  assert.equal(b.added, 1);
  await c.correctMemory('m1', 'the right fact');
  await c.forgetMemory('m1');
  const fs = await c.forgetSpace('weavex_test');
  assert.equal(fs.deleted, 9);
  await c.createKey({ name: 'teammate', expires_at: '2027-01-01T00:00:00Z' });
  assert.ok(f.calls.some((x) => x.url.endsWith('/keys') && x.body.space === 'weavex_test'));
});

test('clientFromEnv is null when disabled/unconfigured/keyless; client when ready', () => {
  const saved = process.env.GENIFFY_API_KEY;
  try {
    delete process.env.GENIFFY_API_KEY;
    assert.equal(clientFromEnv({ enabled: true, space: 'weavex_x' }), null, 'no key → null');
    process.env.GENIFFY_API_KEY = KEY;
    assert.equal(clientFromEnv({ enabled: false, space: 'weavex_x' }), null, 'disabled → null');
    assert.equal(clientFromEnv({ enabled: true }), null, 'no space → null');
    const c = clientFromEnv({ enabled: true, space: 'weavex_x' });
    assert.ok(c && c.space === 'weavex_x');
  } finally {
    if (saved === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = saved;
  }
});

test('loadMemoryEnv reads only GENIFFY_* from .env, existing env wins, never logs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-env-'));
  const savedKey = process.env.GENIFFY_API_KEY;
  const savedBase = process.env.GENIFFY_API_BASE;
  try {
    writeFileSync(join(dir, '.env'), `# comment\nGENIFFY_API_KEY="gnf_live_FROM_DOTENV"\nGENIFFY_API_BASE=https://example.test/v1\nOTHER_SECRET=should_not_load\n`);
    delete process.env.GENIFFY_API_KEY;
    delete process.env.GENIFFY_API_BASE;
    delete process.env.OTHER_SECRET;
    loadMemoryEnv(dir);
    assert.equal(process.env.GENIFFY_API_KEY, 'gnf_live_FROM_DOTENV');
    assert.equal(process.env.GENIFFY_API_BASE, 'https://example.test/v1');
    assert.equal(process.env.OTHER_SECRET, undefined, 'non-GENIFFY keys not loaded');
    process.env.GENIFFY_API_KEY = 'gnf_live_EXISTING';
    loadMemoryEnv(dir);
    assert.equal(process.env.GENIFFY_API_KEY, 'gnf_live_EXISTING', 'existing env wins');
  } finally {
    if (savedKey === undefined) delete process.env.GENIFFY_API_KEY; else process.env.GENIFFY_API_KEY = savedKey;
    if (savedBase === undefined) delete process.env.GENIFFY_API_BASE; else process.env.GENIFFY_API_BASE = savedBase;
    rmSync(dir, { recursive: true, force: true });
  }
});