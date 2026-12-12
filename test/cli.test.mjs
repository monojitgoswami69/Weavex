import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const run = (root, ...args) => execFileSync(process.execPath, [cli, ...args], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});

test('CLI initializes, reports status, syncs, queries impact and saves history', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'app.js'), 'function target() {}\nfunction caller() { target(); }\n');

  assert.match(run(root, 'init', root), /Initialized Weavex/);
  assert.match(run(root, 'status', root), /3 nodes, 3 edges in WORKTREE/);
  assert.match(run(root, 'sync', root), /Indexed 3 nodes and 3 edges/);
  assert.match(run(root, 'impact', 'target'), /caller \(app\.js:2\)/);

  execFileSync('git', ['add', 'app.js'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Weavex Test', '-c', 'user.email=weavex@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial'], { cwd: root });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(run(root, 'history', '1', root).trim(), revision);
  assert.match(run(root, 'impact', 'target', '--revision', revision), /caller \(app\.js:2\)/);
});

test('watch stays active and closes cleanly on Ctrl-C', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'app.js'), 'const ready = true;\n');
  run(root, 'init', root);

  const child = spawn(process.execPath, [cli, 'watch', root], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await Promise.race([
    new Promise((resolve) => child.stdout.once('data', resolve)),
    delay(3000).then(() => { throw new Error('watch did not report its initial snapshot'); }),
  ]);
  child.kill('SIGINT');
  const result = await Promise.race([exited, delay(3000).then(() => null)]);
  if (!result) child.kill('SIGKILL');
  assert.deepEqual(result, { code: 0, signal: null });
});
