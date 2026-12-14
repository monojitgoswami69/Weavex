import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { analyzePython } from '../src/python.mjs';

// Cycle-B regression suite: verified HIGH-severity analyzer defects F1–F5 plus
// the package-vs-module precedence hardening. Each fix keeps its control working.

const STRUCTURAL = { analysisMode: 'structural' };
const AUTO = { analysisMode: 'auto' };
const calls = (g) => g.edges.filter((e) => e.label === 'calls').map((e) => `${e.source} -> ${e.target}`);
const callEdges = (g) => g.edges.filter((e) => e.label === 'calls');
const requests = (g) => g.edges.filter((e) => e.label === 'requests').map((e) => `${e.source} -> ${e.target}`);

// ---------------------------------------------------------------------------
// F1: a function-scoped import must not overwrite the module-level binding in
// the Python semantic helper (flat per-file import dict fabricated g -> b.foo).
// ---------------------------------------------------------------------------

const f1Files = {
  'a.py': 'def foo():\n    return "a"\n',
  'b.py': 'def foo():\n    return "b"\n',
  'main.py': 'from a import foo\n\ndef f():\n    from b import foo\n    foo()\n\ndef g():\n    foo()\n',
};

test('F1: scoped import does not leak into module-level call resolution (auto)', async () => {
  const g = await analyze(f1Files, null, null, AUTO);
  assert.ok(calls(g).includes('function:main.py:g -> function:a.py:foo'),
    `expected g -> a.foo: ${calls(g).join(', ')}`);
  assert.ok(!calls(g).includes('function:main.py:g -> function:b.py:foo'),
    `fabricated g -> b.foo edge: ${calls(g).join(', ')}`);
  // The function-scoped call itself still resolves to b.foo (structural binding).
  assert.ok(calls(g).includes('function:main.py:f -> function:b.py:foo'),
    `expected f -> b.foo: ${calls(g).join(', ')}`);
  const resolved = callEdges(g).find((e) => e.source === 'function:main.py:g' && e.target === 'function:a.py:foo');
  assert.equal(resolved.provenance, 'RESOLVED');
});

test('F1 control: structural mode keeps the same scope-aware edges', async () => {
  const g = await analyze(f1Files, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.py:g -> function:a.py:foo'));
  assert.ok(calls(g).includes('function:main.py:f -> function:b.py:foo'));
  assert.ok(!calls(g).includes('function:main.py:g -> function:b.py:foo'),
    `fabricated g -> b.foo edge: ${calls(g).join(', ')}`);
});

test('F1: semantic helper alone resolves the module binding, not the scoped one', async () => {
  const sem = await analyzePython(f1Files);
  assert.equal(sem.pythonStatus, 'active');
  const semCalls = sem.edges.filter((e) => e.label === 'calls').map((e) => `${e.source} -> ${e.target}`);
  assert.ok(semCalls.includes('function:main.py:g -> function:a.py:foo'),
    `expected semantic g -> a.foo: ${semCalls.join(', ')}`);
  assert.ok(!semCalls.includes('function:main.py:g -> function:b.py:foo'),
    `fabricated semantic g -> b.foo: ${semCalls.join(', ')}`);
});

test('F1: module-qualified call uses the scope-active import (auto)', async () => {
  const g = await analyze({
    'a.py': 'def foo():\n    return "a"\n',
    'b.py': 'def foo():\n    return "b"\n',
    'main.py': 'import a\n\ndef f():\n    import b as a\n    a.foo()\n\ndef g():\n    a.foo()\n',
  }, null, null, AUTO);
  assert.ok(calls(g).includes('function:main.py:g -> function:a.py:foo'),
    `expected g -> a.foo: ${calls(g).join(', ')}`);
  assert.ok(!calls(g).includes('function:main.py:g -> function:b.py:foo'),
    `fabricated g -> b.foo edge: ${calls(g).join(', ')}`);
  assert.ok(calls(g).includes('function:main.py:f -> function:b.py:foo'),
    `expected f -> b.foo: ${calls(g).join(', ')}`);
});

test('F1 hardening: a parameter shadowing an import never fabricates a call', async () => {
  const files = {
    'a.py': 'def foo():\n    return 1\n',
    'main.py': 'import a\n\ndef f(a):\n    a.foo()\n',
  };
  for (const mode of [STRUCTURAL, AUTO]) {
    const g = await analyze(files, null, null, mode);
    assert.ok(!calls(g).includes('function:main.py:f -> function:a.py:foo'),
      `fabricated parameter-shadowed edge (${mode.analysisMode}): ${calls(g).join(', ')}`);
  }
});

test('F1 hardening control: unshadowed module-qualified call still resolves', async () => {
  const g = await analyze({
    'a.py': 'def foo():\n    return 1\n',
    'main.py': 'import a\n\ndef f():\n    a.foo()\n',
  }, null, null, AUTO);
  assert.ok(calls(g).includes('function:main.py:f -> function:a.py:foo'));
});

// ---------------------------------------------------------------------------
// F2: CJS object-literal FUNCTION exports must record an export surface and a
// real function symbol so consumer calls resolve in every mode.
// ---------------------------------------------------------------------------

const f2Files = {
  'lib.cjs': 'module.exports = { foo: function () { return 1; } };\n',
  'main.cjs': "const { foo } = require('./lib.cjs');\nconst lib = require('./lib.cjs');\nfunction main() { foo(); lib.foo(); }\n",
};

test('F2: object-literal function export resolves destructured and namespace calls (structural)', async () => {
  const g = await analyze(f2Files, null, null, STRUCTURAL);
  assert.ok(g.nodes.some((n) => n.id === 'function:lib.cjs:foo' && n.type === 'function'),
    'inline exported function must exist as a symbol');
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:foo'),
    `expected main -> lib.foo: ${calls(g).join(', ')}`);
});

test('F2: object-literal function export resolves in auto mode', async () => {
  const g = await analyze(f2Files, null, null, AUTO);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:foo'),
    `expected main -> lib.foo: ${calls(g).join(', ')}`);
  const edge = callEdges(g).find((e) => e.source === 'function:main.cjs:main' && e.target === 'function:lib.cjs:foo');
  assert.equal(edge.provenance, 'RESOLVED');
});

test('F2: arrow-function values and multi-line export objects resolve (structural)', async () => {
  const g = await analyze({
    'lib.cjs': 'module.exports = {\n  foo: () => 1,\n  bar: function () { return 2; },\n};\n',
    'main.cjs': "const { foo, bar } = require('./lib.cjs');\nconst lib = require('./lib.cjs');\nfunction main() { foo(); bar(); lib.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:foo'),
    `expected main -> foo: ${calls(g).join(', ')}`);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:bar'),
    `expected main -> bar: ${calls(g).join(', ')}`);
});

test('F2 control: shorthand object export of a top-level function still resolves', async () => {
  const g = await analyze({
    'lib.cjs': 'function foo() { return 1; }\nmodule.exports = { foo };\n',
    'main.cjs': "const { foo } = require('./lib.cjs');\nfunction main() { foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:foo'),
    `expected main -> foo: ${calls(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// F3: same-named classes in different scopes must not share a method table;
// self.g() on a class without g stays unresolved.
// ---------------------------------------------------------------------------

const f3Files = {
  'm.py': 'class A:\n    def f(self):\n        self.g()\n\ndef outer():\n    class A:\n        def g(self):\n            pass\n',
};

test('F3: self.g() does not resolve to a same-named class in another scope (structural)', async () => {
  const g = await analyze(f3Files, null, null, STRUCTURAL);
  assert.ok(!calls(g).includes('function:m.py:A.f -> function:m.py:outer.A.g'),
    `fabricated cross-scope method edge: ${calls(g).join(', ')}`);
});

test('F3: self.g() does not resolve to a same-named class in another scope (auto)', async () => {
  const g = await analyze(f3Files, null, null, AUTO);
  assert.ok(!calls(g).includes('function:m.py:A.f -> function:m.py:outer.A.g'),
    `fabricated cross-scope method edge: ${calls(g).join(', ')}`);
  assert.ok(g.unresolved.some((u) => u.kind === 'call' && u.name === 'self.g' && u.from === 'function:m.py:A.f'),
    'the unresolvable self.g() call must stay reported as unresolved');
});

test('F3 control: genuine self.g() within the same class still resolves', async () => {
  const files = {
    'm.py': 'class A:\n    def f(self):\n        self.g()\n    def g(self):\n        pass\n',
  };
  for (const mode of [STRUCTURAL, AUTO]) {
    const g = await analyze(files, null, null, mode);
    assert.ok(calls(g).includes('function:m.py:A.f -> function:m.py:A.g'),
      `expected A.f -> A.g (${mode.analysisMode}): ${calls(g).join(', ')}`);
  }
});

test('F3 control: nested class self.g() resolves within its own qualified scope', async () => {
  const files = {
    'm.py': 'def outer():\n    class A:\n        def f(self):\n            self.g()\n        def g(self):\n            pass\n',
  };
  for (const mode of [STRUCTURAL, AUTO]) {
    const g = await analyze(files, null, null, mode);
    assert.ok(calls(g).includes('function:m.py:outer.A.f -> function:m.py:outer.A.g'),
      `expected outer.A.f -> outer.A.g (${mode.analysisMode}): ${calls(g).join(', ')}`);
  }
});

// ---------------------------------------------------------------------------
// F4: structural-mode CJS/ESM export-surface resolution gaps.
// ---------------------------------------------------------------------------

test('F4a: exports.foo = function(){} resolves lib.foo() in structural mode', async () => {
  const g = await analyze({
    'lib.cjs': 'exports.foo = function () {};\n',
    'main.cjs': "const lib = require('./lib.cjs');\nfunction main() { lib.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:exports.foo'),
    `expected main -> exports.foo: ${calls(g).join(', ')}`);
});

test('F4a: exports.foo = arrow resolves in structural mode', async () => {
  const g = await analyze({
    'lib.cjs': 'exports.foo = () => {};\n',
    'main.cjs': "const lib = require('./lib.cjs');\nfunction main() { lib.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:exports.foo'),
    `expected main -> exports.foo: ${calls(g).join(', ')}`);
});

test('F4b: module.exports = function impl(){} resolves lib() in structural mode', async () => {
  const g = await analyze({
    'lib.cjs': 'module.exports = function impl() {};\n',
    'main.cjs': "const lib = require('./lib.cjs');\nfunction main() { lib(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:module.exports'),
    `expected main -> module.exports: ${calls(g).join(', ')}`);
});

test('F4b: anonymous module.exports function resolves via require and via ESM default import', async () => {
  const g = await analyze({
    'lib.cjs': 'module.exports = function () {};\n',
    'main.cjs': "const lib = require('./lib.cjs');\nfunction main() { lib(); }\n",
    'use.ts': "import lib from './lib.cjs';\nexport function use() { lib(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.cjs:main -> function:lib.cjs:module.exports'),
    `expected main -> module.exports: ${calls(g).join(', ')}`);
  assert.ok(calls(g).includes('function:use.ts:use -> function:lib.cjs:module.exports'),
    `expected use -> module.exports: ${calls(g).join(', ')}`);
});

test('F4c: default import of a CJS module resolves member calls in structural mode', async () => {
  const g = await analyze({
    'lib.cjs': 'exports.foo = function () {};\n',
    'use.ts': "import lib from './lib.cjs';\nexport function use() { lib.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:use.ts:use -> function:lib.cjs:exports.foo'),
    `expected use -> exports.foo: ${calls(g).join(', ')}`);
});

test('F4d: export * as ns barrel + named import member call resolves in structural mode', async () => {
  const g = await analyze({
    'impl.ts': 'export function foo() {}\n',
    'barrel.ts': "export * as ns from './impl';\n",
    'use.ts': "import { ns } from './barrel';\nexport function use() { ns.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:use.ts:use -> function:impl.ts:foo'),
    `expected use -> impl.foo: ${calls(g).join(', ')}`);
});

test('F4 control: auto mode still resolves the export-surface cases', async () => {
  const g = await analyze({
    'lib.cjs': 'exports.foo = function () {};\n',
    'main.cjs': "const lib = require('./lib.cjs');\nfunction main() { lib.foo(); }\n",
  }, null, null, AUTO);
  assert.ok(calls(g).some((e) => e.startsWith('function:main.cjs:main -> function:lib.cjs:')),
    `expected auto-mode cross-file call: ${calls(g).join(', ')}`);
});

test('F4 negative: member call on a named import of a plain object stays unresolved', async () => {
  const g = await analyze({
    'x.ts': 'export const obj = { foo: 1 };\n',
    'use.ts': "import { obj } from './x';\nexport function use() { obj.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).some((e) => e.startsWith('function:use.ts:use -> function:x.ts:')),
    `fabricated member edge on unknown object shape: ${calls(g).join(', ')}`);
});

test('F4 negative: ESM default import member does not borrow named exports', async () => {
  const g = await analyze({
    'esm.ts': 'export default function main() {}\nexport function foo() {}\n',
    'use.ts': "import lib from './esm';\nexport function use() { lib.foo(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).includes('function:use.ts:use -> function:esm.ts:foo'),
    `fabricated default-import member edge: ${calls(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// F5: requests.request / session.request generic client API must trace routes;
// the HTTP method is the FIRST argument, the url the SECOND.
// ---------------------------------------------------------------------------

const f5Service = {
  'svc/main.py': "from fastapi import FastAPI\napp = FastAPI()\n\n@app.get('/users')\ndef list_users():\n    return []\n",
};
const F5_ROUTE_EDGE = 'function:caller.py:fetch_users -> route:svc/main.py:GET:%2Fusers';

test('F5: requests.request(method, url) traces the route (auto)', async () => {
  const g = await analyze({
    ...f5Service,
    'caller.py': "import requests\n\ndef fetch_users():\n    return requests.request('GET', '/users')\n",
  }, null, null, AUTO);
  assert.ok(requests(g).includes(F5_ROUTE_EDGE),
    `expected requests edge: ${requests(g).join(', ')}`);
});

test('F5: session.request(method, url) traces the route (auto)', async () => {
  const g = await analyze({
    ...f5Service,
    'caller.py': "import requests\n\ndef fetch_users():\n    session = requests.Session()\n    return session.request('GET', '/users')\n",
  }, null, null, AUTO);
  assert.ok(requests(g).includes(F5_ROUTE_EDGE),
    `expected requests edge: ${requests(g).join(', ')}`);
});

test('F5: requests.request traces the route in structural mode too', async () => {
  const g = await analyze({
    ...f5Service,
    'caller.py': "import requests\n\ndef fetch_users():\n    return requests.request('GET', '/users')\n",
  }, null, null, STRUCTURAL);
  assert.ok(requests(g).includes(F5_ROUTE_EDGE),
    `expected requests edge: ${requests(g).join(', ')}`);
});

test('F5 control: requests.get still traces the route', async () => {
  const g = await analyze({
    ...f5Service,
    'caller.py': "import requests\n\ndef fetch_users():\n    return requests.get('/users')\n",
  }, null, null, AUTO);
  assert.ok(requests(g).includes(F5_ROUTE_EDGE),
    `expected requests edge: ${requests(g).join(', ')}`);
});

test('F5 negative: a non-HTTP-method first argument is not traced', async () => {
  const g = await analyze({
    ...f5Service,
    'caller.py': "import requests\n\ndef fetch_users():\n    return requests.request('FETCH', '/users')\n",
  }, null, null, AUTO);
  assert.ok(!requests(g).includes(F5_ROUTE_EDGE),
    `fabricated route trace for non-HTTP method: ${requests(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// MED: with both pkg.py and pkg/__init__.py, CPython imports the package;
// Weavex must prefer pkg/__init__.py (FileFinder order).
// ---------------------------------------------------------------------------

const pkgFiles = {
  'pkg.py': 'def fn():\n    return "module"\n',
  'pkg/__init__.py': 'def fn():\n    return "package"\n',
  'main.py': 'import pkg\n\ndef run():\n    pkg.fn()\n',
};

test('MED: package __init__ wins over a same-named module (structural)', async () => {
  const g = await analyze(pkgFiles, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:main.py:run -> function:pkg/__init__.py:fn'),
    `expected package resolution: ${calls(g).join(', ')}`);
  assert.ok(!calls(g).includes('function:main.py:run -> function:pkg.py:fn'),
    `module must not win over package: ${calls(g).join(', ')}`);
  assert.ok(g.edges.some((e) => e.label === 'imports' && e.source === 'file:main.py' && e.target === 'file:pkg/__init__.py'),
    'import edge must target the package initializer');
});

test('MED: package __init__ wins over a same-named module (auto)', async () => {
  const g = await analyze(pkgFiles, null, null, AUTO);
  assert.ok(calls(g).includes('function:main.py:run -> function:pkg/__init__.py:fn'),
    `expected package resolution: ${calls(g).join(', ')}`);
  assert.ok(!calls(g).includes('function:main.py:run -> function:pkg.py:fn'),
    `module must not win over package: ${calls(g).join(', ')}`);
});

test('MED control: a lone module beside no package still resolves', async () => {
  const g = await analyze({
    'pkg.py': 'def fn():\n    return "module"\n',
    'main.py': 'import pkg\n\ndef run():\n    pkg.fn()\n',
  }, null, null, AUTO);
  assert.ok(calls(g).includes('function:main.py:run -> function:pkg.py:fn'),
    `expected module resolution: ${calls(g).join(', ')}`);
});

// ---------------------------------------------------------------------------
// Determinism: fresh and incremental analysis produce identical graphs.
// ---------------------------------------------------------------------------

test('CYCLE-B determinism: fresh == incremental on the mixed defect fixture', async () => {
  const files = {
    ...f1Files,
    ...f3Files,
    ...f2Files,
    ...f5Service,
    'caller.py': "import requests\n\ndef fetch_users():\n    return requests.request('GET', '/users')\n",
  };
  const norm = (g) => JSON.stringify({
    nodes: g.nodes.map((n) => n.id).sort(),
    edges: g.edges.map((e) => `${e.source}|${e.target}|${e.label}|${e.provenance}`).sort(),
  });
  const fresh = await analyze(files);
  const incremental = await analyze(files, fresh);
  assert.equal(norm(incremental), norm(fresh), 'incremental graph must equal fresh graph');
  const edited = { ...files, 'lib.cjs': '// comment\nmodule.exports = { foo: function () { return 2; } };\n' };
  const g2 = await analyze(edited, fresh);
  const reverted = await analyze(files, g2);
  assert.equal(norm(reverted), norm(fresh), 'reverting an edit must restore the fresh graph');
});
