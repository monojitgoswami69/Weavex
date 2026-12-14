// Cycle-J regression tests for J-1 (HIGH): the I-SEC-01 production-point
// sanitizeFileFacts walked EVERY string in _fileFacts, so the Bearer/Basic/Token
// secret-HEADER pattern redacted ordinary path segments in structural identifiers
// (definitions[].file / id / _parent). A definition's file became 'Basic [REDACTED]'
// while graph.files keys stayed raw, so validateAndReconcile threw 'Invalid graph node'
// and analyze()/init/sync/check aborted on any repo with a 'Basic Auth/'-style path.
// Fix: sanitizeFileFacts redacts ONLY module-specifier fields (imports[].specifier,
// js.{imports,reexports,callSites,jsxCalls}[].source, py.imports[].module), never
// structural identifiers; sanitizeSpecifier skips the mid-string header pattern for
// specifiers (so './Basic Setup.js' survives) and strips protocol-relative userinfo.
// The I-SEC-01 credential redaction (persist/load/preview) must remain intact.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { analyze } from '../src/analyze.mjs';
import { structural } from '../src/structural.mjs';
import { initStore, openStore, databasePath } from '../src/store.mjs';
import { sanitizeGraph, sanitizeFileFacts, sanitizeSpecifier } from '../src/sanitize.mjs';

const CRED = 'sk_live_FULLCREDENTIAL999';
const tempProject = () => mkdtempSync(join(tmpdir(), 'weavex-privacy-j-'));

// Paths whose segments look like auth headers (Basic/Token/Bearer + space + >=8 word chars).
const TRIGGERS = [
  ['src/Basic Auth/login.js', 'export function login(){return 1;}\n'],
  ['src/Basic Setup.js', 'export function s(){return 1;}\n'],
  ['src/token helpers.js', 'export function t(){return 1;}\n'],
  ['src/Token Validator.ts', 'export function v(){return 1;}\n'],
  ['src/basic config.py', 'def b():\n    return 1\n'],
  ['src/Token Validator.py', 'def v():\n    return 1\n'],
];

for (const mode of ['structural', 'auto']) {
  test(`J-1: ${mode} analysis indexes auth-header-looking paths without crashing or redacting identifiers`, async () => {
    for (const [file, source] of TRIGGERS) {
      const graph = await analyze({ [file]: source }, null, null, { analysisMode: mode });
      // The declaration's file path and graph.files key must stay raw and consistent.
      const decl = graph.nodes.find((n) => n.type !== 'file' && n.file === file);
      assert.ok(decl, `${mode} ${file}: declaration node present`);
      assert.equal(decl.file, file, `${mode} ${file}: node.file not redacted`);
      assert.ok(Object.hasOwn(graph.files, file), `${mode} ${file}: graph.files key intact`);
      const facts = graph._fileFacts[file];
      assert.equal(facts.definitions[0].file, file, `${mode} ${file}: definitions[].file not redacted`);
      assert.ok(!String(facts.definitions[0].id).includes('[REDACTED]'), `${mode} ${file}: definition id not redacted`);
    }
  });
}

test('J-1: declaration-less trigger file keeps the importer specifier and the file-level imports edge', async () => {
  const graph = await structural({
    'Basic Setup.js': 'export default { x: 1 };\n',
    'main.js': "import cfg from './Basic Setup.js';\nexport function use(){ return cfg.x; }\n",
  });
  assert.equal(graph._fileFacts['main.js'].imports[0].specifier, './Basic Setup.js', 'legitimate path specifier preserved');
  assert.ok(graph.edges.some((e) => e.label === 'imports' && e.source === 'file:main.js' && e.target === 'file:Basic Setup.js'),
    'imports edge to the declaration-less trigger file survives');
});

test('J-1: sanitizeFileFacts redacts credential specifiers but never structural identifiers', () => {
  const facts = {
    'src/Basic Auth/login.js': {
      definitions: [{
        id: 'function:src/Basic Auth/login.js:login', name: 'login', type: 'function',
        file: 'src/Basic Auth/login.js', line: 1, endLine: 1, _parent: 'file:src/Basic Auth/login.js',
      }],
      imports: [{ specifier: `https://user:${CRED}@host/mod.js`, python: false }],
      js: { imports: [{ local: 'x', imported: 'default', source: `https://user:${CRED}@host/mod.js`, line: 1, isTypeOnly: false }], reexports: [], callSites: [], jsxCalls: [], exports: {}, classes: [], cjsSurface: false },
      errors: [],
    },
  };
  sanitizeFileFacts(facts);
  const f = facts['src/Basic Auth/login.js'];
  assert.equal(f.definitions[0].file, 'src/Basic Auth/login.js');
  assert.equal(f.definitions[0].id, 'function:src/Basic Auth/login.js:login');
  assert.equal(f.definitions[0]._parent, 'file:src/Basic Auth/login.js');
  assert.equal(f.definitions[0].name, 'login');
  assert.equal(f.imports[0].specifier, 'https://host/mod.js', 'credential specifier still redacted');
  assert.equal(f.js.imports[0].source, 'https://host/mod.js');
});

test('J-1: persist/load keep auth-header path identifiers raw AND credential specifiers redacted', (t) => {
  const root = tempProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initStore(root);
  const store = openStore(root);
  const file = 'src/Basic Auth/login.js';
  const graph = {
    nodes: [{ id: `file:${file}`, type: 'file', name: 'login.js', file, line: 1 }],
    edges: [],
    files: { [file]: 'h1' },
    _fileFacts: {
      [file]: {
        definitions: [{ id: `function:${file}:login`, name: 'login', type: 'function', file, line: 1, endLine: 1 }],
        imports: [{ specifier: `https://user:${CRED}@host/mod.js`, python: false }],
        js: { imports: [], reexports: [{ source: `https://user:${CRED}@host/re.js`, items: '*', line: 2 }], callSites: [], jsxCalls: [], exports: {}, classes: [], cjsSurface: false },
        errors: [],
      },
    },
  };
  store.save('WORKTREE', graph);
  const db = new DatabaseSync(databasePath(root));
  const raw = db.prepare("SELECT graph_json FROM snapshots WHERE revision='WORKTREE'").get().graph_json;
  db.close();
  assert.equal(raw.includes(CRED), false, 'persisted graph_json has no credential');
  assert.ok(raw.includes('Basic Auth/login.js'), 'persisted graph_json keeps the raw path identifier');
  const loaded = store.load('WORKTREE');
  assert.equal(loaded._fileFacts[file].definitions[0].file, file, 'loaded path identifier intact');
  assert.equal(loaded._fileFacts[file].imports[0].specifier, 'https://host/mod.js');
  assert.equal(loaded._fileFacts[file].js.reexports[0].source, 'https://host/re.js');
  assert.equal(JSON.stringify(loaded).includes(CRED), false);
  store.close();
});

test('J-1: structural preview still redacts credential specifiers (production point retained)', async () => {
  let preview;
  await analyze({ 'lib.js': `import x from 'https://user:${CRED}@host/mod.js'; export function f(){return x;}` },
    null, (g) => { preview = g; }, { analysisMode: 'structural' });
  assert.ok(preview, 'preview emitted');
  assert.equal(JSON.stringify(preview._fileFacts ?? {}).includes(CRED), false, 'preview facts carry no credential');
  assert.equal(preview._fileFacts['lib.js'].imports[0].specifier, 'https://host/mod.js');
});

test('J-1: sanitizeSpecifier strips protocol-relative userinfo and keeps legitimate specifiers', () => {
  assert.equal(sanitizeSpecifier('//user:pass@host/mod.js'), '//host/mod.js');
  assert.equal(sanitizeSpecifier('//user@host/mod.js'), '//host/mod.js');
  assert.equal(sanitizeSpecifier('//host/mod.js'), '//host/mod.js', 'clean protocol-relative preserved');
  assert.equal(sanitizeSpecifier(`https://user:${CRED}@host/mod.js`), 'https://host/mod.js');
  assert.equal(sanitizeSpecifier('https://host/mod.js?api_key=SECRET'), 'https://host/mod.js?api_key=[REDACTED]');
  // Header-style specifier (keyword leads) is still redacted; mid-string path keywords are not.
  assert.equal(sanitizeSpecifier('Bearer abcdef123456789'), 'Bearer [REDACTED]');
  for (const clean of ['./Basic Setup.js', 'src/Basic Auth/login.js', './x.js', 'react', '@scope/pkg', 'node:fs', 'https://host/mod.js', '../y.ts']) {
    assert.equal(sanitizeSpecifier(clean), clean, `legitimate specifier byte-identical: ${clean}`);
  }
  // Idempotent.
  for (const s of ['//user:pass@host/mod.js', `https://user:${CRED}@host/mod.js?token=abc`, './Basic Setup.js']) {
    assert.equal(sanitizeSpecifier(sanitizeSpecifier(s)), sanitizeSpecifier(s));
  }
});

test('J-1: sanitizeGraph remains idempotent and DAG-safe with auth-header paths in facts', () => {
  const shared = { source: `https://user:${CRED}@host/mod.js`, items: '*', line: 3 };
  const graph = {
    nodes: [], edges: [], files: { 'src/Basic Auth/login.js': 'h' },
    _fileFacts: {
      'src/Basic Auth/login.js': {
        definitions: [{ id: 'function:src/Basic Auth/login.js:login', file: 'src/Basic Auth/login.js', name: 'login' }],
        js: { reexports: [shared, shared] },
      },
    },
  };
  sanitizeGraph(graph);
  const once = JSON.stringify(graph);
  sanitizeGraph(graph);
  assert.equal(JSON.stringify(graph), once, 'idempotent');
  const ff = graph._fileFacts['src/Basic Auth/login.js'];
  assert.equal(ff.definitions[0].file, 'src/Basic Auth/login.js', 'identifier untouched');
  assert.equal(ff.js.reexports[0], ff.js.reexports[1], 'shared reference identity preserved');
  assert.equal(ff.js.reexports[0].source, 'https://host/mod.js');
});