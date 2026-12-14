import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { analyzePython } from '../src/python.mjs';

// Cycle-D regression suite: four verified HIGH-severity analyzer defects.
//   D-AN-01  Python class scope leaked into method scope (wrong/fabricated calls).
//   D-HT-01  Vite proxy `rewrite` with an escaped-slash regex (or string form) was
//            never parsed, dropping frontend->backend request edges.
//   D-AN-02  Unaliased dotted Python imports (import pkg.mod; pkg.mod.fn()) were
//            silently unresolved, and a phantom unresolved survived semantic resolution.
//   D-AS-01  Celery task resolution used a global last-wins name map, fabricating a
//            cross-application enqueues edge on a name collision.
// Each fix keeps its control working and adds negative probes against fabrication.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const FULL = { analysisMode: 'full' };
const MODES = [STRUCTURAL, AUTO];

const calls = (g) => g.edges.filter((e) => e.label === 'calls').map((e) => `${e.source} -> ${e.target}`);
const callEdges = (g) => g.edges.filter((e) => e.label === 'calls');
const requests = (g) => g.edges.filter((e) => e.label === 'requests').map((e) => `${e.source} -> ${e.target}`);
const requestEdges = (g) => g.edges.filter((e) => e.label === 'requests');
const enqueues = (g) => g.edges.filter((e) => e.label === 'enqueues').map((e) => `${e.source} -> ${e.target}`);
const callUnresolved = (g) => (g.unresolved ?? []).filter((u) => u.kind === 'call');
const httpRequestUnresolved = (g) => (g.unresolved ?? []).filter((u) => u.kind === 'http-request');

function stripEphemeral(graph) {
  return {
    nodes: [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...graph.edges].sort((a, b) =>
      a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.label.localeCompare(b.label)),
    unresolved: [...(graph.unresolved ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
}

// ---------------------------------------------------------------------------
// D-AN-01: bare names inside a method skip class scopes (enclosing FUNCTION scopes
// then module). self.attr/cls.attr still resolve through the class.
// ---------------------------------------------------------------------------

const an01Repro1 = {
  'app.py': 'def save():\n    return 1\n\nclass Repo:\n    def save(self):\n        return 2\n\n    def run(self):\n        return save()\n',
};

for (const mode of MODES) {
  test(`D-AN-01 repro1: method bare name resolves to module function, not the same-named method (${mode.analysisMode})`, async () => {
    const g = await analyze(an01Repro1, null, null, mode);
    assert.ok(calls(g).includes('function:app.py:Repo.run -> function:app.py:save'),
      `expected Repo.run -> module save: ${calls(g).join(', ')}`);
    assert.ok(!calls(g).includes('function:app.py:Repo.run -> function:app.py:Repo.save'),
      `fabricated Repo.run -> Repo.save edge: ${calls(g).join(', ')}`);
  });
}

const an01Repro2 = {
  'a.py': 'class A:\n    def helper(self):\n        return 1\n\n    def m(self):\n        return helper()\n',
};

for (const mode of MODES) {
  test(`D-AN-01 repro2: bare method name with no module binding fabricates no edge (${mode.analysisMode})`, async () => {
    const g = await analyze(an01Repro2, null, null, mode);
    assert.ok(!calls(g).includes('function:a.py:A.m -> function:a.py:A.helper'),
      `fabricated A.m -> A.helper edge (runtime NameError): ${calls(g).join(', ')}`);
  });
}

const an01Repro3 = {
  'helpers.py': 'def save():\n    return 1\n',
  'a.py': 'class A:\n    from helpers import save\n\n    def m(self):\n        return save()\n',
};

for (const mode of MODES) {
  test(`D-AN-01 repro3: class-body import does not leak into method scope (${mode.analysisMode})`, async () => {
    const g = await analyze(an01Repro3, null, null, mode);
    assert.ok(!calls(g).includes('function:a.py:A.m -> function:helpers.py:save'),
      `fabricated cross-file A.m -> helpers.save edge: ${calls(g).join(', ')}`);
  });
}

test('D-AN-01 control: self.method() still resolves through the class (structural)', async () => {
  const g = await analyze({
    'app.py': 'class Repo:\n    def save(self):\n        return 2\n\n    def run(self):\n        return self.save()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:app.py:Repo.run -> function:app.py:Repo.save'),
    `expected self.save() to resolve: ${calls(g).join(', ')}`);
});

test('D-AN-01 control: nested function closure resolves the enclosing FUNCTION scope (structural)', async () => {
  const g = await analyze({
    'app.py': 'def outer():\n    def save():\n        return 1\n\n    def inner():\n        return save()\n    return inner()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:app.py:outer.inner -> function:app.py:outer.save'),
    `expected closure inner -> outer.save: ${calls(g).join(', ')}`);
});

test('D-AN-01 control: class-body code still sees its own class scope (structural)', async () => {
  const g = await analyze({
    'app.py': 'class A:\n    def helper(self):\n        return 1\n    value = helper()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('class:app.py:A -> function:app.py:A.helper'),
    `expected class-body helper() call to resolve: ${calls(g).join(', ')}`);
});

test('D-AN-01 negative: a nested class name is not visible bare from a sibling method (structural)', async () => {
  const g = await analyze({
    'app.py': 'class A:\n    class B:\n        def m(self):\n            return 1\n\n    def run(self):\n        return B()\n',
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).includes('function:app.py:A.run -> class:app.py:A.B'),
    `fabricated A.run -> nested class B (runtime NameError): ${calls(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// D-HT-01: Vite proxy rewrite parsing (escaped-slash regex + string form).
// ---------------------------------------------------------------------------

const viteBackend = {
  'api/package.json': JSON.stringify({ name: 'api', dependencies: { express: '^4.0.0' } }),
  'api/server.js': "const express = require('express'); const app = express(); app.get('/users', function listUsers(req,res){ res.json([]); }); app.listen(5000);",
};
const viteClient = {
  'web/package.json': JSON.stringify({ name: 'web', dependencies: { vite: '^5.0.0' } }),
  'web/src/client.ts': "export async function loadUsers() { const res = await fetch('/api/users'); return res.json(); }",
};
const EXPECTED_REQUEST = 'function:web/src/client.ts:loadUsers -> route:api/server.js:GET:%2Fusers';

const viteEscaped = {
  ...viteBackend,
  ...viteClient,
  'web/vite.config.ts': String.raw`export default { server: { proxy: { '/api': { target: 'http://localhost:5000', rewrite: (path) => path.replace(/^\/api/, '') } } } };`,
};

for (const mode of MODES) {
  test(`D-HT-01: escaped-slash rewrite regex strips the prefix and resolves the request (${mode.analysisMode})`, async () => {
    const g = await analyze(viteEscaped, null, null, mode);
    assert.ok(requests(g).includes(EXPECTED_REQUEST),
      `expected RESOLVED request loadUsers -> GET /users: ${requests(g).join(', ')}`);
    const edge = requestEdges(g).find((e) => e.source === 'function:web/src/client.ts:loadUsers' && e.target === 'route:api/server.js:GET:%2Fusers');
    assert.equal(edge.provenance, 'RESOLVED');
    assert.equal(httpRequestUnresolved(g).length, 0,
      `http-request should be resolved: ${JSON.stringify(httpRequestUnresolved(g))}`);
  });
}

const viteStringForm = {
  ...viteBackend,
  ...viteClient,
  'web/vite.config.ts': String.raw`export default { server: { proxy: { '/api': { target: 'http://localhost:5000', rewrite: (path) => path.replace('/api', '') } } } };`,
};

test('D-HT-01: string-form rewrite .replace(\'/api\', \'\') resolves the request (structural)', async () => {
  const g = await analyze(viteStringForm, null, null, STRUCTURAL);
  assert.ok(requests(g).includes(EXPECTED_REQUEST),
    `expected string-form rewrite to resolve: ${requests(g).join(', ')}`);
});

test('D-HT-01 control: no rewrite + backend /api/users resolves (structural)', async () => {
  const g = await analyze({
    'api/package.json': JSON.stringify({ name: 'api', dependencies: { express: '^4.0.0' } }),
    'api/server.js': "const express = require('express'); const app = express(); app.get('/api/users', function listUsers(req,res){ res.json([]); }); app.listen(5000);",
    ...viteClient,
    'web/vite.config.ts': String.raw`export default { server: { proxy: { '/api': { target: 'http://localhost:5000' } } } };`,
  }, null, null, STRUCTURAL);
  assert.ok(requests(g).includes('function:web/src/client.ts:loadUsers -> route:api/server.js:GET:%2Fapi%2Fusers'),
    `expected no-rewrite control to resolve: ${requests(g).join(', ')}`);
});

test('D-HT-01 control: unescaped rewrite regex /api/ resolves (structural)', async () => {
  const g = await analyze({
    ...viteBackend,
    ...viteClient,
    'web/vite.config.ts': String.raw`export default { server: { proxy: { '/api': { target: 'http://localhost:5000', rewrite: (path) => path.replace(/api/, '') } } } };`,
  }, null, null, STRUCTURAL);
  assert.ok(requests(g).includes(EXPECTED_REQUEST),
    `expected unescaped-regex control to resolve: ${requests(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// D-AN-02: unaliased dotted imports resolve, with no phantom unresolved.
// ---------------------------------------------------------------------------

const an02Files = {
  'pkg/__init__.py': '',
  'pkg/mod.py': 'def fn():\n    return 1\n',
  'main.py': 'import pkg.mod\n\ndef run():\n    return pkg.mod.fn()\n',
};
const AN02_EDGE = 'function:main.py:run -> function:pkg/mod.py:fn';

test('D-AN-02: unaliased dotted import resolves structurally (no silent miss)', async () => {
  const g = await analyze(an02Files, null, null, STRUCTURAL);
  assert.ok(calls(g).includes(AN02_EDGE), `expected run -> pkg/mod.py:fn: ${calls(g).join(', ')}`);
  const edge = callEdges(g).find((e) => e.source === 'function:main.py:run' && e.target === 'function:pkg/mod.py:fn');
  assert.equal(edge.provenance, 'EXTRACTED');
});

for (const mode of [AUTO, FULL]) {
  test(`D-AN-02: semantic resolution leaves no phantom unresolved at the call site (${mode.analysisMode})`, async () => {
    const g = await analyze(an02Files, null, null, mode);
    assert.ok(calls(g).includes(AN02_EDGE), `expected resolved run -> fn: ${calls(g).join(', ')}`);
    const phantom = callUnresolved(g).filter((u) => u.from === 'function:main.py:run' && u.name === 'pkg.mod.fn');
    assert.equal(phantom.length, 0, `phantom unresolved survived: ${JSON.stringify(phantom)}`);
  });
}

test('D-AN-02: standalone semantic helper resolves the dotted import without pyright phantom', async () => {
  const sem = await analyzePython(an02Files, { mode: 'auto' });
  assert.equal(sem.pythonStatus, 'active');
  const semCalls = sem.edges.filter((e) => e.label === 'calls').map((e) => `${e.source} -> ${e.target}`);
  assert.ok(semCalls.includes(AN02_EDGE), `expected semantic run -> fn: ${semCalls.join(', ')}`);
  const phantom = (sem.unresolved ?? []).filter((u) => u.kind === 'call' && u.from === 'function:main.py:run' && u.name === 'pkg.mod.fn');
  assert.equal(phantom.length, 0, `phantom unresolved: ${JSON.stringify(phantom)}`);
});

test('D-AN-02 control: aliased dotted import still resolves (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/mod.py': 'def fn():\n    return 1\n',
    'main.py': 'import pkg.mod as pm\n\ndef run():\n    return pm.fn()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes(AN02_EDGE), `expected aliased control to resolve: ${calls(g).join(', ')}`);
});

test('D-AN-02: deeper unaliased dotted import a.b.c.fn resolves (structural)', async () => {
  const g = await analyze({
    'a/__init__.py': '',
    'a/b/__init__.py': '',
    'a/b/c.py': 'def fn():\n    return 1\n',
    'main.py': 'import a.b.c\n\ndef run():\n    return a.b.c.fn()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.py:run -> function:a/b/c.py:fn'),
    `expected deep dotted import to resolve: ${calls(g).join(', ')}`);
});

test('D-AN-02: namespace package (no __init__) dotted import resolves (structural)', async () => {
  const g = await analyze({
    'pkg/mod.py': 'def fn():\n    return 1\n',
    'main.py': 'import pkg.mod\n\ndef run():\n    return pkg.mod.fn()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes(AN02_EDGE),
    `expected namespace-package dotted import to resolve: ${calls(g).join(', ')}`);
});

test('D-AN-02 negative: a missing leaf symbol fabricates no edge (structural)', async () => {
  const g = await analyze({
    'pkg/__init__.py': '',
    'pkg/mod.py': 'def other():\n    return 1\n',
    'main.py': 'import pkg.mod\n\ndef run():\n    return pkg.mod.fn()\n',
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).includes('function:main.py:run -> function:pkg/mod.py:other'),
    `fabricated edge to a different symbol: ${calls(g).join(', ')}`);
  assert.equal(callEdges(g).filter((e) => e.source === 'function:main.py:run').length, 0,
    `no call edge should be fabricated: ${calls(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// D-AS-01: Celery tasks resolve through the caller's import / application scope.
// ---------------------------------------------------------------------------

const celeryTask = (app) => `from celery import Celery\napp = Celery("${app}")\n\n@app.task\ndef send_email():\n    return "${app}"\n`;
const as01Files = {
  'appa/package.json': JSON.stringify({ name: 'appa' }),
  'appa/tasks.py': celeryTask('appa'),
  'appa/caller.py': 'from tasks import send_email\n\ndef run():\n    return send_email.delay()\n',
  'appb/package.json': JSON.stringify({ name: 'appb' }),
  'appb/tasks.py': celeryTask('appb'),
};
const AS01_EDGE = 'function:appa/caller.py:run -> job:celery:appa/tasks.py:send_email';
const AS01_WRONG = 'function:appa/caller.py:run -> job:celery:appb/tasks.py:send_email';

for (const mode of MODES) {
  test(`D-AS-01: name collision resolves to the caller's own application task (${mode.analysisMode})`, async () => {
    const g = await analyze(as01Files, null, null, mode);
    assert.ok(enqueues(g).includes(AS01_EDGE), `expected appa task: ${enqueues(g).join(', ')}`);
    assert.ok(!enqueues(g).includes(AS01_WRONG), `fabricated cross-app enqueues: ${enqueues(g).join(', ')}`);
  });
}

test('D-AS-01 control: removing the other application keeps the correct edge (structural)', async () => {
  const { 'appb/package.json': _p, 'appb/tasks.py': _t, ...onlyAppa } = as01Files;
  void _p; void _t;
  const g = await analyze(onlyAppa, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes(AS01_EDGE), `expected appa edge: ${enqueues(g).join(', ')}`);
});

test('D-AS-01 control: the other application caller resolves to its own task (structural)', async () => {
  const g = await analyze({
    ...as01Files,
    'appb/caller.py': 'from tasks import send_email\n\ndef run():\n    return send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:appb/caller.py:run -> job:celery:appb/tasks.py:send_email'),
    `expected appb caller -> appb task: ${enqueues(g).join(', ')}`);
  assert.ok(enqueues(g).includes(AS01_EDGE), `appa caller still -> appa task: ${enqueues(g).join(', ')}`);
});

test('D-AS-01: aliased task import resolves through the binding (structural)', async () => {
  const g = await analyze({
    'appa/package.json': JSON.stringify({ name: 'appa' }),
    'appa/tasks.py': celeryTask('appa'),
    'appa/caller.py': 'from tasks import send_email as mail\n\ndef run():\n    return mail.delay()\n',
    'appb/package.json': JSON.stringify({ name: 'appb' }),
    'appb/tasks.py': celeryTask('appb'),
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes(AS01_EDGE), `expected aliased import to resolve to appa: ${enqueues(g).join(', ')}`);
  assert.ok(!enqueues(g).includes(AS01_WRONG), `fabricated cross-app edge: ${enqueues(g).join(', ')}`);
});

test('D-AS-01 negative: an unimported bare name in appa never reaches appb task (structural)', async () => {
  const g = await analyze({
    'appa/package.json': JSON.stringify({ name: 'appa' }),
    'appa/caller.py': 'def run():\n    return send_email.delay()\n',
    'appb/package.json': JSON.stringify({ name: 'appb' }),
    'appb/tasks.py': celeryTask('appb'),
  }, null, null, STRUCTURAL);
  assert.ok(!enqueues(g).includes('function:appa/caller.py:run -> job:celery:appb/tasks.py:send_email'),
    `fabricated cross-app edge on an unimported name: ${enqueues(g).join(', ')}`);
});

test('D-AS-01 control: same-file task .delay resolves (structural)', async () => {
  const g = await analyze({
    'tasks.py': 'from celery import Celery\napp = Celery("x")\n\n@app.task\ndef send_email():\n    return 1\n\ndef run():\n    return send_email.delay()\n',
  }, null, null, STRUCTURAL);
  assert.ok(enqueues(g).includes('function:tasks.py:run -> job:celery:tasks.py:send_email'),
    `expected same-file task to resolve: ${enqueues(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// Determinism: fresh == incremental for the touched resolution paths.
// ---------------------------------------------------------------------------

test('D-AN-01/D-AN-02 determinism: incremental analyze matches a clean rebuild (auto)', async () => {
  const files = { ...an01Repro1, ...an02Files };
  const g1 = await analyze(files, null, null, AUTO);
  const inc = await analyze(files, g1, null, AUTO);
  const clean = await analyze(files, null, null, AUTO);
  assert.deepEqual(stripEphemeral(inc), stripEphemeral(clean));
});

test('D-HT-01 determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const g1 = await analyze(viteEscaped, null, null, STRUCTURAL);
  const inc = await analyze(viteEscaped, g1, null, STRUCTURAL);
  const clean = await analyze(viteEscaped, null, null, STRUCTURAL);
  assert.deepEqual(stripEphemeral(inc), stripEphemeral(clean));
});

test('D-AS-01 determinism: incremental analyze matches a clean rebuild (structural)', async () => {
  const g1 = await analyze(as01Files, null, null, STRUCTURAL);
  const inc = await analyze(as01Files, g1, null, STRUCTURAL);
  const clean = await analyze(as01Files, null, null, STRUCTURAL);
  assert.deepEqual(stripEphemeral(inc), stripEphemeral(clean));
});