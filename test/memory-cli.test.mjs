import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

const ROOT = '/Users/monojitgoswami/projects/Weavex';
const BIN = join(ROOT, 'bin/weavex.js');

function baseEnv(extra = {}) {
  const env = { ...process.env, TERM: 'xterm-256color', ...extra };
  delete env.NO_COLOR;
  return env;
}
function run(args, env) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, env: env || baseEnv(), encoding: 'utf8', timeout: 60000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
// Async spawn keeps the parent event loop free so the in-process mock Geniffy server can
// respond while the child CLI runs (spawnSync would block the loop and starve the server).
function runAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT, env: env || baseEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('exit', (code) => { clearTimeout(t); resolve({ status: code, stdout, stderr }); });
  });
}
function makeRepo() {
  const D = mkdtempSync(join(tmpdir(), 'weavex-cli-mem-'));
  spawnSync('git', ['-C', D, 'init', '-q', '-b', 'main']);
  spawnSync('git', ['-C', D, 'config', 'commit.gpgSign', 'false']);
  writeFileSync(join(D, 'api.mjs'), 'export async function listUsers(req) {\n  return query("SELECT * FROM users");\n}\n');
  writeFileSync(join(D, 'db.mjs'), 'export function query(sql) { return []; }\n');
  spawnSync('git', ['-C', D, 'add', '-A']);
  spawnSync('git', ['-C', D, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  run(['init', D]);
  run(['sync', D]);
  return D;
}
const offlineEnv = () => { const e = baseEnv(); delete e.GENIFFY_API_KEY; delete e.GENIFFY_API_BASE; return e; };

test('memory help lists subcommands', () => {
  const r = run(['memory', 'help'], offlineEnv());
  assert.equal(r.status, 0);
  for (const s of ['setup', 'status', 'sync', 'search', 'record', 'handover', 'forget']) assert.ok(r.stdout.includes(s));
});

test('memory status offline reports unconfigured without a key', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'status', '--dir', D, '--json'], offlineEnv());
    const j = JSON.parse(r.stdout);
    assert.equal(j.enabled, false);
    assert.equal(j.keyPresent, false);
    assert.equal(j.configured, false);
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('memory setup dry-run previews egress without enabling', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'setup', '--dir', D, '--dry-run', '--space', 'weavex_demo', '--json'], offlineEnv());
    const j = JSON.parse(r.stdout);
    assert.equal(j.dryRun, true);
    assert.ok(j.egress.includes('NOT sent'));
    const st = JSON.parse(run(['memory', 'status', '--dir', D, '--json'], offlineEnv()).stdout);
    assert.equal(st.enabled, false);
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('memory setup without --yes refuses (opt-in) and exits non-zero', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'setup', '--dir', D, '--space', 'weavex_demo', '--json'], offlineEnv());
    assert.notEqual(r.status, 0);
    assert.ok((r.stdout + r.stderr).includes('opt-in'));
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('memory sync dry-run lists evidence-based records', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'sync', '--dir', D, '--dry-run', '--json'], offlineEnv());
    const j = JSON.parse(r.stdout);
    assert.equal(j.dryRun, true);
    assert.ok(j.total >= 2);
    assert.ok(j.preview.some((p) => p.labels.category === 'symbol'));
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('memory search offline falls back to local graph evidence', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'search', 'listUsers', '--dir', D, '--json'], offlineEnv());
    const j = JSON.parse(r.stdout);
    assert.equal(j.semantic.available, false);
    assert.ok(j.memories.some((m) => m.name === 'listUsers'));
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('memory record without a key returns ok:false and exits non-zero', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'record', '--kind', 'decision', '--text', 'Use WAL', '--dir', D, '--json'], offlineEnv());
    assert.notEqual(r.status, 0);
    assert.ok((r.stdout + r.stderr).includes('GENIFFY_API_KEY') || JSON.parse(r.stdout).ok === false);
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('unknown option is rejected (CW-03 allowlist)', () => {
  const D = makeRepo();
  try {
    const r = run(['memory', 'status', '--dir', D, '--bogus'], offlineEnv());
    assert.notEqual(r.status, 0);
    assert.ok((r.stdout + r.stderr).includes('Unknown option'));
  } finally { rmSync(D, { recursive: true, force: true }); }
});

test('memory commands require an initialized store', () => {
  const D = mkdtempSync(join(tmpdir(), 'weavex-cli-noinit-'));
  try {
    const r = run(['memory', 'sync', '--dir', D, '--json'], offlineEnv());
    assert.notEqual(r.status, 0);
    assert.ok((r.stdout + r.stderr).includes('not initialized'));
  } finally { rmSync(D, { recursive: true, force: true }); }
});

// --- Full online integration against a local mock Geniffy HTTP server ---
let server;
let baseUrl;
const requests = [];
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ method: req.method, path: url.pathname, space: req.headers['x-geniffy-space'], auth: req.headers.authorization, body: parsed, query: Object.fromEntries(url.searchParams) });
      const send = (obj, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-ID': 'req_mock' }); res.end(JSON.stringify(obj)); };
      if (url.pathname === '/v1/usage') return send({ plan: 'free', space: req.headers['x-geniffy-space'] });
      if (url.pathname === '/v1/memories/batch') return send({ results: (parsed.items || []).map((it, i) => ({ source: { id: `src_${i}`, status: 'reading', external_id: it.external_id } })), added: (parsed.items || []).length, failed: 0 }, 202);
      if (url.pathname === '/v1/memories' && req.method === 'POST') return send({ source: { id: 'src_mem', status: 'reading' } }, 201);
      if (url.pathname.startsWith('/v1/sources/') && req.method === 'GET') return send({ source: { id: 'src_0', status: 'learned', facts: 1 } });
      if (url.pathname === '/v1/sources' && req.method === 'DELETE') return send({ deleted: 1, more: false });
      if (url.pathname === '/v1/search') return send({ memories: [{ id: 'm1', text: 'listUsers lists users', kind: 'fact', labels: { entity: 'function:api.mjs:listUsers', category: 'symbol', project: 'demo' } }], saved: [] });
      if (url.pathname === '/v1/briefing') return send({ briefing: 'Working on user listing.', attempts: [{ text: 'Tried caching', why: 'stale', instead: 'invalidate' }], memories: [] });
      return send({});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => new Promise((r) => server.close(r)));

test('online: setup → sync → search → record → handover against mock Geniffy', async () => {
  const D = makeRepo();
  const env = baseEnv({ GENIFFY_API_KEY: 'gnf_live_CLI_MOCK_NOT_REAL', GENIFFY_API_BASE: baseUrl });
  try {
    const setup = JSON.parse((await runAsync(['memory', 'setup', '--dir', D, '--yes', '--space', 'weavex_demo', '--project', 'demo', '--json'], env)).stdout);
    assert.equal(setup.ok, true);
    // key must never be persisted in the store
    const storeRaw = spawnSync('grep', ['-r', 'CLI_MOCK', join(D, '.weavex')], { encoding: 'utf8' });
    assert.notEqual(storeRaw.status, 0, 'API key not written to .weavex store');

    const sync = JSON.parse((await runAsync(['memory', 'sync', '--dir', D, '--wait', '1', '--json'], env)).stdout);
    assert.ok(sync.added >= 2);
    assert.equal(sync.failed.length, 0);
    const batchReq = requests.find((r) => r.path === '/v1/memories/batch');
    assert.ok(batchReq, 'batch upload happened');
    assert.equal(batchReq.space, 'weavex_demo', 'space header sent');
    assert.ok(batchReq.auth.startsWith('Bearer '), 'auth header sent');
    assert.ok(batchReq.body.items.every((it) => it.external_id.startsWith('weavex:')), 'stable external ids');

    // re-sync → no duplicate uploads
    const beforeCount = requests.filter((r) => r.path === '/v1/memories/batch').length;
    const sync2 = JSON.parse((await runAsync(['memory', 'sync', '--dir', D, '--json'], env)).stdout);
    assert.equal(sync2.added, 0);
    assert.equal(requests.filter((r) => r.path === '/v1/memories/batch').length, beforeCount, 'no re-upload of unchanged');

    const search = JSON.parse((await runAsync(['memory', 'search', 'how does listUsers work', '--dir', D, '--json'], env)).stdout);
    assert.equal(search.semantic.available, true);
    assert.ok(search.memories.some((m) => m.entity === 'function:api.mjs:listUsers' && m.currency === 'current'));
    assert.ok(search.attempts.length >= 1);

    const rec = JSON.parse((await runAsync(['memory', 'record', '--kind', 'failed_approach', '--text', 'Caching without invalidation caused stale reads', '--refs', 'function:api.mjs:listUsers', '--verified', '--dir', D, '--json'], env)).stdout);
    assert.equal(rec.ok, true);
    assert.equal(rec.category, 'failed_approach');

    const ho = JSON.parse((await runAsync(['memory', 'handover', '--done', 'fixed listUsers', '--next', 'add tests', '--blocked', 'none', '--session', 's2', '--dir', D, '--json'], env)).stdout);
    assert.equal(ho.ok, true);
    assert.ok(ho.external_id.includes('handover:s2'));

    const status = JSON.parse((await runAsync(['memory', 'status', '--dir', D, '--probe', '--json'], env)).stdout);
    assert.equal(status.connectivity.ok, true);
    assert.ok(!JSON.stringify(status).includes('CLI_MOCK'));
  } finally { rmSync(D, { recursive: true, force: true }); }
});
