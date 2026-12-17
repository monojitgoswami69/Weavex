import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import cfg from '../src/lang/cpp.mjs';

const require = createRequire('/Users/monojitgoswami/projects/Weavex/package.json');
const { Language, Parser } = await import(require.resolve('web-tree-sitter'));
await Parser.init();
const WASM = path.dirname(require.resolve('tree-sitter-wasms/package.json')) + '/out';
const parser = new Parser();
parser.setLanguage(await Language.load(path.join(WASM, 'tree-sitter-cpp.wasm')));

const extract = (file, src) => cfg.extract(file, src, parser.parse(src).rootNode);
const def = (facts, name) => facts.definitions.find(d => d.name === name);

test('cpp engine exposes the registry contract', () => {
  assert.equal(cfg.id, 'cpp');
  for (const ext of ['.cpp', '.cc', '.cxx', '.hpp', '.hh']) assert.ok(cfg.extensions.includes(ext), ext);
  assert.equal(typeof cfg.extract, 'function');
  assert.equal(typeof cfg.resolveImport, 'function');
});

test('required sample: class, methods, namespace, include, call, heritage', () => {
  const src = '#include "base.hpp"\nnamespace app {\nclass Svc : public Base {\npublic:\n void run() { helper(); }\n};\nint helper(){ return 1; }\n}\n';
  const facts = extract('svc.cpp', src);

  const svc = def(facts, 'Svc');
  assert.ok(svc, 'class Svc extracted');
  assert.equal(svc.type, 'class');
  assert.equal(svc.file, 'svc.cpp');
  assert.equal(svc.line, 3);
  assert.equal(svc.endLine, 6);
  assert.equal(svc._parent, 'file:svc.cpp');

  const run = def(facts, 'run');
  assert.ok(run, 'method run extracted');
  assert.equal(run.type, 'function');
  assert.equal(run.className, 'Svc', 'method className');
  assert.equal(run._parent, svc.id, 'method contained by class');
  assert.equal(run.line, 5);
  assert.equal(run.endLine, 5);

  const helper = def(facts, 'helper');
  assert.ok(helper, 'free function helper extracted');
  assert.equal(helper.type, 'function');
  assert.equal(helper.className, undefined);
  assert.equal(helper.line, 7);
  assert.equal(helper._parent, 'file:svc.cpp');

  assert.deepEqual(facts.imports, [{ specifier: 'base.hpp' }]);

  const call = facts.calls.find(c => c.callee === 'helper');
  assert.ok(call, 'call to helper extracted');
  assert.equal(call.source, run.id, 'call attributed to enclosing method');
  assert.equal(call.line, 5);

  assert.deepEqual(facts.heritage, [{ className: 'Svc', base: 'Base', kind: 'extends' }]);
});

test('resolveImport: quoted include relative, root fallback, system null', () => {
  assert.equal(cfg.resolveImport('src/svc.cpp', 'base.hpp', { 'src/base.hpp': '...' }), 'src/base.hpp');
  assert.equal(cfg.resolveImport('src/svc.cpp', 'base.hpp', { 'base.hpp': '...' }), 'base.hpp', 'repo-root fallback');
  assert.equal(cfg.resolveImport('svc.cpp', 'base.hpp', { 'base.hpp': '...' }), 'base.hpp', 'root-level source file');
  assert.equal(cfg.resolveImport('src/a/svc.cpp', '../base.hpp', { 'src/base.hpp': '...' }), 'src/base.hpp', 'parent-relative include');
  assert.equal(cfg.resolveImport('src/svc.cpp', 'inc/base.hpp', { 'inc/base.hpp': '...' }), 'inc/base.hpp', 'include-path subdir at root');
  assert.equal(cfg.resolveImport('svc.cpp', '<vector>', { vector: '...' }), null, 'system include unresolved');
  assert.equal(cfg.resolveImport('svc.cpp', 'missing.hpp', {}), null, 'missing file unresolved');
  assert.equal(cfg.resolveImport('src/svc.cpp', '../../escape.hpp', { 'escape.hpp': '...' }), null, 'no repo escape');
});

test('includes: local quoted vs system angle-bracket', () => {
  const facts = extract('a.cpp', '#include "local.hpp"\n#include <vector>\n#include <string>\n');
  assert.deepEqual(facts.imports, [
    { specifier: 'local.hpp' },
    { specifier: '<vector>', system: true },
    { specifier: '<string>', system: true },
  ]);
});

test('out-of-class qualified method, pointer/reference returns', () => {
  const src = 'class Svc { public: void run(); };\nvoid Svc::run() { helper(); }\nint *ptrfn() { return 0; }\nint &reffn() { static int x; return x; }\n';
  const facts = extract('svc.cpp', src);
  const run = def(facts, 'run');
  assert.ok(run, 'out-of-class method extracted');
  assert.equal(run.className, 'Svc', 'className from qualified declarator');
  assert.equal(run.id, 'function:svc.cpp:Svc.run');
  assert.ok(def(facts, 'ptrfn'), 'pointer-return function unwrapped');
  assert.ok(def(facts, 'reffn'), 'reference-return function unwrapped');
  const call = facts.calls.find(c => c.callee === 'helper');
  assert.equal(call.source, run.id);
  // The in-class prototype `void run();` is a declaration, not a definition.
  assert.equal(facts.definitions.filter(d => d.name === 'run').length, 1);
});

test('struct, multiple inheritance, qualified and template bases', () => {
  const src = 'namespace app {\nstruct Plain { int x; };\nclass Svc : public Base, private ns::Other, public Tpl<int> {};\n}\n';
  const facts = extract('h.hpp', src);
  const plain = def(facts, 'Plain');
  assert.equal(plain.type, 'class', 'struct treated as class');
  assert.deepEqual(facts.heritage, [
    { className: 'Svc', base: 'Base', kind: 'extends' },
    { className: 'Svc', base: 'Other', kind: 'extends' },
    { className: 'Svc', base: 'Tpl', kind: 'extends' },
  ]);
});

test('nested namespaces/classes and call callee forms', () => {
  const src = 'namespace a::b {\nclass Outer { class Inner { void im() { deep(); } }; };\nvoid user() { obj.method(); ptr->go(); ns::free(); Svc::create(); tpl<int>(); }\n}\n';
  const facts = extract('n.cpp', src);
  const im = def(facts, 'im');
  assert.equal(im.className, 'Inner');
  assert.equal(im.id, 'function:n.cpp:a.b.Outer.Inner.im');
  const callees = facts.calls.map(c => c.callee).sort();
  assert.deepEqual(callees, ['create', 'deep', 'free', 'go', 'method', 'tpl']);
  const user = def(facts, 'user');
  for (const c of facts.calls.filter(c => c.callee !== 'deep')) assert.equal(c.source, user.id);
});

test('overloads get distinct ids', () => {
  const facts = extract('o.cpp', 'int f(int x) { return x; }\nint f(double x) { return 0; }\n');
  const fs = facts.definitions.filter(d => d.name === 'f');
  assert.equal(fs.length, 2);
  assert.equal(fs[0].id, 'function:o.cpp:f');
  assert.equal(fs[1].id, 'function:o.cpp:f#2');
});

test('templates, extern "C", anonymous namespace, constructors/destructors', () => {
  const src = 'template<typename T> class Box : public Base { public: Box() {} ~Box() {} void m() {} };\ntemplate<typename T> T tfn() { return T(); }\nextern "C" { void cfn() {} }\nnamespace { void anon() {} }\n';
  const facts = extract('t.cpp', src);
  const box = def(facts, 'Box');
  assert.equal(box.type, 'class');
  assert.deepEqual(facts.heritage, [{ className: 'Box', base: 'Base', kind: 'extends' }]);
  const m = def(facts, 'm');
  assert.equal(m.className, 'Box');
  assert.ok(def(facts, 'Box'), 'constructor extracted');
  assert.ok(def(facts, '~Box'), 'destructor extracted');
  assert.ok(def(facts, 'tfn'), 'function template extracted');
  assert.ok(def(facts, 'cfn'), 'extern "C" function extracted');
  assert.ok(def(facts, 'anon'), 'anonymous-namespace function extracted');
  assert.ok(facts.calls.some(c => c.callee === 'T'), 'call inside template body');
});

test('empty source yields empty fact arrays', () => {
  const facts = extract('e.cpp', '');
  assert.deepEqual(facts, { definitions: [], imports: [], calls: [], heritage: [] });
});
