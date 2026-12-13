import test from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import {
  guardStatus,
  installGuard,
  readStagedFiles,
  uninstallGuard,
} from '../src/git-guard.mjs';
import { analyzeChangeReport } from '../src/change-intelligence.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';

const CLI_PATH = resolve('src/cli.mjs');

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'weavex-guard-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, data, mode) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, data);
    if (mode !== undefined) chmodSync(abs, mode);
  };
  const commit = (msg) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeSampleFullstack(repo, field = 'username') {
  repo.write('package.json', JSON.stringify({ name: 'g-app', private: true, workspaces: ['apps/*'] }));
  repo.write('apps/api/package.json', JSON.stringify({ name: 'api', type: 'module', dependencies: { express: '4.19.0' } }));
  repo.write('apps/web/package.json', JSON.stringify({ name: 'web', type: 'module', dependencies: { react: '19.0.0' } }));
  repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users', (req, res) => res.json({ id: 1, ${field}: 'ada' }));
app.listen(3031);
`);
  repo.write('apps/web/src/Page.tsx', `import React from 'react';
export async function Page() {
  const res = await fetch('http://localhost:3031/api/users');
  const d = await res.json();
  return <span>{d.username}</span>;
}
`);
}

function makeFakeWeavexBinDir(cliAbsPath, includeWeavex = true) {
  const binDir = mkdtempSync(join(tmpdir(), 'weavex-hook-bin-'));
  if (includeWeavex) {
    const scriptPath = join(binDir, 'weavex');
    writeFileSync(scriptPath, `#!/bin/sh\nexec "${process.execPath}" "${cliAbsPath}" "$@"\n`, { mode: 0o755 });
  }
  return {
    binDir,
    env: {
      ...process.env,
      PATH: includeWeavex ? `${binDir}:${process.env.PATH}` : '/usr/bin:/bin',
      WEAVEX_AI_URL: '',
      WEAVEX_AI_KEY: '',
      WEAVEX_AI_MODEL: '',
    },
    cleanup: () => rmSync(binDir, { recursive: true, force: true }),
  };
}

test('staged analysis isolates INDEX blobs from unstaged working tree edits and leaves SQLite WORKTREE untouched', async () => {
  const repo = makeRepo();
  let store;
  try {
    writeSampleFullstack(repo, 'username');
    repo.commit('initial');

    initStore(repo.dir);
    store = openStore(repo.dir);
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    const initialWorktreeKey = store.load('WORKTREE').worktreeKey;

    // Stage BREAKING API removal (`username` -> `name`), THEN overwrite working tree with RESTORED `username` + untracked file!
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users', (req, res) => res.json({ id: 1, name: 'ada' }));
app.listen(3031);
`);
    repo.git('add', 'apps/api/src/server.ts');

    // Unstaged repair in working tree + untracked file with spaces & Unicode
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users', (req, res) => res.json({ id: 1, username: 'ada' }));
app.listen(3031);
`);
    repo.write('apps/web/src/with space naïve.ts', 'export const extra = 1;\n');

    const staged = readStagedFiles(repo.dir);
    assert.ok(staged.files['apps/api/src/server.ts'].includes("name: 'ada'"));
    assert.equal(staged.files['apps/web/src/with space naïve.ts'], undefined, 'untracked file must not leak into staged analysis');

    const stagedReport = await analyzeChangeReport({ root: repo.dir, store, base: 'HEAD', target: 'INDEX' });
    assert.equal(stagedReport.target, 'INDEX');
    assert.equal(stagedReport.summary.breakingChanges, 1);
    assert.equal(store.load('WORKTREE').worktreeKey, initialWorktreeKey);
  } finally {
    store?.close();
    repo.cleanup();
  }
});

test('handles unborn HEAD and staged deletions/renames/spaces/Unicode cleanly', async () => {
  const repo = makeRepo();
  try {
    repo.write('dir with spaces/hello café.js', 'export function helloWorld() { return 1; }\n');
    repo.write('dir with spaces/drop me.js', 'export const gone = 1;\n');
    repo.git('add', 'dir with spaces/hello café.js', 'dir with spaces/drop me.js');
    const reportUnborn = await analyzeChangeReport({ root: repo.dir, base: 'HEAD', target: 'INDEX' });
    assert.equal(reportUnborn.summary.filesAdded, 2);
    assert.equal(reportUnborn.summary.breakingChanges, 0);

    repo.commit('first');
    repo.git('mv', 'dir with spaces/hello café.js', 'dir with spaces/renamed café.js');
    repo.git('rm', '-q', 'dir with spaces/drop me.js');
    const renameReport = await analyzeChangeReport({ root: repo.dir, base: 'HEAD', target: 'INDEX' });
    assert.ok(renameReport.fileChanges.some((c) => c.status === 'renamed'));
    assert.ok(renameReport.fileChanges.some((c) => c.status === 'removed'));
  } finally {
    repo.cleanup();
  }
});

test('Issue 3 real Git hook matrix: exit 0/1 bypass prevention, exec composition, non-shell refusal, missing binary, permissions restore', () => {
  const repo = makeRepo();
  const withBin = makeFakeWeavexBinDir(CLI_PATH, true);
  const noBin = makeFakeWeavexBinDir(CLI_PATH, false);
  const runCommit = (msg, env) => execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', msg],
    { cwd: repo.dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

  try {
    writeSampleFullstack(repo, 'username');
    repo.commit('init');
    initStore(repo.dir);

    const hooksDir = join(repo.dir, '.git/hooks');
    const preCommit = join(hooksDir, 'pre-commit');
    const markerFile = join(repo.dir, '.hook-ran');

    // Stage a BREAKING change
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users', (req, res) => res.json({ id: 1, name: 'ada' }));
app.listen(3031);
`);
    repo.git('add', 'apps/api/src/server.ts');

    // 1. Existing hook with `exit 0` + strict guard -> MUST block breaking commit AND still execute original hook!
    const exit0Script = `#!/bin/sh\necho "ran-exit0" >> "${markerFile}"\nexit 0\n`;
    writeFileSync(preCommit, exit0Script, { mode: 0o755 });
    installGuard(repo.dir, { strict: true });
    assert.throws(() => runCommit('blocked-after-exit0', withBin.env), /CRITICAL RISK|non-zero|exit/i);
    assert.match(readFileSync(markerFile, 'utf8'), /ran-exit0/);

    // 2. Existing hook with `exec` + strict guard -> composition runs BOTH and blocks breaking commit!
    uninstallGuard(repo.dir);
    assert.equal(readFileSync(preCommit, 'utf8'), exit0Script, 'uninstall must restore original hook byte-for-byte');
    const execScript = `#!/bin/sh\nexec sh -c 'echo ran-exec >> "${markerFile}"'\n`;
    writeFileSync(preCommit, execScript, { mode: 0o755 });
    installGuard(repo.dir, { strict: true });
    assert.throws(() => runCommit('blocked-after-exec', withBin.env));
    assert.match(readFileSync(markerFile, 'utf8'), /ran-exec/);

    // 3. Switch strict -> advisory -> missing binary warns & allows commit; existing `exit 1` STILL blocks!
    installGuard(repo.dir, { strict: false });
    uninstallGuard(repo.dir);
    const exit1Script = '#!/bin/sh\necho "user-hook-failed" >&2\nexit 1\n';
    writeFileSync(preCommit, exit1Script, { mode: 0o751 });
    installGuard(repo.dir, { strict: false });
    assert.throws(() => runCommit('blocked-by-user-exit1', withBin.env), /user-hook-failed/);

    // Missing binary policy: restore `exit 0` user hook -> advisory allows commit with missing binary; strict blocks (exit 2)
    uninstallGuard(repo.dir);
    writeFileSync(preCommit, exit0Script, { mode: 0o751 });
    installGuard(repo.dir, { strict: false });
    // Install twice & verify idempotency
    installGuard(repo.dir, { strict: false });
    assert.equal(guardStatus(repo.dir).hooks.find((h) => h.hook === 'pre-commit').strict, false);
    installGuard(repo.dir, { strict: true });
    assert.throws(() => runCommit('strict-missing-weavex', noBin.env), /weavex.*not found/i);

    installGuard(repo.dir, { strict: false });
    // Commit succeeds under advisory missing binary -> reset HEAD back so repo stays ready
    runCommit('advisory-missing-weavex', noBin.env);
    repo.git('reset', '--soft', 'HEAD~1');

    uninstallGuard(repo.dir);
    assert.equal(readFileSync(preCommit, 'utf8'), exit0Script);

    // 4. Non-shell hook (`#!/usr/bin/env python3`) preserved untouched and install explicitly refuses
    const pyHook = '#!/usr/bin/env python3\nimport sys\nsys.exit(0)\n';
    writeFileSync(preCommit, pyHook, { mode: 0o755 });
    assert.throws(() => installGuard(repo.dir, { strict: true }), /non-shell runtime/i);
    assert.equal(readFileSync(preCommit, 'utf8'), pyHook, 'non-shell hook must remain byte-for-byte untouched');
  } finally {
    withBin.cleanup();
    noBin.cleanup();
    repo.cleanup();
  }
});

test('guard respects local core.hooksPath and real pre-push blocks breaking pushes against bare remote', () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'weavex-bare-push-'));
  const repo = makeRepo('weavex-push-');
  const withBin = makeFakeWeavexBinDir(CLI_PATH, true);
  try {
    execFileSync('git', ['init', '--bare', '-q'], { cwd: bareDir });
    writeSampleFullstack(repo, 'username');
    repo.commit('initial');
    repo.git('remote', 'add', 'origin', bareDir);
    repo.git('push', '-q', '-u', 'origin', 'HEAD');
    initStore(repo.dir);

    const customHooks = join(repo.dir, '.githooks');
    mkdirSync(customHooks, { recursive: true });
    writeFileSync(join(customHooks, 'pre-push'), '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    repo.git('config', '--local', 'core.hooksPath', '.githooks');

    installGuard(repo.dir, { strict: true, prePush: true });
    const status = guardStatus(repo.dir);
    assert.equal(status.source, 'local');
    assert.equal(status.hooks.find((h) => h.hook === 'pre-push')?.preservedOriginal, true);

    // Commit breaking API change on local branch (temporarily bypassing pre-commit to simulate pre-push catching committed break!)
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users', (req, res) => res.json({ id: 1, name: 'ada' }));
app.listen(3031);
`);
    repo.git('add', 'apps/api/src/server.ts');
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '-qm', 'breaking commit'],
      { cwd: repo.dir },
    );

    const pushRes = spawnSync('git', ['push', 'origin', 'HEAD'], {
      cwd: repo.dir,
      env: withBin.env,
      encoding: 'utf8',
    });
    assert.notEqual(pushRes.status, 0, 'strict pre-push guard must block push of breaking commit');
    assert.match(`${pushRes.stdout}\n${pushRes.stderr}`, /CRITICAL RISK|breaking/i);

    uninstallGuard(repo.dir);
    assert.equal(readFileSync(join(customHooks, 'pre-push'), 'utf8'), '#!/bin/sh\ncat > /dev/null\n');
  } finally {
    withBin.cleanup();
    rmSync(bareDir, { recursive: true, force: true });
    repo.cleanup();
  }
});
