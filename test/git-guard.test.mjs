import test from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import {
  guardStatus,
  installGuard,
  parsePrePushRefs,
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
  // Explicit branch so fixtures are deterministic across environments (CI git defaults to
  // 'master'; GG-09 checks out origin/main). Matches the local default and avoids relying on
  // the runner's init.defaultBranch.
  git('init', '-q', '-b', 'main');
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

const ZERO_OID = '0000000000000000000000000000000000000000';

test('GG-03: new remote branch with >=2 commits baselines at the remote fork point and strict pre-push blocks the break', async () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'weavex-gg03-bare-'));
  const repo = makeRepo();
  const withBin = makeFakeWeavexBinDir(CLI_PATH, true);
  try {
    execFileSync('git', ['init', '--bare', '-q'], { cwd: bareDir });
    writeSampleFullstack(repo, 'username');
    const initialSha = repo.commit('initial');
    repo.git('remote', 'add', 'origin', bareDir);
    repo.git('push', '-q', '-u', 'origin', 'HEAD');

    // New branch with TWO commits; HEAD is the branch tip (the audited failure shape).
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('notes.txt', 'harmless first commit\n');
    repo.commit('feature commit 1');
    repo.write('apps/api/src/server.ts', `import express from 'express';
const app = express();
app.get('/api/users', (req, res) => res.json({ id: 1, name: 'ada' }));
app.listen(3031);
`);
    const breakingTip = repo.commit('feature commit 2 BREAKING');

    const stdin = `refs/heads/feature ${breakingTip} refs/heads/feature ${ZERO_OID}\n`;
    const parsed = parsePrePushRefs(repo.dir, stdin);
    assert.equal(parsed.refs.length, 1);
    assert.equal(parsed.refs[0].status, 'new-branch');
    assert.equal(parsed.refs[0].base, initialSha, 'baseline must be the remote-known fork point, not empty');
    assert.equal(parsed.refs[0].target, breakingTip);
    assert.equal(parsed.incomplete, false);

    // All outgoing commits are analyzed: the breaking second commit is caught.
    const report = await analyzeChangeReport({ root: repo.dir, base: parsed.refs[0].base, target: breakingTip });
    assert.ok(report.summary.breakingChanges >= 1, 'breaking change in the second outgoing commit must be detected');

    // End-to-end: installed strict pre-push hook blocks the real new-branch push.
    initStore(repo.dir);
    installGuard(repo.dir, { strict: true, prePush: true });
    const pushRes = spawnSync('git', ['push', 'origin', 'feature'], {
      cwd: repo.dir, env: withBin.env, encoding: 'utf8',
    });
    assert.notEqual(pushRes.status, 0, 'strict pre-push must block a breaking NEW branch push');
    assert.match(`${pushRes.stdout}\n${pushRes.stderr}`, /CRITICAL RISK|breaking/i);

    uninstallGuard(repo.dir);

    // Positive control: a single-commit new branch also baselines at the fork point.
    repo.git('checkout', '-q', '-b', 'feature-one', initialSha);
    repo.write('notes.txt', 'single commit branch\n');
    const oneTip = repo.commit('single outgoing commit');
    const parsedOne = parsePrePushRefs(repo.dir, `refs/heads/feature-one ${oneTip} refs/heads/feature-one ${ZERO_OID}\n`);
    assert.equal(parsedOne.refs[0].status, 'new-branch');
    assert.equal(parsedOne.refs[0].base, initialSha);
  } finally {
    withBin.cleanup();
    rmSync(bareDir, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('GG-03: root history without any remote baseline stays explicitly unbaselined (empty baseline is legitimate)', () => {
  const repo = makeRepo();
  try {
    repo.write('a.js', 'export const a = 1;\n');
    repo.commit('root commit');
    repo.git('checkout', '-q', '-b', 'orphan');
    repo.write('b.js', 'export const b = 2;\n');
    const tip = repo.commit('second commit');
    // No remotes at all and HEAD is the tip: nothing remote-known to baseline against.
    const parsed = parsePrePushRefs(repo.dir, `refs/heads/orphan ${tip} refs/heads/orphan ${ZERO_OID}\n`);
    assert.equal(parsed.refs[0].status, 'new-branch-unbaselined');
    assert.equal(parsed.refs[0].base, null);
    assert.ok(parsed.diagnostics.some((d) => d.kind === 'new-branch-baseline'));
    assert.equal(parsed.incomplete, false, 'a genuinely rootless new history is fully analyzed against empty, not incomplete');
  } finally {
    repo.cleanup();
  }
});

test('GG-09: parsePrePushRefs exposes an incomplete-analysis signal for missing local/remote objects', () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'weavex-gg09-bare-'));
  const repoA = makeRepo();
  const repoB = makeRepo();
  try {
    execFileSync('git', ['init', '--bare', '-q'], { cwd: bareDir });
    writeSampleFullstack(repoA, 'username');
    repoA.commit('initial');
    repoA.git('remote', 'add', 'origin', bareDir);
    repoA.git('push', '-q', '-u', 'origin', 'HEAD');
    const oldRemoteSha = repoA.git('rev-parse', 'HEAD').trim();

    // B clones the OLD remote state.
    repoB.git('remote', 'add', 'origin', bareDir);
    repoB.git('fetch', '-q', 'origin');
    repoB.git('checkout', '-q', '-B', 'main', 'origin/main');

    // A pushes a new commit X that B never fetches.
    repoA.write('a.txt', 'A was here\n');
    const newRemoteSha = repoA.commit('A new commit');
    repoA.git('push', '-q', 'origin', 'HEAD');

    // B commits Y on the old base; its pre-push stdin names remote baseline X, missing locally.
    repoB.write('b.txt', 'B was here\n');
    const localSha = repoB.commit('B new commit');
    const stdin = `refs/heads/main ${localSha} refs/heads/main ${newRemoteSha}\n`;
    const parsed = parsePrePushRefs(repoB.dir, stdin);
    assert.equal(parsed.refs.length, 0, 'unanalyzable ref must not be silently analyzed against empty');
    assert.ok(parsed.diagnostics.some((d) => d.kind === 'missing-remote-baseline'));
    assert.equal(parsed.incomplete, true, 'strict callers must be able to block/hold on incomplete analysis');

    // Missing LOCAL commit object also signals incomplete.
    const fakeLocal = '1234567890abcdef1234567890abcdef12345678';
    const parsedMissingLocal = parsePrePushRefs(repoB.dir, `refs/heads/main ${fakeLocal} refs/heads/main ${oldRemoteSha}\n`);
    assert.ok(parsedMissingLocal.diagnostics.some((d) => d.kind === 'missing-local-commit'));
    assert.equal(parsedMissingLocal.incomplete, true);

    // Positive control: a clean, fully-analyzable update reports incomplete=false.
    const parsedClean = parsePrePushRefs(repoA.dir, `refs/heads/main ${newRemoteSha} refs/heads/main ${oldRemoteSha}\n`);
    assert.equal(parsedClean.refs[0].status, 'update');
    assert.equal(parsedClean.refs[0].base, oldRemoteSha);
    assert.equal(parsedClean.incomplete, false);

    // Deleted refs never analyze and are not incomplete.
    const parsedDelete = parsePrePushRefs(repoA.dir, `refs/heads/gone ${ZERO_OID} refs/heads/gone ${oldRemoteSha}\n`);
    assert.equal(parsedDelete.refs[0].status, 'deleted-ref');
    assert.equal(parsedDelete.incomplete, false);
  } finally {
    repoA.cleanup();
    repoB.cleanup();
    rmSync(bareDir, { recursive: true, force: true });
  }
});

test('RELIO coexistence: guard status reports legacy relio markers report-only, never rewriting hooks', () => {
  const repo = makeRepo();
  try {
    repo.write('x.txt', 'x\n');
    repo.commit('init');
    const hooksDir = join(repo.dir, '.git/hooks');
    const preCommit = join(hooksDir, 'pre-commit');
    const legacy = '#!/bin/sh\n# >>> relio-guard >>>\n# RELIO-GUARD-WRAPPER v1\nrelio check --staged --strict\n# <<< relio-guard <<<\n';
    writeFileSync(preCommit, legacy, { mode: 0o755 });

    const status = guardStatus(repo.dir);
    const pc = status.hooks.find((h) => h.hook === 'pre-commit');
    assert.equal(pc.legacyRelio, true);
    assert.ok(pc.legacyRelioMarkers.some((m) => m.includes('relio-guard')));
    assert.equal(status.legacyRelio, true);
    assert.equal(readFileSync(preCommit, 'utf8'), legacy, 'status must be report-only');

    // Clean Weavex-only installation reports no legacy markers.
    installGuard(repo.dir, { strict: false });
    const composed = guardStatus(repo.dir);
    const pcComposed = composed.hooks.find((h) => h.hook === 'pre-commit');
    assert.equal(pcComposed.installed, true);
    assert.equal(pcComposed.legacyRelio, true, 'legacy markers preserved inside .weavex-orig are still reported');
    assert.equal(composed.hooks.find((h) => h.hook === 'pre-push').legacyRelio, false);

    // Uninstall restores the legacy hook byte-for-byte; markers remain detected, nothing rewritten.
    uninstallGuard(repo.dir);
    assert.equal(readFileSync(preCommit, 'utf8'), legacy);
    assert.equal(guardStatus(repo.dir).legacyRelio, true);

    // Leftover .relio-orig residue is detected even without a hook file.
    rmSync(preCommit, { force: true });
    writeFileSync(`${preCommit}.relio-orig`, legacy, { mode: 0o755 });
    const residue = guardStatus(repo.dir);
    assert.equal(residue.hooks.find((h) => h.hook === 'pre-commit').legacyRelio, true);
    assert.equal(residue.legacyRelio, true);
  } finally {
    repo.cleanup();
  }
});
