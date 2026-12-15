import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGeniffyClient } from '../src/geniffy.mjs';

// Live Geniffy smoke. SKIPPED unless GENIFFY_API_KEY is set (CI runs offline/mocked).
// Uses a unique throwaway space + synthetic data only, and erases the space afterwards.
// Never prints the key. Run: GENIFFY_API_KEY=gnf_live_… node --test test/memory-live.test.mjs
const KEY = process.env.GENIFFY_API_KEY;
const skip = !KEY;

test('live: add → wait(learn) → search/briefing recall → forget space', { skip, timeout: 120000 }, async () => {
  const space = `weavex_smoke_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const c = createGeniffyClient({ apiKey: KEY, space, timeoutMs: 60000, maxRetries: 2 });
  try {
    const added = await c.addMemory({
      text: 'Weavex live smoke: the listUsers function reads from the users table via query().',
      title: 'weavex-live-smoke',
      external_id: `weavex:smoke:${space}:note`,
      labels: { project: 'weavex-smoke', category: 'symbol', entity: 'function:api.mjs:listUsers' },
    });
    assert.ok(added?.source?.id, 'add returns a source id');
    assert.ok(!JSON.stringify(added).includes(KEY), 'no key in add response');

    const waited = await c.waitSource(added.source.id, 60);
    const status = waited?.source?.status ?? waited?.status;
    assert.ok(status === 'learned' || status === 'reading', `source learning status: ${status}`);

    const search = await c.search({ q: 'how does the user listing read the database?', limit: 5 });
    assert.ok(Array.isArray(search?.memories), 'search returns memories array');
    const found = (search.memories ?? []).some((m) => /listUsers|users table|query/i.test(m.text ?? ''))
      || (search.saved ?? []).some((m) => /listUsers/i.test(m.text ?? ''));
    assert.ok(found, 'recall finds the saved note (learned or saved)');

    const brief = await c.briefing({ project: 'weavex-smoke', cue: 'listUsers work', budget_chars: 2000, tool: 'weavex' });
    assert.ok(brief && typeof brief === 'object', 'briefing returns an object');
    assert.ok(!JSON.stringify(brief).includes(KEY), 'no key in briefing');
  } finally {
    await c.forgetSpace().catch(() => {});
  }
});

test('live: invalid key is rejected without leaking the real key', { skip, timeout: 60000 }, async () => {
  const bad = createGeniffyClient({ apiKey: 'gnf_live_INVALID_NOT_REAL', space: `weavex_smoke_bad_${Date.now().toString(36)}`, timeoutMs: 20000, maxRetries: 0 });
  let code = null; let leaked = false;
  try { await bad.usage(); } catch (e) { code = e.code ?? e.status; leaked = String(e.message ?? '').includes(KEY); }
  assert.ok(code === 'bad_key' || code === 401, `invalid key rejected (code=${code})`);
  assert.equal(leaked, false, 'error must not contain the real key');
});