import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileChurn, symbolOwnership } from '../src/ownership.mjs';

function gitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'weavex-own-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev One');
  git('config', 'commit.gpgsign', 'false');
  return { dir, git };
}

test('fileChurn reports commits, owners, and churn level', () => {
  const { dir, git } = gitRepo();
  try {
    writeFileSync(path.join(dir, 'a.js'), 'export const x = 1;\n');
    git('add', '.'); git('commit', '-qm', 'first');
    writeFileSync(path.join(dir, 'a.js'), 'export const x = 2;\n');
    git('add', '.'); git('commit', '-qm', 'second');
    const c = fileChurn(dir, 'a.js');
    assert.equal(c.commits, 2);
    assert.equal(c.authors, 1);
    assert.equal(c.owners[0].name, 'Dev One');
    assert.equal(c.churn, 'low');
    assert.ok(c.lastModified);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('symbolOwnership resolves a symbol to its file churn', () => {
  const { dir, git } = gitRepo();
  try {
    writeFileSync(path.join(dir, 'a.js'), 'export function fn(){return 1;}\n');
    git('add', '.'); git('commit', '-qm', 'first');
    const graph = { nodes: [{ id: 'function:a.js:fn', name: 'fn', type: 'function', file: 'a.js', line: 1 }] };
    const o = symbolOwnership(graph, dir, 'fn');
    assert.equal(o.symbol, 'function:a.js:fn');
    assert.equal(o.file, 'a.js');
    assert.equal(o.commits, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fileChurn handles a missing file gracefully', () => {
  const { dir, git } = gitRepo();
  try {
    writeFileSync(path.join(dir, 'real.js'), 'export const y = 1;\n');
    git('add', '.'); git('commit', '-qm', 'first');
    const c = fileChurn(dir, 'nope.js');
    assert.equal(c.commits, 0);
    assert.equal(c.churn, 'none');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});