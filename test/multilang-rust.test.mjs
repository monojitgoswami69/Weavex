import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import cfg from '../src/lang/rust.mjs';

// Load the bundled tree-sitter runtime + Rust wasm exactly like src/structural.mjs.
const require = createRequire('/Users/monojitgoswami/projects/Weavex/package.json');
const { Language, Parser } = await import(require.resolve('web-tree-sitter'));
await Parser.init();
const WASM = path.dirname(require.resolve('tree-sitter-wasms/package.json')) + '/out';
const parser = new Parser();
parser.setLanguage(await Language.load(path.join(WASM, 'tree-sitter-rust.wasm')));

const extract = (file, src) => cfg.extract(file, src, parser.parse(src).rootNode);
const defByName = (facts, name) => facts.definitions.filter(d => d.name === name);

// The exact sample from the task contract.
const SAMPLE = 'use std::collections::HashMap;\nuse crate::util::helper;\npub struct Svc { name: String }\nimpl Svc {\n pub fn run(&self) { helper(); }\n}\npub fn top(x: i32) -> i32 { if x>0 { x } else { 0 } }\ntrait Api { fn go(&self); }\n';

test('engine identity', () => {
  assert.equal(cfg.id, 'rust');
  assert.deepEqual(cfg.extensions, ['.rs']);
  assert.equal(typeof cfg.extract, 'function');
  assert.equal(typeof cfg.resolveImport, 'function');
});

test('extract: contract sample (struct/trait/functions/imports/call)', () => {
  const facts = extract('src/main.rs', SAMPLE);
  assert.equal(facts.definitions.length > 0, true);

  // struct Svc -> class
  const svc = defByName(facts, 'Svc')[0];
  assert.ok(svc, 'struct Svc extracted');
  assert.equal(svc.type, 'class');
  assert.equal(svc.id, 'class:src/main.rs:Svc');
  assert.equal(svc.line, 3);
  assert.equal(svc._parent, 'file:src/main.rs');

  // trait Api -> interface
  const api = defByName(facts, 'Api')[0];
  assert.ok(api, 'trait Api extracted');
  assert.equal(api.type, 'interface');
  assert.equal(api.id, 'interface:src/main.rs:Api');

  // method run with className Svc and qualified id
  const run = defByName(facts, 'run')[0];
  assert.ok(run, 'method run extracted');
  assert.equal(run.type, 'function');
  assert.equal(run.className, 'Svc');
  assert.equal(run.id, 'function:src/main.rs:Svc.run');
  assert.equal(run.line, 5);
  assert.equal(run._parent, 'file:src/main.rs');

  // free function top
  const top = defByName(facts, 'top')[0];
  assert.ok(top, 'free function top extracted');
  assert.equal(top.type, 'function');
  assert.equal(top.id, 'function:src/main.rs:top');
  assert.equal(top.className, undefined);
  assert.equal(top.line, 7);

  // trait signature go
  const go = defByName(facts, 'go')[0];
  assert.ok(go, 'trait signature go extracted');
  assert.equal(go.type, 'function');
  assert.equal(go._parent, 'interface:src/main.rs:Api');

  // imports
  const specs = facts.imports.map(i => i.specifier);
  assert.ok(specs.includes('crate::util::helper'), 'crate import');
  assert.ok(specs.includes('std::collections::HashMap'), 'std import');

  // a call to helper, sourced from run
  const call = facts.calls.find(c => c.callee === 'helper');
  assert.ok(call, 'call to helper');
  assert.equal(call.source, 'function:src/main.rs:Svc.run');
  assert.equal(call.line, 5);

  // no trait impl in this sample -> no heritage
  assert.deepEqual(facts.heritage, []);
});

test('resolveImport: contract sample (crate fn drop-final + std null)', () => {
  const files = { 'Cargo.toml': '[package]\nname="app"\n', 'src/util.rs': 'pub fn helper(){}' };
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::util::helper', files), 'src/util.rs');
  assert.equal(cfg.resolveImport('src/main.rs', 'std::collections::HashMap', files), null);
});

// A richer fixture exercising enums, generics, trait impls, call/import variants.
const RICH = [
  'use crate::util::{helper, other};',                                     // 1 scoped_use_list
  'use crate::util::helper as h;',                                         // 2 use_as_clause
  'use crate::util::*;',                                                   // 3 use_wildcard
  'use std::fmt;',                                                         // 4
  'pub enum Kind { A, B(i32) }',                                           // 5
  'pub struct Wrap<T> { v: T }',                                           // 6
  'pub struct Svc;',                                                       // 7
  'trait Api { fn go(&self); fn def(&self) -> i32 { 1 } }',                // 8
  'impl Api for Svc { fn go(&self) { helper(); } }',                       // 9
  'impl<T> Iterator for Wrap<T> { fn next(&mut self) { top(); } }',        // 10
  'impl Svc { pub fn run(&self) { self.go(); crate::util::other(); Svc::run(); } }', // 11
  'pub fn top() { fn inner() {} inner(); }',                               // 12
  '',
].join('\n');

test('extract: enums, generics, trait default methods, nested functions', () => {
  const f = extract('src/lib.rs', RICH);

  const kind = defByName(f, 'Kind')[0];
  assert.equal(kind.type, 'class', 'enum is a class');
  assert.equal(kind.id, 'class:src/lib.rs:Kind');
  assert.equal(kind.line, 5);

  const wrap = defByName(f, 'Wrap')[0];
  assert.equal(wrap.type, 'class', 'generic struct is a class');

  // generic impl method: className unwrapped from Wrap<T>
  const next = defByName(f, 'next')[0];
  assert.equal(next.className, 'Wrap');
  assert.equal(next.id, 'function:src/lib.rs:Wrap.next');

  // trait default method is a function nested under the interface
  const def = defByName(f, 'def')[0];
  assert.equal(def.type, 'function');
  assert.equal(def._parent, 'interface:src/lib.rs:Api');
  assert.equal(def.className, undefined);

  // nested free function: parent is the enclosing function, not a class
  const inner = defByName(f, 'inner')[0];
  assert.equal(inner.id, 'function:src/lib.rs:top.inner');
  assert.equal(inner._parent, 'function:src/lib.rs:top');
  assert.equal(inner.className, undefined);
});

test('extract: use-list / alias / wildcard base paths', () => {
  const f = extract('src/lib.rs', RICH);
  const specs = f.imports.map(i => i.specifier);
  assert.ok(specs.includes('crate::util'), 'scoped_use_list + wildcard base path');
  assert.ok(specs.includes('crate::util::helper'), 'use_as_clause base path');
  assert.ok(specs.includes('std::fmt'), 'plain scoped import');
  assert.equal(specs.filter(s => s === 'crate::util').length, 2, 'list and wildcard both collapse to base');
});

test('extract: call variants (identifier / scoped / field)', () => {
  const f = extract('src/lib.rs', RICH);
  const byCallee = (n) => f.calls.filter(c => c.callee === n);

  assert.ok(byCallee('helper').some(c => c.source === 'function:src/lib.rs:Svc.go'), 'plain call in trait impl');
  assert.ok(byCallee('top').some(c => c.source === 'function:src/lib.rs:Wrap.next'), 'plain call in generic impl');

  const field = byCallee('go').find(c => c.source === 'function:src/lib.rs:Svc.run');
  assert.ok(field, 'field_expression call self.go()');
  assert.equal(field.receiver, 'self');

  const scoped = byCallee('other').find(c => c.source === 'function:src/lib.rs:Svc.run');
  assert.ok(scoped, 'scoped_identifier call crate::util::other()');

  const assoc = byCallee('run').find(c => c.source === 'function:src/lib.rs:Svc.run');
  assert.ok(assoc, 'scoped_identifier call Svc::run()');

  const innerCall = byCallee('inner').find(c => c.source === 'function:src/lib.rs:top');
  assert.ok(innerCall, 'call to nested fn sourced from enclosing fn');
});

test('extract: heritage for trait impls (plain + generic + scoped)', () => {
  const f = extract('src/lib.rs', RICH);
  assert.ok(f.heritage.some(h => h.className === 'Svc' && h.base === 'Api' && h.kind === 'implements'), 'impl Api for Svc');
  assert.ok(f.heritage.some(h => h.className === 'Wrap' && h.base === 'Iterator' && h.kind === 'implements'), 'impl Iterator for Wrap<T>');
  // inherent impl Svc contributes no heritage
  assert.equal(f.heritage.length, 2);

  const scoped = extract('src/s.rs', 'use std::fmt;\nstruct S;\nimpl fmt::Display for S { fn f(&self){} }\nimpl Iterator for wrap::Inner { fn n(&mut self){} }\n');
  assert.ok(scoped.heritage.some(h => h.className === 'S' && h.base === 'Display'), 'scoped trait base name');
  assert.ok(scoped.heritage.some(h => h.className === 'Inner' && h.base === 'Iterator'), 'scoped impl type name');
});

test('resolveImport: crate modules, nested paths, mod.rs, drop-final', () => {
  const cargo = '[package]\nname="app"\n';
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::util', { 'Cargo.toml': cargo, 'src/util.rs': '' }), 'src/util.rs');
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::util', { 'Cargo.toml': cargo, 'src/util/mod.rs': '' }), 'src/util/mod.rs');
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::util::helper', { 'Cargo.toml': cargo, 'src/util/mod.rs': '' }), 'src/util/mod.rs');
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::network::server', { 'Cargo.toml': cargo, 'src/network/server.rs': '' }), 'src/network/server.rs');
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::network::server::start', { 'Cargo.toml': cargo, 'src/network/server/mod.rs': '' }), 'src/network/server/mod.rs');
  // missing target stays null; bare `crate` has no segments
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::missing', { 'Cargo.toml': cargo }), null);
  assert.equal(cfg.resolveImport('src/main.rs', 'crate', { 'Cargo.toml': cargo }), null);
  // no Cargo.toml -> default src/ root
  assert.equal(cfg.resolveImport('src/main.rs', 'crate::util', { 'src/util.rs': '' }), 'src/util.rs');
});

test('resolveImport: package name as self-crate (hyphen normalized)', () => {
  const files = { 'Cargo.toml': '[package]\nname = "my-app"\nversion = "0.1.0"\n', 'src/util.rs': '' };
  assert.equal(cfg.resolveImport('src/main.rs', 'my_app::util::helper', files), 'src/util.rs');
  assert.equal(cfg.resolveImport('src/main.rs', 'my_app::util', files), 'src/util.rs');
  // a different crate name is external
  assert.equal(cfg.resolveImport('src/main.rs', 'other_crate::util', files), null);
});

test('resolveImport: std/core/alloc/external/global paths are null', () => {
  const files = { 'Cargo.toml': '[package]\nname="app"\n', 'src/util.rs': '' };
  for (const s of ['std::collections::HashMap', 'core::fmt', 'alloc::vec::Vec', 'serde::Serialize', 'rand::random', '::external::Thing']) {
    assert.equal(cfg.resolveImport('src/main.rs', s, files), null, `${s} unresolved`);
  }
});

test('resolveImport: self:: and super:: relative to module dir', () => {
  // self:: from a mod.rs and from a foo.rs both look in the module's child dir
  assert.equal(cfg.resolveImport('src/util/mod.rs', 'self::inner', { 'src/util/inner.rs': '' }), 'src/util/inner.rs');
  assert.equal(cfg.resolveImport('src/util.rs', 'self::inner', { 'src/util/inner.rs': '' }), 'src/util/inner.rs');
  // super:: from foo.rs and mod.rs both reach the parent module dir (src/)
  assert.equal(cfg.resolveImport('src/util.rs', 'super::other', { 'src/other.rs': '' }), 'src/other.rs');
  assert.equal(cfg.resolveImport('src/util/mod.rs', 'super::other', { 'src/other.rs': '' }), 'src/other.rs');
  // super::super:: walks up two levels
  assert.equal(cfg.resolveImport('src/util/sub/mod.rs', 'super::super::top', { 'src/top.rs': '' }), 'src/top.rs');
  // crate root has no parent
  assert.equal(cfg.resolveImport('src/main.rs', 'super::x', { 'src/x.rs': '' }), null);
  assert.equal(cfg.resolveImport('src/lib.rs', 'super::x', { 'src/x.rs': '' }), null);
});

test('resolveImport: workspace crate root from nested Cargo.toml', () => {
  const files = { 'crates/foo/Cargo.toml': '[package]\nname="foo"\n', 'crates/foo/src/bar.rs': '' };
  assert.equal(cfg.resolveImport('crates/foo/src/lib.rs', 'crate::bar', files), 'crates/foo/src/bar.rs');
  assert.equal(cfg.resolveImport('crates/foo/src/lib.rs', 'foo::bar', files), 'crates/foo/src/bar.rs');
});

test('extract: line/endLine are 1-based and span the definition', () => {
  const src = 'pub fn a() {\n  let x = 1;\n}\n';
  const f = extract('src/m.rs', src);
  const a = defByName(f, 'a')[0];
  assert.equal(a.line, 1);
  assert.equal(a.endLine, 3);
});
