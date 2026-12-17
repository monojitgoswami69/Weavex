import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initStore, openStore } from '../src/store.mjs';
import { verifyChange } from '../src/verify.mjs';

function gitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'weavex-verify-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev One');
  git('config', 'commit.gpgsign', 'false');
  return { dir, git };
}

test('verifyChange passes on a clean committed worktree', async () => {
  const { dir, git } = gitRepo();
  let store;
  try {
    writeFileSync(path.join(dir, 'a.js'), 'export function fn(){ return 1; }\n');
    writeFileSync(path.join(dir, 'b.js'), 'import { fn } from "./a.js";\nexport function use(){ return fn(); }\n');
    git('add', '.'); git('commit', '-qm', 'first');
    initStore(dir); store = openStore(dir);
    const v = await verifyChange({ root: dir, store, base: 'HEAD', target: 'WORKTREE' });
    assert.equal(v.breakingCount, 0);
    assert.ok(['pass', 'warn'].includes(v.verdict));
    assert.equal(typeof v.safeToCommit, 'boolean');
    assert.ok(Array.isArray(v.recommendations));
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('verifyChange fails when a consumed export is removed in the worktree', async () => {
  const { dir, git } = gitRepo();
  let store;
  try {
    writeFileSync(path.join(dir, 'a.js'), 'export function fn(){ return 1; }\n');
    writeFileSync(path.join(dir, 'b.js'), 'import { fn } from "./a.js";\nexport function use(){ return fn(); }\n');
    git('add', '.'); git('commit', '-qm', 'first');
    // Remove the exported symbol while a surviving consumer still imports it.
    writeFileSync(path.join(dir, 'a.js'), 'export function fn2(){ return 1; }\n');
    initStore(dir); store = openStore(dir);
    const v = await verifyChange({ root: dir, store, base: 'HEAD', target: 'WORKTREE' });
    assert.equal(v.verdict, 'fail');
    assert.ok(v.breakingCount >= 1);
    assert.equal(v.safeToCommit, false);
    assert.equal(v.reviewRequired, true);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});