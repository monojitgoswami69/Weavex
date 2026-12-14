// Regression tests for ST-08 (corrupt-store signal/recovery + handle leak),
// ST-10 (pragma ordering), ST-11 (structural-over-complete TOCTOU), and the
// store-side retention primitive for ST-09.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { initStore, openStore, recoverStore, createSchema, databasePath } from '../src/store.mjs';

const tempProject = () => mkdtempSync(join(tmpdir(), 'weavex-store-resilience-'));
const baseGraph = (phase, key) => ({
  nodes: [{ id: 'file:a.js', type: 'file', name: 'a.js' }],
  edges: [], files: { 'a.js': 'h' }, phase, worktreeKey: key,
});

test('ST-10: busy_timeout is installed first and isolated from journal_mode failures', () => {
  const calls = [];
  const stubDb = {
    exec(sql) {
      calls.push(sql.trim().split('\n')[0]);
      if (/journal_mode/i.test(sql)) throw new Error('WAL rejected');
    },
  };
  createSchema(stubDb);
  assert.match(calls[0], /PRAGMA busy_timeout = 5000/i, 'busy_timeout must be the FIRST pragma');
  assert.ok(calls.some((c) => /journal_mode = WAL/i.test(c)), 'journal mode still attempted');
  assert.ok(calls.some((c) => /synchronous = NORMAL/i.test(c)), 'a WAL rejection must not skip synchronous');
  assert.ok(calls.some((c) => /CREATE TABLE IF NOT EXISTS snapshots/i.test(c)), 'schema creation must proceed');
});

test('ST-10: a non-WAL database still opens with a working busy_timeout', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  // Force a rollback-journal database, then reopen through openStore.
  const raw = new DatabaseSync(databasePath(root));
  raw.exec('PRAGMA journal_mode = DELETE;');
  raw.close();
  const store = openStore(root);
  store.save('WORKTREE', baseGraph('complete', 'k'));
  assert.equal(store.load().worktreeKey, 'k');
  store.close();
});

test('ST-08: corrupt store raises WEAVEX_STORE_CORRUPT without leaking handles', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.weavex'), { recursive: true });
  writeFileSync(databasePath(root), 'this is not a sqlite database'.repeat(40));

  const fdCount = () => (existsSync('/dev/fd') ? readdirSync('/dev/fd').length : null);
  const before = fdCount();
  let error = null;
  for (let i = 0; i < 20; i++) {
    try { openStore(root); assert.fail('openStore must reject a corrupt file'); } catch (e) { error = e; }
  }
  assert.equal(error.code, 'WEAVEX_STORE_CORRUPT');
  assert.ok(error.cause, 'original SQLite error preserved as cause');
  const after = fdCount();
  if (before !== null && after !== null) {
    assert.ok(after - before <= 2, `failed opens must not leak descriptors (before=${before}, after=${after})`);
  }
  // initStore surfaces the same signal instead of a bare SQLite error.
  assert.throws(() => initStore(root), (e) => e.code === 'WEAVEX_STORE_CORRUPT');
});

test('ST-08: recoverStore quarantines corruption, re-inits, and leaves healthy stores alone', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.weavex'), { recursive: true });
  writeFileSync(databasePath(root), 'garbage'.repeat(100));
  const result = recoverStore(root);
  assert.equal(result.recovered, true);
  assert.equal(result.reason, 'corrupt');
  assert.ok(existsSync(result.backupPath), 'corrupt file quarantined, not deleted');
  const store = openStore(root);
  assert.deepEqual(store.list(), []);
  store.save('WORKTREE', baseGraph('complete', 'rebuilt'));
  store.close();

  // Healthy store: recovery is a no-op.
  const healthy = recoverStore(root);
  assert.equal(healthy.recovered, false);
  assert.equal(healthy.reason, 'healthy');
  const store2 = openStore(root);
  assert.equal(store2.load().worktreeKey, 'rebuilt');
  store2.close();

  // Missing store: initialized.
  const root2 = tempProject();
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  const missing = recoverStore(root2);
  assert.equal(missing.reason, 'missing');
  assert.ok(existsSync(databasePath(root2)));
});

test('ST-11: structural preview cannot overwrite complete even when a racer commits mid-save', async (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  store.save('WORKTREE', baseGraph('structural', 'K-structural'));

  // A separate process holds the write lock, commits 'complete', then releases.
  const complete = baseGraph('complete', 'K-complete');
  const writerCode = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(databasePath(root))});
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE snapshots SET graph_json = ? WHERE revision = ?').run(${JSON.stringify(JSON.stringify(complete))}, 'WORKTREE');
    console.log('HOLDING');
    await new Promise((r) => setTimeout(r, 250));
    db.exec('COMMIT');
    db.close();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', writerCode], { stdio: ['ignore', 'pipe', 'inherit'] });
  let holding = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { holding += d.toString(); if (holding.includes('HOLDING')) resolve(); });
    child.on('error', reject);
    child.on('exit', (code) => { if (!holding.includes('HOLDING')) reject(new Error(`writer exited ${code}`)); });
  });
  // save() blocks on BEGIN IMMEDIATE until the child commits; the phase guard
  // must re-check INSIDE the transaction and preserve 'complete'.
  store.save('WORKTREE', baseGraph('structural', 'K-structural-2'));
  await new Promise((resolve) => child.on('exit', resolve));
  const loaded = store.load('WORKTREE');
  assert.equal(loaded.phase, 'complete');
  assert.equal(loaded.worktreeKey, 'K-complete');
});

test('ST-11: structural-over-complete remains a no-op without concurrency', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  store.save('WORKTREE', baseGraph('complete', 'K1'));
  store.save('WORKTREE', baseGraph('structural', 'K2'));
  assert.equal(store.load().worktreeKey, 'K1');
  // complete-over-complete and structural-over-structural still write.
  store.save('WORKTREE', baseGraph('complete', 'K3'));
  assert.equal(store.load().worktreeKey, 'K3');
  store.close();
});

test('ST-09: pruneSnapshots keeps newest N commits plus WORKTREE and cleans metadata', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  store.save('WORKTREE', baseGraph('complete', 'wt'));
  for (let i = 0; i < 30; i++) store.save(`rev-${String(i).padStart(2, '0')}`, baseGraph('complete', `k${i}`));
  const pruned = store.pruneSnapshots(10);
  assert.equal(pruned.length, 20);
  const list = store.list();
  assert.equal(list.length, 11);
  assert.ok(list.includes('WORKTREE'), 'WORKTREE must never be pruned');
  assert.ok(list.includes('rev-29') && list.includes('rev-20'), 'newest commits kept');
  assert.ok(!list.includes('rev-00'), 'oldest commits pruned');
  assert.equal(store.listMeta().length, 11, 'metadata rows pruned with snapshots');
  assert.equal(store.load('WORKTREE').worktreeKey, 'wt');
  // keep=0 prunes every commit snapshot but never WORKTREE.
  store.pruneSnapshots(0);
  assert.deepEqual(store.list(), ['WORKTREE']);
  store.close();
});