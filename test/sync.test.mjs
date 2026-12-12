import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { history, sync, watch } from '../src/sync.mjs';

function repository() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'devgraph-sync-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'sync@example.test');
  git('config', 'user.name', 'Sync Test');
  git('config', 'commit.gpgsign', 'false');
  const saved = new Map();
  const store = {
    save(revision, graph) { saved.set(revision, graph); },
    load(revision = 'WORKTREE') { return saved.get(revision); },
    list() { return [...saved.keys()]; },
  };
  const analyzeCalls = [];
  const analyze = (files, previous) => {
    analyzeCalls.push({ files: { ...files }, previous });
    return { nodes: Object.keys(files), edges: [], files: Object.keys(files) };
  };
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-qm', message);
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  };
  return { root, store, analyze, analyzeCalls, saved, git, commit };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('sync analyzes eligible worktree files and skips idle reanalysis', async () => {
  const repo = repository();
  try {
    writeFileSync(path.join(repo.root, 'main.ts'), 'export const value = 1;');
    mkdirSync(path.join(repo.root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(path.join(repo.root, 'node_modules', 'pkg', 'index.js'), 'ignored');
    mkdirSync(path.join(repo.root, '.weavex'), { recursive: true });
    writeFileSync(path.join(repo.root, '.weavex', 'state.ts'), 'ignored');
    mkdirSync(path.join(repo.root, 'src', 'generated'), { recursive: true });
    writeFileSync(path.join(repo.root, 'src', 'generated', 'schema.ts'), 'ignored');
    const outside = `${repo.root}-external.ts`;
    writeFileSync(outside, 'linked');
    symlinkSync(outside, path.join(repo.root, 'linked.ts'));

    const first = await sync(repo.root, repo.store, repo.analyze);
    assert.deepEqual(first.nodes, ['main.ts']);
    assert.equal(repo.analyzeCalls.length, 1);
    assert.equal(repo.store.load('WORKTREE'), first);
    assert.equal(await sync(repo.root, repo.store, repo.analyze), first);
    assert.equal(repo.analyzeCalls.length, 1);

    writeFileSync(path.join(repo.root, 'main.ts'), 'export const value = 2;');
    const second = await sync(repo.root, repo.store, repo.analyze);
    assert.notEqual(second, first);
    assert.equal(repo.analyzeCalls.length, 2);
    assert.equal(repo.analyzeCalls[1].previous, first);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(`${repo.root}-external.ts`, { force: true });
  }
});

test('sync detects HEAD changes and includes untracked source files', async () => {
  const repo = repository();
  try {
    writeFileSync(path.join(repo.root, 'one.js'), 'const one = 1;');
    const firstCommit = repo.commit('first');
    const first = await sync(repo.root, repo.store, repo.analyze);
    writeFileSync(path.join(repo.root, 'two.tsx'), 'export default 2;');
    repo.commit('second');
    const second = await sync(repo.root, repo.store, repo.analyze);
    assert.deepEqual(second.nodes, ['one.js', 'two.tsx']);
    assert.notEqual(second, first);
    assert.notEqual(firstCommit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.root, encoding: 'utf8' }).trim());
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('history saves commit snapshots in chronological analysis order', async () => {
  const repo = repository();
  try {
    writeFileSync(path.join(repo.root, 'app.jsx'), 'const version = 1;');
    const first = repo.commit('first');
    writeFileSync(path.join(repo.root, 'app.jsx'), 'const version = 2;');
    const second = repo.commit('second');
    const revisions = await history(repo.root, repo.store, repo.analyze, 2);
    assert.deepEqual(revisions, [second, first]);
    assert.ok(repo.store.load(first));
    assert.ok(repo.store.load(second));
    assert.deepEqual(repo.analyzeCalls.map((call) => call.files['app.jsx']), ['const version = 1;', 'const version = 2;']);
    assert.equal(repo.analyzeCalls[1].previous, repo.store.load(first));
    const calls = repo.analyzeCalls.length;
    assert.deepEqual(await history(repo.root, repo.store, repo.analyze, 2), [second, first]);
    assert.equal(repo.analyzeCalls.length, calls);
    assert.deepEqual(await history(repo.root, repo.store, repo.analyze, 0), []);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('watch publishes the initial graph and a later worktree update', async () => {
  const repo = repository();
  let stop;
  try {
    writeFileSync(path.join(repo.root, 'watch.ts'), 'export const count = 0;');
    const updates = [];
    stop = await watch(repo.root, repo.store, repo.analyze, (graph) => updates.push(graph));
    assert.equal(updates.length, 1);
    writeFileSync(path.join(repo.root, 'watch.ts'), 'export const count = 1;');
    const deadline = Date.now() + 7000;
    while (updates.length < 2 && Date.now() < deadline) await pause(100);
    assert.equal(updates.length, 2);
    assert.equal(repo.analyzeCalls.length, 2);
    assert.deepEqual(readFileSync(path.join(repo.root, 'watch.ts'), 'utf8'), 'export const count = 1;');
  } finally {
    stop?.();
    rmSync(repo.root, { recursive: true, force: true });
  }
});
