// Regression tests for I-SEC-01 (HIGH): module specifiers inside the structural
// facts cache (`graph._fileFacts`) were persisted RAW to SQLite and returned by
// store.load / served graphs, bypassing sanitizeGraph. These tests lock the
// defense-in-depth fix: specifiers are redacted at the structural production
// point, at the persistence boundary (store.save -> sanitizeGraph), and at load
// (store.load -> sanitizeGraph), while legitimate specifiers and the facts
// structure consumed by the analyzer/resolvers are preserved byte-identical.
//
// Existing privacy-sanitize / privacy-boundaries / store / structural tests
// remain authoritative and must keep passing unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { initStore, openStore, databasePath } from '../src/store.mjs';
import { sync } from '../src/sync.mjs';
import { analyze } from '../src/analyze.mjs';
import { sanitizeGraph, sanitizeFileFacts, sanitizeSpecifier } from '../src/sanitize.mjs';

const CRED = 'sk_live_FULLCREDENTIAL999';
const GHP = 'ghp_123456789012345678901234567890123456';
const QUERY_SECRET = 'supersecretqueryvalue123';

const SPEC = {
  importUserinfo: `https://user:${CRED}@host/mod.js`,
  importQueryApiKey: `https://host/mod.js?api_key=${CRED}`,
  importQueryToken: `https://host/mod.js?token=${QUERY_SECRET}`,
  reexportUserinfo: `https://user:${CRED}@host/re.js`,
  requireUserinfo: `https://user:${CRED}@host/req.js`,
  dynamicUserinfo: `https://user:${CRED}@host/dyn.js`,
  ghpUserinfo: `https://${GHP}@host/ghp.js`,
  usernameOnly: 'https://user@host/uo.js',
};
const LEGIT = ['./dep.js', 'react', '@scope/pkg', 'https://host/clean.js', 'node:fs'];

const tempProject = () => mkdtempSync(join(tmpdir(), 'weavex-privacy-i-'));

function rawGraphJson(root, revision = 'WORKTREE') {
  const db = new DatabaseSync(databasePath(root));
  try {
    const row = db.prepare('SELECT graph_json FROM snapshots WHERE revision = ?').get(revision);
    return row ? row.graph_json : null;
  } finally {
    db.close();
  }
}

function assertNoSecret(blob, label) {
  assert.equal(blob.includes(CRED), false, `${label}: raw credential must not appear`);
  assert.equal(blob.includes(GHP), false, `${label}: ghp token must not appear`);
  assert.equal(blob.includes(QUERY_SECRET), false, `${label}: query secret must not appear`);
  assert.equal(/user:[^"@\s]+@/.test(blob), false, `${label}: user:pass userinfo must not appear`);
}

// A hand-built graph mirroring the real _fileFacts shape (imports[].specifier,
// js.imports[].source, js.reexports[].source, js.callSites[].source) so the
// persistence/load boundaries can be tested without the full analyze pipeline.
function graphWithFacts() {
  return {
    nodes: [
      { id: 'file:lib.js', type: 'file', name: 'lib.js', file: 'lib.js', line: 1 },
      { id: 'file:clean.js', type: 'file', name: 'clean.js', file: 'clean.js', line: 1 },
    ],
    edges: [],
    files: { 'lib.js': 'h1', 'clean.js': 'h2' },
    _fileFacts: {
      'lib.js': {
        definitions: [{ id: 'function:lib.js:f', name: 'f', type: 'function', file: 'lib.js', line: 1, endLine: 1 }],
        imports: [
          { specifier: SPEC.importUserinfo, python: false },
          { specifier: SPEC.importQueryApiKey, python: false },
          { specifier: SPEC.importQueryToken, python: false },
          { specifier: SPEC.requireUserinfo, python: false },
          { specifier: SPEC.dynamicUserinfo, python: false },
          { specifier: SPEC.ghpUserinfo, python: false },
          { specifier: SPEC.usernameOnly, python: false },
        ],
        js: {
          imports: [{ local: 'x', imported: 'default', source: SPEC.importUserinfo, line: 1, isTypeOnly: false }],
          reexports: [{ source: SPEC.reexportUserinfo, items: '*', line: 2 }],
          callSites: [{ callerName: 'f', callerLine: 1, callLine: 1, kind: 'import', source: SPEC.requireUserinfo, imported: 'default' }],
          jsxCalls: [],
          exports: { f: { localName: 'f', kind: 'function', line: 1 } },
          classes: [],
          cjsSurface: false,
        },
        errors: [],
      },
      'clean.js': {
        definitions: [],
        imports: LEGIT.map((specifier) => ({ specifier, python: false })),
        js: { imports: LEGIT.map((source, i) => ({ local: `v${i}`, imported: 'default', source, line: i + 1, isTypeOnly: false })), reexports: [], callSites: [], jsxCalls: [], exports: {}, classes: [], cjsSurface: false },
        errors: [],
      },
    },
  };
}

test('I-SEC-01: store.save persists _fileFacts specifiers redacted (persistence boundary)', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  store.save('WORKTREE', graphWithFacts());
  const raw = rawGraphJson(root);
  assertNoSecret(raw, 'persisted graph_json');
  // Structure is preserved: the facts cache and its specifier keys still exist.
  const parsed = JSON.parse(raw);
  assert.ok(parsed._fileFacts['lib.js'].imports.length === 7);
  assert.ok(parsed._fileFacts['lib.js'].js.reexports[0].source);
  store.close();
});

test('I-SEC-01: store.load returns redacted specifiers and preserves legitimate ones', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  store.save('WORKTREE', graphWithFacts());
  const loaded = store.load('WORKTREE');
  assertNoSecret(JSON.stringify(loaded), 'loaded graph');

  const facts = loaded._fileFacts['lib.js'];
  assert.equal(facts.imports[0].specifier, 'https://host/mod.js', 'import userinfo stripped');
  assert.equal(facts.imports[1].specifier, 'https://host/mod.js?api_key=[REDACTED]', 'api_key query value redacted');
  assert.equal(facts.imports[2].specifier, 'https://host/mod.js?token=[REDACTED]', 'token query value redacted');
  assert.equal(facts.imports[3].specifier, 'https://host/req.js', 'require userinfo stripped');
  assert.equal(facts.imports[4].specifier, 'https://host/dyn.js', 'dynamic import userinfo stripped');
  assert.equal(facts.imports[5].specifier, 'https://host/ghp.js', 'ghp userinfo stripped');
  assert.equal(facts.imports[6].specifier, 'https://host/uo.js', 'username-only userinfo stripped');
  assert.equal(facts.js.imports[0].source, 'https://host/mod.js');
  assert.equal(facts.js.reexports[0].source, 'https://host/re.js');
  assert.equal(facts.js.callSites[0].source, 'https://host/req.js');
  // Keys/shapes consumed by resolvers are intact.
  assert.equal(facts.js.imports[0].local, 'x');
  assert.equal(facts.js.imports[0].imported, 'default');
  assert.equal(facts.js.reexports[0].items, '*');
  assert.equal(facts.definitions[0].id, 'function:lib.js:f');

  // Legitimate specifiers survive byte-identical.
  assert.deepEqual(loaded._fileFacts['clean.js'].imports.map((i) => i.specifier), LEGIT);
  assert.deepEqual(loaded._fileFacts['clean.js'].js.imports.map((i) => i.source), LEGIT);
  store.close();
});

test('I-SEC-01: load sanitizes a legacy RAW snapshot inserted bypassing save', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  // Simulate a pre-fix snapshot persisted with raw credentials and a forged
  // sanitizer version marker; load must still redact _fileFacts.
  const raw = graphWithFacts();
  raw.sanitizedVersion = 2;
  const db = new DatabaseSync(databasePath(root));
  db.prepare('INSERT INTO snapshots (revision, graph_json) VALUES (?, ?)').run('WORKTREE', JSON.stringify(raw));
  db.close();

  const store = openStore(root);
  const loaded = store.load('WORKTREE');
  assertNoSecret(JSON.stringify(loaded), 'legacy loaded graph');
  assert.equal(loaded._fileFacts['lib.js'].imports[0].specifier, 'https://host/mod.js');
  store.close();
});

test('I-SEC-01: sanitizeGraph is idempotent and DAG-safe on _fileFacts', () => {
  const shared = { source: SPEC.importUserinfo, items: '*', line: 3 };
  const graph = {
    nodes: [], edges: [], files: {},
    _fileFacts: { 'a.js': { js: { reexports: [shared, shared] } } },
  };
  sanitizeGraph(graph);
  const once = JSON.stringify(graph);
  sanitizeGraph(graph);
  assert.equal(JSON.stringify(graph), once, 'sanitizeGraph must be idempotent');
  assert.equal(graph._fileFacts['a.js'].js.reexports[0], graph._fileFacts['a.js'].js.reexports[1], 'shared reference identity preserved');
  assert.equal(graph._fileFacts['a.js'].js.reexports[0].source, 'https://host/mod.js');

  // A true cycle must not hang the walker; the object graph stays intact and the
  // specifier is still redacted. Idempotency is checked on the string value
  // (the cyclic object itself is not JSON-serializable by design).
  const cyc = { imports: [{ specifier: SPEC.importQueryApiKey, python: false }] };
  cyc.self = cyc;
  const cycGraph = { nodes: [], edges: [], files: {}, _fileFacts: { 'c.js': cyc } };
  sanitizeGraph(cycGraph);
  const first = cycGraph._fileFacts['c.js'].imports[0].specifier;
  sanitizeGraph(cycGraph);
  assert.equal(cycGraph._fileFacts['c.js'].imports[0].specifier, first, 'idempotent across a cycle');
  assert.equal(first, 'https://host/mod.js?api_key=[REDACTED]');
  assert.equal(cycGraph._fileFacts['c.js'].self, cyc, 'cycle is cut for traversal but the object graph stays intact');
});

test('I-SEC-01: sanitizeFileFacts preserves keys/shapes and only redacts secret substrings', () => {
  const facts = {
    'lib.js': {
      imports: [{ specifier: SPEC.importUserinfo, python: false }],
      js: { imports: [{ local: 'x', imported: 'default', source: SPEC.importUserinfo, line: 1, isTypeOnly: false }], exports: { f: { localName: 'f', kind: 'function', line: 1 } } },
      errors: [],
    },
  };
  const before = JSON.parse(JSON.stringify(facts));
  sanitizeFileFacts(facts);
  assert.deepEqual(Object.keys(facts['lib.js']), Object.keys(before['lib.js']));
  assert.deepEqual(Object.keys(facts['lib.js'].js), Object.keys(before['lib.js'].js));
  assert.equal(facts['lib.js'].imports[0].python, false);
  assert.equal(facts['lib.js'].js.imports[0].local, 'x');
  assert.equal(facts['lib.js'].js.imports[0].line, 1);
  assert.equal(facts['lib.js'].js.exports.f.localName, 'f');
  assert.equal(facts['lib.js'].imports[0].specifier, 'https://host/mod.js');
  // Idempotent at the facts level too.
  const snapshot = JSON.stringify(facts);
  sanitizeFileFacts(facts);
  assert.equal(JSON.stringify(facts), snapshot);
});

test('I-SEC-01: sanitizeSpecifier covers every repro pattern and keeps clean specifiers', () => {
  assert.equal(sanitizeSpecifier(SPEC.importUserinfo), 'https://host/mod.js');
  assert.equal(sanitizeSpecifier(SPEC.importQueryApiKey), 'https://host/mod.js?api_key=[REDACTED]');
  assert.equal(sanitizeSpecifier(SPEC.importQueryToken), 'https://host/mod.js?token=[REDACTED]');
  assert.equal(sanitizeSpecifier(SPEC.ghpUserinfo), 'https://host/ghp.js');
  assert.equal(sanitizeSpecifier(SPEC.usernameOnly), 'https://host/uo.js');
  assert.equal(sanitizeSpecifier('Bearer abcdef123456789'), 'Bearer [REDACTED]');
  for (const clean of LEGIT) assert.equal(sanitizeSpecifier(clean), clean, `legitimate specifier preserved: ${clean}`);
  // Non-string passthrough.
  assert.equal(sanitizeSpecifier(null), null);
  assert.equal(sanitizeSpecifier(42), 42);
});

test('I-SEC-01: end-to-end sync+analyze never persists or returns raw specifier credentials', async (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'privacy@example.test');
  git('config', 'user.name', 'Privacy Test');
  git('config', 'commit.gpgsign', 'false');

  writeFileSync(join(root, 'dep.js'), 'export const dep = 1;');
  writeFileSync(join(root, 'lib.js'), [
    `import a from '${SPEC.importUserinfo}';`,
    `import b from '${SPEC.importQueryApiKey}';`,
    `import c from '${SPEC.importQueryToken}';`,
    `export * from '${SPEC.reexportUserinfo}';`,
    `const d = require('${SPEC.requireUserinfo}');`,
    `import e from '${SPEC.ghpUserinfo}';`,
    `import f from '${SPEC.usernameOnly}';`,
    `import dep from './dep.js';`,
    `import react from 'react';`,
    `import scoped from '@scope/pkg';`,
    `import clean from 'https://host/clean.js';`,
    `export function use(){ return import('${SPEC.dynamicUserinfo}'); }`,
    `export function f2(){ return dep; }`,
  ].join('\n'));

  initStore(root);
  const store = openStore(root);
  const graph = await sync(root, store, analyze);

  // (a) raw snapshots.graph_json never contains the credential
  assertNoSecret(rawGraphJson(root), 'e2e persisted graph_json');
  // (b) store.load never returns it
  const loaded = store.load('WORKTREE');
  assertNoSecret(JSON.stringify(loaded), 'e2e loaded graph');
  // the in-memory graph returned by sync is also clean
  assertNoSecret(JSON.stringify(graph), 'e2e returned graph');

  // Specifiers redacted across every form, structure preserved.
  const specifiers = loaded._fileFacts['lib.js'].imports.map((i) => i.specifier);
  for (const s of specifiers) {
    assert.equal(s.includes(CRED), false);
    assert.equal(s.includes(GHP), false);
    assert.equal(s.includes(QUERY_SECRET), false);
  }
  assert.ok(specifiers.includes('https://host/mod.js'));
  assert.ok(specifiers.includes('https://host/mod.js?api_key=[REDACTED]'));
  assert.ok(specifiers.includes('https://host/mod.js?token=[REDACTED]'));
  const jsSources = (loaded._fileFacts['lib.js'].js.imports ?? []).map((i) => i.source);
  assertNoSecret(JSON.stringify(jsSources), 'e2e js.imports sources');

  // Legitimate specifiers preserved byte-identical and still resolve.
  assert.ok(specifiers.includes('./dep.js'));
  assert.ok(specifiers.includes('react'));
  assert.ok(specifiers.includes('@scope/pkg'));
  assert.ok(specifiers.includes('https://host/clean.js'));
  assert.ok(loaded.edges.some((e) => e.label === 'imports' && e.source === 'file:lib.js' && e.target === 'file:dep.js'),
    'legitimate relative import still resolves to an edge');

  // (c) served-graph path: sanitizeGraph output (as store.load / MCP serve) carries no secret
  const served = sanitizeGraph(store.load('WORKTREE'));
  assertNoSecret(JSON.stringify(served), 'e2e served graph');
  store.close();
});

test('I-SEC-01: structural preview published by analyze carries no raw specifier credential', async () => {
  const files = {
    'lib.js': `import x from '${SPEC.importUserinfo}'; export function f(){ return import('${SPEC.dynamicUserinfo}'); }`,
  };
  let preview;
  await analyze(files, null, (graph) => { preview = graph; });
  assert.ok(preview, 'preview emitted');
  assert.equal(preview.phase, 'structural');
  assertNoSecret(JSON.stringify(preview._fileFacts ?? {}), 'structural preview facts');
  assert.equal(preview._fileFacts['lib.js'].imports[0].specifier, 'https://host/mod.js');
});