import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import cfg from '../src/lang/java.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const { Language, Parser } = await import(require.resolve('web-tree-sitter'));
await Parser.init();
const WASM = path.dirname(require.resolve('tree-sitter-wasms/package.json')) + '/out';
const parser = new Parser();
parser.setLanguage(await Language.load(path.join(WASM, 'tree-sitter-java.wasm')));

const extract = (file, source) => {
  const tree = parser.parse(source);
  const facts = cfg.extract(file, source, tree.rootNode);
  tree.delete();
  return facts;
};

const SAMPLE = [
  'package com.app;',
  'import java.util.List;',
  'import com.app.core.Base;',
  'public class Svc extends Base implements Runnable {',
  '  public void run(){ helper(); }',
  '  private int helper(){ return 1; }',
  '}',
  'interface Api { void go(); }',
].join('\n');

test('engine config matches the registry contract', () => {
  assert.equal(cfg.id, 'java');
  assert.deepEqual(cfg.extensions, ['.java']);
  assert.equal(typeof cfg.extract, 'function');
  assert.equal(typeof cfg.resolveImport, 'function');
});

test('extracts classes, interfaces, methods, imports, calls and heritage', () => {
  const facts = extract('Svc.java', SAMPLE);
  assert.deepEqual(Object.keys(facts).sort(), ['calls', 'definitions', 'heritage', 'imports']);

  const byId = new Map(facts.definitions.map(d => [d.id, d]));
  const svc = byId.get('class:Svc.java:Svc');
  assert.ok(svc, 'class Svc defined');
  assert.equal(svc.name, 'Svc');
  assert.equal(svc.type, 'class');
  assert.equal(svc.file, 'Svc.java');
  assert.equal(svc.line, 4);
  assert.equal(svc.endLine, 7);
  assert.equal(svc._parent, 'file:Svc.java');

  const api = byId.get('interface:Svc.java:Api');
  assert.ok(api, 'interface Api defined');
  assert.equal(api.type, 'interface');
  assert.equal(api.line, 8);
  assert.equal(api.endLine, 8);

  const run = byId.get('function:Svc.java:Svc.run');
  assert.ok(run, 'method run qualified with enclosing class');
  assert.equal(run.type, 'function');
  assert.equal(run.className, 'Svc');
  assert.equal(run._parent, 'class:Svc.java:Svc');
  assert.equal(run.line, 5);
  assert.equal(run.endLine, 5);

  const helper = byId.get('function:Svc.java:Svc.helper');
  assert.ok(helper, 'method helper defined');
  assert.equal(helper.className, 'Svc');
  assert.equal(helper.line, 6);

  const go = byId.get('function:Svc.java:Api.go');
  assert.ok(go, 'interface method defined');
  assert.equal(go.className, 'Api');
  assert.equal(go._parent, 'interface:Svc.java:Api');

  const specifiers = facts.imports.map(i => i.specifier);
  assert.ok(specifiers.includes('com.app.core.Base'), 'repo import captured');
  assert.ok(specifiers.includes('java.util.List'), 'jdk import captured');

  assert.deepEqual(facts.calls, [
    { callee: 'helper', line: 5, source: 'function:Svc.java:Svc.run' },
  ]);

  assert.deepEqual(facts.heritage, [
    { className: 'Svc', base: 'Base', kind: 'extends' },
    { className: 'Svc', base: 'Runnable', kind: 'implements' },
  ]);
});

test('constructors, static/wildcard imports, receivers, nested classes, field-init calls', () => {
  const source = [
    'package com.app;',
    'import static com.app.core.Util.help;',
    'import com.app.core.*;',
    'public class Svc {',
    '  private int seed = compute();',
    '  public Svc(int x) { helper(); }',
    '  public void run(){ this.go(); Base.staticM(); }',
    '  class Inner { void deep(){} }',
    '}',
  ].join('\n');
  const facts = extract('Svc.java', source);
  const byId = new Map(facts.definitions.map(d => [d.id, d]));

  const specifiers = facts.imports.map(i => i.specifier);
  assert.ok(specifiers.includes('com.app.core.Util.help'), 'static keyword stripped');
  assert.ok(specifiers.includes('com.app.core.*'), 'wildcard preserved');

  const ctor = byId.get('function:Svc.java:Svc.Svc');
  assert.ok(ctor, 'constructor is a function definition');
  assert.equal(ctor.className, 'Svc');
  assert.equal(ctor.line, 6);

  const inner = byId.get('class:Svc.java:Svc.Inner');
  assert.ok(inner, 'nested class qualified by outer class');
  assert.equal(inner._parent, 'class:Svc.java:Svc');
  const deep = byId.get('function:Svc.java:Svc.Inner.deep');
  assert.ok(deep, 'nested method qualified');
  assert.equal(deep.className, 'Inner');
  assert.equal(deep._parent, 'class:Svc.java:Svc.Inner');

  const compute = facts.calls.find(c => c.callee === 'compute');
  assert.ok(compute, 'field initializer call captured');
  assert.equal(compute.source, 'class:Svc.java:Svc');
  assert.equal(compute.line, 5);
  const helperCall = facts.calls.find(c => c.callee === 'helper');
  assert.equal(helperCall.source, 'function:Svc.java:Svc.Svc');
  const goCall = facts.calls.find(c => c.callee === 'go');
  assert.equal(goCall.receiver, 'this');
  assert.equal(goCall.source, 'function:Svc.java:Svc.run');
  const staticCall = facts.calls.find(c => c.callee === 'staticM');
  assert.equal(staticCall.receiver, 'Base');
});

test('generic/scoped heritage, interface extends, enums, records, annotations, anonymous classes', () => {
  const source = [
    'package com.app;',
    'class G<T> extends com.app.core.Base<T> implements Comparable<G<T>> {',
    '  Runnable r = new Runnable(){ public void run(){ inner(); } };',
    '}',
    'interface Api extends Other { void go(); }',
    'enum Color implements Paint { RED; void f(){} }',
    'record Pt(int x) { void m(){} }',
    '@interface Anno { String value(); }',
  ].join('\n');
  const facts = extract('G.java', source);
  const byId = new Map(facts.definitions.map(d => [d.id, d]));

  assert.deepEqual(facts.heritage.filter(h => h.className === 'G'), [
    { className: 'G', base: 'Base', kind: 'extends' },
    { className: 'G', base: 'Comparable', kind: 'implements' },
  ], 'package scope and generic arguments stripped from base names');
  assert.deepEqual(facts.heritage.filter(h => h.className === 'Api'), [
    { className: 'Api', base: 'Other', kind: 'extends' },
  ]);
  assert.deepEqual(facts.heritage.filter(h => h.className === 'Color'), [
    { className: 'Color', base: 'Paint', kind: 'implements' },
  ]);

  assert.equal(byId.get('class:G.java:Color')?.type, 'class', 'enum is class-like');
  assert.equal(byId.get('function:G.java:Color.f')?.className, 'Color');
  assert.equal(byId.get('class:G.java:Pt')?.type, 'class', 'record is class-like');
  assert.equal(byId.get('function:G.java:Pt.m')?.className, 'Pt');
  assert.equal(byId.get('interface:G.java:Anno')?.type, 'interface', 'annotation is interface-like');
  assert.equal(byId.get('function:G.java:Anno.value')?.className, 'Anno');

  const anon = byId.get('function:G.java:G.run');
  assert.ok(anon, 'anonymous class method captured');
  assert.equal(anon.className, undefined, 'anonymous class has no named enclosing class');
  const innerCall = facts.calls.find(c => c.callee === 'inner');
  assert.equal(innerCall.source, 'function:G.java:G.run');
});

test('empty and body-less sources yield empty fact arrays', () => {
  const facts = extract('Empty.java', '');
  assert.deepEqual(facts, { definitions: [], imports: [], calls: [], heritage: [] });
});

const FILES = {
  'src/com/app/Svc.java': SAMPLE,
  'src/com/app/core/Base.java': 'package com.app.core;\npublic class Base {}\n',
  'src/com/app/core/Util.java': 'package com.app.core;\npublic class Util { public static void help(){} }\n',
  'src/com/app/Outer.java': 'package com.app;\npublic class Outer { public static class Inner {} }\n',
  'src/com/other/Base.java': 'package com.other;\npublic class Base {}\n',
  'Root.java': 'public class Root {}\n',
};

test('resolveImport maps fully-qualified imports via package declaration', () => {
  assert.equal(
    cfg.resolveImport('src/com/app/Svc.java', 'com.app.core.Base', FILES),
    'src/com/app/core/Base.java',
    'basename + package match wins over same-named class in another package',
  );
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'com.app.core.Util', FILES), 'src/com/app/core/Util.java');
  assert.equal(cfg.resolveImport('x', 'Root', FILES), 'Root.java', 'default package');
});

test('resolveImport keeps JDK, wildcard and unmatched imports honestly null', () => {
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'java.util.List', FILES), null);
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'javax.swing.JFrame', FILES), null);
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'com.app.core.*', FILES), null);
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'com.app.core.Missing', FILES), null);
  assert.equal(
    cfg.resolveImport('x', 'com.app.core.Base', { 'src/Base.java': 'public class Base {}\n' }),
    null,
    'package mismatch is not a match',
  );
});

test('resolveImport handles static-member and nested-class imports', () => {
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'com.app.core.Util.help', FILES), 'src/com/app/core/Util.java');
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'static com.app.core.Util.help', FILES), 'src/com/app/core/Util.java');
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'com.app.Outer.Inner', FILES), 'src/com/app/Outer.java');
  assert.equal(cfg.resolveImport('src/com/app/Svc.java', 'com.app.core', FILES), null, 'package segment is not a class');
});
