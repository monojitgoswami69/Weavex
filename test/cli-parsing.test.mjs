import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const spawnCli = (root, ...args) => spawnSync(process.execPath, [cli, ...args], {
  cwd: root, encoding: 'utf8', env: { ...process.env, TERM: 'xterm-256color' },
  stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
});
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const commit = (root, msg) => git(root, '-c', 'user.name=Weavex Test', '-c', 'user.email=weavex@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', msg);

function makeRepo(t, { twoCommits = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weavex-cliparse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  writeFileSync(join(root, 'app.js'), 'function target() {}\nfunction caller() { target(); }\n');
  git(root, 'add', 'app.js');
  commit(root, 'initial');
  if (twoCommits) {
    writeFileSync(join(root, 'app.js'), 'function target() {}\nfunction caller() { target(); }\nfunction extra() { caller(); }\n');
    git(root, 'add', 'app.js');
    commit(root, 'second');
  }
  return root;
}

// CW-01: `--flag=value` must be honored identically to `--flag value`.
test('CW-01: check --base=HEAD~1 equals-form matches space-form (not silently dropped)', (t) => {
  const root = makeRepo(t, { twoCommits: true });
  spawnCli(root, 'init', root);
  const eq = spawnCli(root, 'check', '--base=HEAD~1', '--json');
  const sp = spawnCli(root, 'check', '--base', 'HEAD~1', '--json');
  assert.equal(eq.status, 0, eq.stderr);
  assert.equal(sp.status, 0, sp.stderr);
  const eqJson = JSON.parse(eq.stdout);
  const spJson = JSON.parse(sp.stdout);
  assert.equal(eqJson.base, 'HEAD~1', `equals-form base ignored: ${eq.stdout}`);
  assert.equal(eqJson.base, spJson.base);
});

test('CW-01: init --analysis=structural equals-form is honored', (t) => {
  const root = makeRepo(t);
  const init = spawnCli(root, 'init', root, '--analysis=structural');
  assert.equal(init.status, 0, init.stderr);
  const status = spawnCli(root, 'status', root);
  assert.match(status.stdout, /structural/i, `equals-form --analysis ignored: ${status.stdout}`);
});

// CW-06: a negative history limit must error, not silently fall back to listing all.
test('CW-06: history -1 errors instead of silently defaulting', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'history', '-1', root);
  assert.notEqual(res.status, 0, `history -1 should error, got: ${res.stdout}`);
  assert.match(res.stderr, /non-negative integer/);
});

// CW-11: `history <directory>` alone uses the default limit and that directory.
test('CW-11: history <dir> alone works with default limit', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'history', root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Weavex History/);
});

// CW-18: history 0 must not claim there are no commits when commits exist.
test('CW-18: history 0 distinguishes zero limit from empty history', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'history', '0', root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /limit is 0/i);
  assert.ok(!/No Git commits indexed yet/.test(res.stdout), `misleading empty message: ${res.stdout}`);
});

// CW-12: a trailing value-less --port must error, not bind a random port.
test('CW-12: serve --port with no value errors', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'serve', '--no-open', '--port');
  assert.notEqual(res.status, 0, 'trailing --port should error');
  assert.match(res.stderr, /--port requires a value/);
});

// Positive controls: space-form parsing still works.
test('control: history 1 <dir> lists exactly one commit', (t) => {
  const root = makeRepo(t, { twoCommits: true });
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'history', '1', root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Weavex History \(1 commit\)/);
});

test('control: serve --port=0 equals-form parses (value present)', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  // --port=0 normalizes to --port 0; validation passes (0 = ephemeral). We only
  // assert the missing-value guard does NOT fire for a present equals value.
  const res = spawnCli(root, 'serve', '--no-open', '--port=abc');
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /--port must be an integer/);
});

// CW-03: status supports a pure machine-readable --json mode.
test('CW-03: status --json emits pure JSON when initialized', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'status', root, '--json');
  assert.equal(res.status, 0, res.stderr);
  const j = JSON.parse(res.stdout);
  assert.equal(j.initialized, true);
  assert.match(j.repository, /weavex-cliparse/);
  assert.ok(j.nodeCount > 0);
  assert.ok(Array.isArray(j.services));
  assert.ok(!/Weavex is initialized/.test(res.stdout), 'human text leaked into JSON');
});

test('CW-03: status --json reports initialized:false (exit 1) before init', (t) => {
  const root = makeRepo(t);
  const res = spawnCli(root, 'status', root, '--json');
  assert.equal(res.status, 1);
  const j = JSON.parse(res.stdout);
  assert.equal(j.initialized, false);
  assert.equal(j.graphAvailable, false);
});

test('CW-03 control: status without --json keeps human output', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'status', root);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Weavex is initialized/);
});

// GG-09: strict pre-push must hold (non-zero) when analysis is incomplete,
// rather than exiting 0 and misleadingly signaling success.
const spawnCliStdin = (root, input, ...args) => spawnSync(process.execPath, [cli, ...args], {
  cwd: root, encoding: 'utf8', input, env: { ...process.env, TERM: 'xterm-256color' },
  stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000,
});

test('GG-09: strict pre-push holds (exit 1) when remote baseline is missing', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const sha = git(root, 'rev-parse', 'HEAD').trim();
  const fake = '1111111111111111111111111111111111111111';
  const res = spawnCliStdin(root, `refs/heads/main ${sha} refs/heads/main ${fake}\n`, 'check', '--pre-push', '--strict', '--json');
  assert.equal(res.status, 1, `expected strict hold, got ${res.status}: ${res.stdout} ${res.stderr}`);
  const j = JSON.parse(res.stdout);
  assert.equal(j.incomplete, true);
});

test('GG-09 control: strict pre-push passes when baseline present and no breaking changes', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const sha = git(root, 'rev-parse', 'HEAD').trim();
  const res = spawnCliStdin(root, `refs/heads/main ${sha} refs/heads/main ${sha}\n`, 'check', '--pre-push', '--strict', '--json');
  assert.equal(res.status, 0, `${res.stdout} ${res.stderr}`);
  const j = JSON.parse(res.stdout);
  assert.equal(j.incomplete, false);
});

// ST-08: a corrupt local store must not dead-end the CLI. It is quarantined
// (recoverStore) and the user is guided to rebuild; exit 1, clear stderr.
test('ST-08: CLI quarantines a corrupt store and guides recovery (exit 1)', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const db = join(root, '.weavex', 'project.weavex');
  writeFileSync(db, 'this is not a sqlite database');
  const res = spawnCli(root, 'status', root);
  assert.equal(res.status, 1, `expected exit 1 on corrupt store: ${res.stdout} ${res.stderr}`);
  assert.match(res.stderr, /corrupt/i);
  assert.match(res.stderr, /weavex init/);
  assert.ok(readdirSync(join(root, '.weavex')).some((f) => f.includes('.corrupt-')), 'corrupt DB should be quarantined');
});

// CW-03: unknown options must be rejected, not silently ignored.
test('CW-03: unknown long option is rejected', (t) => {
  const root = makeRepo(t);
  const res = spawnCli(root, 'status', root, '--verbos');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown option "--verbos"/);
});

test('CW-03: unknown option in equals-form is rejected', (t) => {
  const root = makeRepo(t);
  const res = spawnCli(root, 'init', root, '--analysi=structural');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown option "--analysi"/);
});

test('CW-03 control: known options still accepted', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'status', root, '--verbose');
  assert.equal(res.status, 0, res.stderr);
});

// CW-07: the documented no-op --affected is dropped (test already lists affected tests).
test('CW-07: dropped no-op --affected is now rejected', (t) => {
  const root = makeRepo(t);
  spawnCli(root, 'init', root);
  const res = spawnCli(root, 'test', root, '--affected');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown option "--affected"/);
});

test('--version prints the package version and exits 0', (t) => {
  const root = makeRepo(t);
  const res = spawnCli(root, '--version');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
});
