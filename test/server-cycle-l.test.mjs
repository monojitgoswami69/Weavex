// Cycle-L regression tests for L-4 (HIGH): the served change-report hid Python breaking
// changes because snapshotGraph() copied only phase/worktreeKey/analysis/stats/unresolvedCount/
// files/nodes/edges and DROPPED _fileFacts and _pythonMeta. Every live-served report is built
// from that blind snapshot (watch publish, /api/changes cache-miss, SSE connected.changeReport),
// so the Python detectors silently skipped: K-2 un-migrated rename consumers, K-4 deleted-module
// importers (reads `_pythonMeta` specifically), Python signature diffs and response_model contracts.
// Fix: snapshotGraph now carries sanitized _fileFacts (sanitizeFileFacts, J-1 targeted walker) and
// _pythonMeta (imports[].module redacted via sanitizeSpecifier). nodes/edges/stats/files shape is
// unchanged; facts are inputs to buildChangeReport and are NOT exposed via compactGraph (/api/graph).
// JS/TS reports are source/edge-based and unaffected. Uses raw node:http (undici fetch rewrites Host).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initStore, openStore } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { createWorktreeAnalyzer } from '../src/worktree.mjs';
import { startServer } from '../src/server.mjs';

const CLI_PATH = resolve('src/cli.mjs');
const CRED = 'sk_live_FULLCREDENTIAL999';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRepo(prefix = 'weavex-cycle-l-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, data) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, data);
  };
  const commit = (msg) => {
    git('add', '.');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', msg);
  };
  git('init', '-q');
  return { dir, git, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function rawGet(port, path) {
  return new Promise((resolveProm, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolveProm({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function getJson(port, path) {
  const res = await rawGet(port, path);
  assert.equal(res.status, 200, `GET ${path} -> 200`);
  return JSON.parse(res.body);
}

// Raw node:http SSE reader (undici fetch rewrites Host; SEC-01 rejects non-loopback Host).
function rawSse(port) {
  const events = [];
  const req = http.request({ hostname: '127.0.0.1', port, path: '/api/events', method: 'GET' }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (c) => {
      buf += c;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = 'message';
        let data = '';
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) { try { events.push({ event: ev, data: JSON.parse(data) }); } catch {} }
      }
    });
  });
  req.on('error', () => {});
  req.end();
  return {
    events,
    close: () => req.destroy(),
    async waitFor(pred, timeoutMs = 12000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = events.find(pred);
        if (hit) return hit;
        await sleep(40);
      }
      throw new Error(`Timed out waiting for SSE event. Saw: ${events.map((e) => e.event).join(', ')}`);
    },
  };
}

const cliCheck = (dir) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'check', '--json', dir], { cwd: dir, encoding: 'utf8' }));

async function initAndSync(repo) {
  initStore(repo.dir);
  const store = openStore(repo.dir);
  await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
  return store;
}

// Python rename fixture: fetch_data -> fetch_records with an un-migrated consumer (K-2).
function writeRenameFixture(repo) {
  repo.write('pkg/__init__.py', '');
  repo.write('pkg/mod.py', 'def fetch_data():\n    return 1\n');
  repo.write('pkg/consumer.py', 'from pkg.mod import fetch_data\nprint(fetch_data())\n');
}
const RENAME_FINDING = 'symbol:removed-used:function:pkg/mod.py:fetch_data';

// K-4 fixture: constants-only module deleted while a surviving consumer still imports it.
function writeK4Fixture(repo) {
  repo.write('pkg/__init__.py', '');
  repo.write('pkg/mod.py', 'VALUE = 42\n');
  repo.write('pkg/consumer.py', 'from pkg.mod import VALUE\nprint(VALUE)\n');
}
const K4_FINDING = 'module:removed:pkg/mod.py';

test('L-4: served Python rename HIGH parity with CLI (enableWatch:false cache-miss)', async () => {
  const repo = makeRepo('weavex-l-ren-off-');
  let store; let srv;
  try {
    writeRenameFixture(repo);
    repo.commit('base');
    store = await initAndSync(repo);
    // Rename the function; consumer still imports/calls the OLD name (un-migrated).
    repo.write('pkg/mod.py', 'def fetch_records():\n    return 1\n');
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    const cli = cliCheck(repo.dir);
    assert.equal(cli.summary.breakingChanges, 1, 'CLI ground truth: 1 HIGH');
    assert.ok(cli.findings.some((f) => f.id === RENAME_FINDING), 'CLI carries the Python rename finding');

    srv = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: false });
    const served = await getJson(srv.port, '/api/changes?base=HEAD&target=WORKTREE');
    assert.equal(served.summary.breakingChanges, cli.summary.breakingChanges, 'served parity with CLI');
    assert.ok(served.findings.some((f) => f.id === RENAME_FINDING && f.severity === 'HIGH'),
      'served /api/changes carries the Python rename HIGH (was hidden before fix)');
  } finally {
    await srv?.close(); store?.close(); repo.cleanup();
  }
});

test('L-4: served K-4 deleted-module HIGH parity + SSE carries it (enableWatch:true live deletion)', async () => {
  // CLI ground truth in a pristine repo (fresh analysis; avoids persisted-snapshot _pythonMeta gap).
  const cliRepo = makeRepo('weavex-l-k4-cli-');
  let cliStore; let cli;
  try {
    writeK4Fixture(cliRepo);
    cliRepo.commit('base');
    cliStore = await initAndSync(cliRepo);
    rmSync(join(cliRepo.dir, 'pkg/mod.py'));
    cli = cliCheck(cliRepo.dir);
    assert.equal(cli.summary.breakingChanges, 1, 'CLI ground truth: K-4 1 HIGH');
    assert.ok(cli.findings.some((f) => f.id === K4_FINDING), 'CLI carries module:removed finding');
  } finally {
    cliStore?.close(); cliRepo.cleanup();
  }

  const repo = makeRepo('weavex-l-k4-srv-');
  let store; let srv; let sse;
  try {
    writeK4Fixture(repo);
    repo.commit('base');
    store = await initAndSync(repo);
    srv = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });
    sse = rawSse(srv.port);
    await sse.waitFor((e) => e.event === 'connected');
    // Live deletion -> watch re-analyzes -> snapshotGraph must carry _pythonMeta for K-4.
    rmSync(join(repo.dir, 'pkg/mod.py'));
    const ev = await sse.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? 0) > 0);
    assert.ok(ev.data.report.findings.some((f) => f.id === K4_FINDING), 'SSE change-report carries the K-4 Python finding');

    const served = await getJson(srv.port, '/api/changes?base=HEAD&target=WORKTREE');
    assert.equal(served.summary.breakingChanges, cli.summary.breakingChanges, 'served K-4 parity with CLI');
    assert.ok(served.findings.some((f) => f.id === K4_FINDING && f.severity === 'HIGH'),
      'served /api/changes carries module:removed HIGH (was findings:[] before fix)');
  } finally {
    sse?.close(); await srv?.close(); store?.close(); repo.cleanup();
  }
});

test('L-4: SSE connected.changeReport + live change-report carry Python rename finding (enableWatch:true)', async () => {
  const repo = makeRepo('weavex-l-ren-sse-');
  let store; let srv; let sse;
  try {
    writeRenameFixture(repo);
    repo.commit('base');
    store = await initAndSync(repo);
    srv = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });
    sse = rawSse(srv.port);
    await sse.waitFor((e) => e.event === 'connected');
    repo.write('pkg/mod.py', 'def fetch_records():\n    return 1\n');
    const ev = await sse.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? 0) > 0);
    assert.ok(ev.data.report.findings.some((f) => f.id === RENAME_FINDING), 'live SSE change-report carries Python rename HIGH');
    const served = await getJson(srv.port, '/api/changes?base=HEAD&target=WORKTREE');
    assert.ok(served.findings.some((f) => f.id === RENAME_FINDING), 'served /api/changes agrees with SSE');
  } finally {
    sse?.close(); await srv?.close(); store?.close(); repo.cleanup();
  }
});

test('L-4: sanitization preserved — credential specifiers redacted in served facts, Basic Auth paths indexed, 0 leaks/dangling', async () => {
  const repo = makeRepo('weavex-l-priv-');
  let store; let srv; let sse;
  try {
    // Credential-bearing JS import specifier + auth-header-looking path + Python rename (carries facts).
    repo.write('lib.js', `import x from 'https://user:${CRED}@host/mod.js';\nexport function f(){return x;}\n`);
    repo.write('src/Basic Auth/login.js', 'export function login(){return 1;}\n');
    repo.write('src/main.js', "import { login } from './Basic Auth/login.js';\nimport { f } from '../lib.js';\nexport function main(){return login()+f();}\n");
    writeRenameFixture(repo);
    repo.commit('base');
    store = await initAndSync(repo);
    srv = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });
    sse = rawSse(srv.port);
    await sse.waitFor((e) => e.event === 'connected');
    // Trigger a Python rename so the snapshot carries _fileFacts/_pythonMeta and a change-report broadcasts.
    repo.write('pkg/mod.py', 'def fetch_records():\n    return 1\n');
    await sse.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? 0) > 0);

    const graph = await getJson(srv.port, '/api/graph?revision=WORKTREE');
    const someNode = graph.nodes.find((n) => n.type !== 'file');
    const node = await getJson(srv.port, `/api/node?id=${encodeURIComponent(someNode.id)}&revision=WORKTREE`);
    const changes = await getJson(srv.port, '/api/changes?base=HEAD&target=WORKTREE');
    const payloads = {
      '/api/graph': JSON.stringify(graph),
      '/api/node': JSON.stringify(node),
      '/api/changes': JSON.stringify(changes),
      SSE: JSON.stringify(sse.events),
    };
    for (const [label, body] of Object.entries(payloads)) {
      assert.equal(body.includes(CRED), false, `no raw credential in ${label}`);
    }
    // Facts ARE carried (Python finding present) yet sanitized (no credential above).
    assert.ok(changes.findings.some((f) => f.id === RENAME_FINDING), 'snapshot carried Python facts (rename finding served)');
    // Legit edges intact + 0 dangling (node ids and edge endpoints consistent).
    const ids = new Set(graph.nodes.map((n) => n.id));
    const dangling = graph.edges.filter((e) => !ids.has(e.source) || !ids.has(e.target));
    assert.equal(dangling.length, 0, '0 dangling edges');
    const loginNode = graph.nodes.find((n) => n.file === 'src/Basic Auth/login.js');
    assert.ok(loginNode, 'Basic Auth path indexed with raw node.file (J-1)');
    assert.ok(graph.edges.some((e) => e.label === 'imports' && e.source === 'file:src/main.js' && e.target === loginNode.id),
      'legitimate Basic Auth imports edge intact');
    // Facts are inputs only: compactGraph must NOT expose _fileFacts/_pythonMeta.
    assert.equal('_fileFacts' in graph, false, '/api/graph does not expose _fileFacts');
    assert.equal('_pythonMeta' in graph, false, '/api/graph does not expose _pythonMeta');
  } finally {
    sse?.close(); await srv?.close(); store?.close(); repo.cleanup();
  }
});

test('L-4: JS/TS control report unchanged by carrying Python facts (enableWatch:false parity)', async () => {
  const repo = makeRepo('weavex-l-js-');
  let store; let srv;
  try {
    repo.write('lib.js', 'export function greet(){return "hi";}\n');
    repo.write('main.js', 'import { greet } from "./lib.js";\nexport function main(){return greet();}\n');
    repo.commit('base');
    store = await initAndSync(repo);
    repo.write('lib.js', 'export function greetV2(){return "hi";}\n');
    await sync(repo.dir, store, createWorktreeAnalyzer({ store }));
    const cli = cliCheck(repo.dir);
    srv = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: false });
    const served = await getJson(srv.port, '/api/changes?base=HEAD&target=WORKTREE');
    assert.equal(served.summary.breakingChanges, cli.summary.breakingChanges, 'JS control parity unchanged');
    assert.deepEqual(
      served.findings.map((f) => f.id).sort(),
      cli.findings.map((f) => f.id).sort(),
      'JS control finding ids identical (facts carry does not perturb JS/TS)',
    );
  } finally {
    await srv?.close(); store?.close(); repo.cleanup();
  }
});

test('L-4: enableWatch:true live edit publishes a correct change-report; snapshot shape unchanged', async () => {
  const repo = makeRepo('weavex-l-shape-');
  let store; let srv; let sse;
  try {
    writeRenameFixture(repo);
    repo.commit('base');
    store = await initAndSync(repo);
    srv = await startServer({ root: repo.dir, store, port: 0, openBrowser: false, enableWatch: true });
    sse = rawSse(srv.port);
    await sse.waitFor((e) => e.event === 'connected');
    repo.write('pkg/mod.py', 'def fetch_records():\n    return 1\n');
    await sse.waitFor((e) => e.event === 'change-report' && (e.data.report?.summary?.breakingChanges ?? 0) > 0);
    const graph = await getJson(srv.port, '/api/graph?revision=WORKTREE');
    // Existing snapshot consumers see the same shape: nodes/edges/stats/files present, facts not exposed.
    assert.ok(Array.isArray(graph.nodes) && Array.isArray(graph.edges), 'nodes/edges arrays intact');
    assert.ok(graph.stats && typeof graph.fileCount === 'number', 'stats/fileCount intact');
    assert.equal('_fileFacts' in graph, false);
    assert.equal('_pythonMeta' in graph, false);
    const ids = new Set(graph.nodes.map((n) => n.id));
    assert.equal(ids.size, graph.nodes.length, 'no duplicate node ids');
    assert.equal(graph.edges.filter((e) => !ids.has(e.source) || !ids.has(e.target)).length, 0, 'no dangling edges');
  } finally {
    sse?.close(); await srv?.close(); store?.close(); repo.cleanup();
  }
});