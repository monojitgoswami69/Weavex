// Cycle-B regression tests for H1: data-page corruption with an intact schema
// must raise the recoverable WEAVEX_STORE_CORRUPT signal on every data path and
// recoverStore must quarantine + re-initialize (not dead-end as 'healthy').
// The auditor reproduced this by zeroing a snapshots overflow DATA page (page 2)
// while page 1 (sqlite_master) stayed valid: openStore/createSchema succeeded but
// load/save threw a raw ERR_SQLITE_ERROR and recoverStore refused to quarantine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initStore, openStore, recoverStore, databasePath } from '../src/store.mjs';

// A graph large enough to spill snapshot payloads into overflow DATA pages well
// beyond page 1, so a torn write can corrupt data while the schema stays intact.
const bigGraph = (k) => ({
  nodes: Array.from({ length: 200 }, (_, i) => ({
    id: `file:f${i}.js`, type: 'file', name: `f${i}.js`, file: `f${i}.js`,
    metadata: { note: 'x'.repeat(200), idx: i },
  })),
  edges: [],
  files: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}.js`, 'h'.repeat(64)])),
  phase: 'complete',
  worktreeKey: k,
});

test('H1: data-page corruption (intact schema) raises WEAVEX_STORE_CORRUPT on load/save; recoverStore quarantines + recovers', (t) => {
  const cleanup = [];
  const newRoot = (prefix) => {
    const r = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(r);
    return r;
  };
  t.after(() => { for (const r of cleanup) rmSync(r, { recursive: true, force: true }); });

  // Build a multi-page store: WORKTREE + ~40 commit snapshots (~3MB).
  const src = newRoot('weavex-cycle-b-src-');
  initStore(src);
  const s = openStore(src);
  s.save('WORKTREE', bigGraph('wt'));
  for (let i = 0; i < 40; i++) s.save(`rev-${String(i).padStart(3, '0')}`, bigGraph(`k${i}`));
  s.close();

  const original = readFileSync(databasePath(src));
  const pageSize = original.readUInt16BE(16);
  const totalPages = Math.floor(original.length / pageSize);
  assert.ok(totalPages > 2, 'fixture must span multiple pages so a non-page-1 DATA page exists');

  // Find a non-page-1 DATA page whose zeroing keeps the schema openable but makes
  // a payload read throw WEAVEX_STORE_CORRUPT — the exact H1 dead-end. (A bare
  // count(*) can still succeed here; the payload read is what surfaces it.)
  let corruptRoot = null;
  for (let p = 1; p < Math.min(totalPages, 80) && !corruptRoot; p++) {
    const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-b-scan-'));
    mkdirSync(join(root, '.weavex'), { recursive: true });
    const buf = Buffer.from(original);
    const base = p * pageSize;
    for (let o = 0; o < 64; o++) buf[base + o] = 0; // zero the page header/leading bytes
    writeFileSync(databasePath(root), buf);
    let st = null;
    try { st = openStore(root); } catch { /* page-1/schema corrupt: not the H1 case */ }
    let loadErr = null;
    if (st) {
      try { st.load('WORKTREE'); } catch (e) { loadErr = e; }
      st.close();
    }
    if (st && loadErr && loadErr.code === 'WEAVEX_STORE_CORRUPT') {
      corruptRoot = root;
      cleanup.push(root);
    } else {
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.ok(corruptRoot, 'fixture must yield a data-page corruption that opens but fails a data read with WEAVEX_STORE_CORRUPT');

  // Schema still opens cleanly (page 1 intact)...
  const store = openStore(corruptRoot);
  // ...but every data read/write now raises the recoverable corruption signal,
  // not a raw ERR_SQLITE_ERROR dead-end.
  assert.throws(() => store.load('WORKTREE'), (e) => e.code === 'WEAVEX_STORE_CORRUPT', 'load must signal WEAVEX_STORE_CORRUPT');
  assert.throws(() => store.save('WORKTREE', bigGraph('new')), (e) => e.code === 'WEAVEX_STORE_CORRUPT', 'save must signal WEAVEX_STORE_CORRUPT');
  store.close();

  // recoverStore must quarantine (not report 'healthy') and re-initialize.
  const result = recoverStore(corruptRoot);
  assert.equal(result.recovered, true, 'data-page corruption must be recovered, not left as a healthy dead-end');
  assert.equal(result.reason, 'corrupt');
  assert.ok(result.backupPath, 'backupPath returned');
  assert.match(result.backupPath, /\.corrupt-\d{4}-\d{2}-\d{2}T/, '.corrupt-<ts> quarantine naming preserved');
  assert.ok(existsSync(result.backupPath), 'corrupt file quarantined beside itself, not deleted');
  assert.ok(existsSync(databasePath(corruptRoot)), 'a fresh store was re-initialized');

  // Post-recovery store is usable again.
  const after = openStore(corruptRoot);
  assert.deepEqual(after.list(), [], 're-initialized store is empty');
  after.save('WORKTREE', bigGraph('rebuilt'));
  assert.equal(after.load('WORKTREE').worktreeKey, 'rebuilt');
  after.close();

  // Recovery is now a no-op on the healthy rebuilt store (contract preserved).
  const healthy = recoverStore(corruptRoot);
  assert.equal(healthy.recovered, false);
  assert.equal(healthy.reason, 'healthy');
  assert.equal(healthy.backupPath, null);
});

test('H1: recoverStore does not false-positive on a healthy multi-snapshot store', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-b-healthy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const s = openStore(root);
  s.save('WORKTREE', bigGraph('wt'));
  for (let i = 0; i < 10; i++) s.save(`rev-${i}`, bigGraph(`k${i}`));
  s.close();

  const res = recoverStore(root);
  assert.equal(res.recovered, false, 'a healthy store must not be quarantined');
  assert.equal(res.reason, 'healthy');
  assert.equal(res.backupPath, null);

  const s2 = openStore(root);
  assert.equal(s2.load('WORKTREE').worktreeKey, 'wt', 'data preserved');
  assert.equal(s2.list().length, 11);
  s2.close();
});

test('H1: corruption signal is idempotent and preserves the original SQLite cause', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cycle-b-cause-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.weavex'), { recursive: true });
  // Not a SQLite file at all: openStore/initStore must surface WEAVEX_STORE_CORRUPT.
  writeFileSync(databasePath(root), 'this is not a sqlite database'.repeat(40));
  assert.throws(() => openStore(root), (e) => e.code === 'WEAVEX_STORE_CORRUPT' && Boolean(e.cause), 'cause preserved');
  const res = recoverStore(root);
  assert.equal(res.recovered, true);
  assert.equal(res.reason, 'corrupt');
  assert.ok(existsSync(res.backupPath));
});