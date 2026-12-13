import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { analyzePython } from '../src/python.mjs';
import { buildTsConfigAliasResolver } from '../src/structural-js.mjs';
import { reconcilePythonSemantic } from '../src/structural-python.mjs';

const STRUCTURAL = { analysisMode: 'structural' };
const calls = (g) => g.edges.filter((e) => e.label === 'calls').map((e) => `${e.source} -> ${e.target}`);
const imports = (g) => g.edges.filter((e) => e.label === 'imports').map((e) => `${e.source} -> ${e.target}`);

// AN-01: a parameter/local that shadows a hoisted top-level function must NOT
// fabricate a call edge to the top-level declaration.
test('AN-01: shadowed parameter does not resolve to hoisted top-level function', async () => {
  const g = await analyze({
    'a.js': 'function helper() { return 1; }\nexport function run(helper) { return helper(); }\n',
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).includes('function:a.js:run -> function:a.js:helper'),
    `unexpected fabricated edge: ${calls(g).join(', ')}`);
});

test('AN-01 control: genuine hoisted top-level call still resolves', async () => {
  const g = await analyze({
    'a.js': 'function helper() { return 1; }\nexport function run() { return helper(); }\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:a.js:run -> function:a.js:helper'));
});

test('AN-01 control: top-level const arrow called from nested scope still resolves', async () => {
  const g = await analyze({
    'a.js': 'const helper = () => 1;\nexport function run() { return helper(); }\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:a.js:run -> function:a.js:helper'));
});

// AN-02: importing a NON-exported symbol must stay unresolved (no cross-file edge).
test('AN-02: import of non-exported class does not fabricate a cross-file call', async () => {
  const g = await analyze({
    'a.js': "import { Widget } from './b.js';\nexport function make() { return new Widget().render(); }\n",
    'b.js': 'class Widget { render() { return 1; } }\n',
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).some((e) => e.startsWith('function:a.js:make -> function:b.js:')),
    `unexpected cross-file edge into non-exported class: ${calls(g).join(', ')}`);
});

test('AN-02 control: import of an exported class still resolves', async () => {
  const g = await analyze({
    'a.js': "import { Widget } from './b.js';\nexport function make() { return new Widget().render(); }\n",
    'b.js': 'export class Widget { render() { return 1; } }\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).some((e) => e.startsWith('function:a.js:make -> function:b.js:Widget.render')),
    `expected resolved edge missing: ${calls(g).join(', ')}`);
});

// AN-07: CommonJS `module.exports.foo = impl` must be extracted as an export.
test('AN-07: module.exports member assignments resolve required calls', async () => {
  const g = await analyze({
    'lib.cjs': 'function impl() { return 1; }\nmodule.exports.foo = impl;\nmodule.exports.bar = function () { return 2; };\n',
    'use.cjs': "const { foo, bar } = require('./lib.cjs');\nfunction run() { foo(); bar(); }\n",
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:use.cjs:run -> function:lib.cjs:impl'),
    `expected run -> impl edge: ${calls(g).join(', ')}`);
});

// AN-09: tsconfig alias paths must not leak to files outside the covering config.
test('AN-09: alias resolver returns nothing for files no tsconfig covers', () => {
  const resolver = buildTsConfigAliasResolver({
    'packages/a/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
  });
  assert.deepEqual(resolver('tools/x.ts', '@/util'), []);
  assert.ok(resolver('packages/a/src/main.ts', '@/util').length > 0);
});

test('AN-09: out-of-scope alias import stays unresolved; in-scope still resolves', async () => {
  const files = {
    'packages/a/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'packages/a/src/util.ts': 'export function util() { return 1; }',
    'packages/a/src/main.ts': "import { util } from '@/util';\nexport function go() { return util(); }",
    'tools/x.ts': "import { util } from '@/util';\nexport function run() { return util(); }",
  };
  const g = await analyze(files, null, null, STRUCTURAL);
  assert.ok(!imports(g).includes('file:tools/x.ts -> file:packages/a/src/util.ts'),
    `out-of-scope alias leaked: ${imports(g).join(', ')}`);
  assert.ok(imports(g).includes('file:packages/a/src/main.ts -> file:packages/a/src/util.ts'),
    `in-scope alias should resolve: ${imports(g).join(', ')}`);
});

// AN-03: Python module-constructor inference must respect parameter shadowing.
test('AN-03: shadowed Python parameter does not infer constructor method call', async () => {
  const g = await analyze({
    'm.py': 'class Service:\n    def run(self):\n        return 1\n\nsvc = Service()\n\ndef f(svc):\n    return svc.run()\n',
  }, null, null, STRUCTURAL);
  assert.ok(!calls(g).includes('function:m.py:f -> function:m.py:Service.run'),
    `unexpected inferred edge past shadowed param: ${calls(g).join(', ')}`);
});

test('AN-03 control: module-level constructor instance still resolves when not shadowed', async () => {
  const g = await analyze({
    'm.py': 'class Service:\n    def run(self):\n        return 1\n\nsvc = Service()\n\ndef f():\n    return svc.run()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:m.py:f -> function:m.py:Service.run'),
    `expected module-var constructor call: ${calls(g).join(', ')}`);
});

test('AN-03 control: annotated parameter type still resolves constructor method', async () => {
  const g = await analyze({
    'm.py': 'class Service:\n    def run(self):\n        return 1\n\ndef f(svc: Service):\n    return svc.run()\n',
  }, null, null, STRUCTURAL);
  assert.ok(calls(g).includes('function:m.py:f -> function:m.py:Service.run'),
    `expected annotated-param constructor call: ${calls(g).join(', ')}`);
});

// AN-05: an unresolved call with a different receiver must not be suppressed by a
// resolved call sharing the same last segment.
test('AN-05: unresolved other.save() survives alongside resolved self.save()', async () => {
  const g = await analyzePython({
    'm.py': 'class A:\n    def run(self, other):\n        self.save()\n        other.save()\n    def save(self):\n        return 1\n',
  });
  assert.ok(g.edges.some((e) => e.label === 'calls' && e.source === 'function:m.py:A.run' && e.target === 'function:m.py:A.save'));
  assert.ok((g.unresolved ?? []).some((u) => u.kind === 'call' && u.name === 'other.save'),
    `other.save unresolved entry was suppressed: ${JSON.stringify(g.unresolved)}`);
});

// AN-06: auto-mode reconciliation must keep structural import-unresolved evidence for
// Python files the semantic pass could not parse (syntax errors).
test('AN-06: reconcile keeps import-unresolved for syntax-error Python files', () => {
  const graph = {
    nodes: [{ id: 'file:broken.py', name: 'broken.py', type: 'file', file: 'broken.py', line: 1 }],
    edges: [],
    unresolved: [{ file: 'broken.py', line: 1, kind: 'import', name: 'nonexistent_module_xyz' }],
    diagnostics: [],
  };
  const semantic = {
    pythonStatus: 'active',
    nodes: [],
    edges: [],
    unresolved: [],
    diagnostics: [{ file: 'broken.py', line: 2, message: 'invalid syntax' }],
    meta: {},
  };
  const out = reconcilePythonSemantic(graph, { 'broken.py': 'import nonexistent_module_xyz\ndef f(:\n' }, semantic);
  assert.ok((out.unresolved ?? []).some((u) => u.kind === 'import' && u.name === 'nonexistent_module_xyz'),
    `import-unresolved evidence lost for broken file: ${JSON.stringify(out.unresolved)}`);
});

// AN-08: class fields initialized with a function/arrow are method symbols.
test('AN-08: class-field arrow is extracted as a method symbol (structural)', async () => {
  const g = await analyze({
    'a.ts': 'export class A {\n  handler = () => { return 1; };\n  run() { return this.handler(); }\n}\n',
  }, null, null, STRUCTURAL);
  const node = g.nodes.find((n) => n.id === 'function:a.ts:A.handler');
  assert.ok(node, `class-field arrow not extracted: ${g.nodes.filter((n) => n.type === 'function').map((n) => n.id).join(', ')}`);
  assert.equal(node.className, 'A');
});

test('AN-08: JS class-field function expression is extracted (structural)', async () => {
  const g = await analyze({
    'a.js': 'class B {\n  cb = function () { return 2; };\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(g.nodes.some((n) => n.id === 'function:a.js:B.cb'), 'JS class-field function not extracted');
});

test('AN-08 control: non-function class field is not a function symbol', async () => {
  const g = await analyze({
    'a.ts': 'export class A {\n  count = 0;\n  handler = () => 1;\n}\n',
  }, null, null, STRUCTURAL);
  assert.ok(!g.nodes.some((n) => n.id === 'function:a.ts:A.count'), 'non-function field wrongly extracted');
  assert.ok(g.nodes.some((n) => n.id === 'function:a.ts:A.handler'));
});

test('AN-08: class-field arrow call resolves in auto (semantic) mode', async () => {
  const g = await analyze({
    'a.ts': 'export class A {\n  handler = () => { return 1; };\n  run() { return this.handler(); }\n}\n',
  });
  assert.ok(g.nodes.some((n) => n.id === 'function:a.ts:A.handler'), 'semantic: field arrow missing');
  assert.ok(calls(g).includes('function:a.ts:A.run -> function:a.ts:A.handler'),
    `semantic call not resolved: ${calls(g).join(', ')}`);
});