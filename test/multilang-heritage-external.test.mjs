import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';

const heritage = (g, label) => g.edges.filter(e => e.label === label);

// Fix 3: implements/extends to an EXTERNAL base creates a concept node + edge.
test('Java implements an external interface (Validator) instead of dropping it', async () => {
  const g = await structural({
    'PetValidator.java': 'package com.app;\npublic class PetValidator implements Validator { public void validate() {} }\n',
  });
  const e = heritage(g, 'implements').find(x => x.source.endsWith(':PetValidator') && x.target === 'external:java:Validator');
  assert.ok(e, 'implements edge to external Validator');
  assert.equal(e.provenance, 'EXTRACTED');
  assert.ok(Number.isInteger(e.line), 'heritage edge carries a line');
  const n = g.nodes.find(n => n.id === 'external:java:Validator');
  assert.ok(n, 'external concept node created');
  assert.equal(n.type, 'interface');
  assert.equal(n.metadata.external, true);
});

test('Java interface extends an external generic base (JpaRepository)', async () => {
  const g = await structural({
    'OwnerRepository.java': 'package com.app;\npublic interface OwnerRepository extends JpaRepository<Owner, Integer> {}\n',
  });
  assert.ok(heritage(g, 'extends').some(x => x.source.endsWith(':OwnerRepository') && x.target === 'external:java:JpaRepository'));
});

// Fix 3: cross-file owner resolution (Rust impl in another file than the type).
test('Rust trait impl resolves a cross-file owner and an external trait', async () => {
  const g = await structural({
    'Cargo.toml': '[package]\nname="app"\n',
    'src/lib.rs': 'pub struct Error;\n',
    'src/error.rs': 'use crate::Error;\nimpl std::fmt::Display for Error { fn f(&self) {} }\n',
  });
  const e = heritage(g, 'implements').find(x => x.source === 'class:src/lib.rs:Error' && x.target === 'external:rust:Display');
  assert.ok(e, 'cross-file owner Error implements external Display');
});

test('Rust local trait impl with a unique local base binds locally', async () => {
  const g = await structural({
    'Cargo.toml': '[package]\nname="app"\n',
    'src/lib.rs': 'pub trait Api {}\npub struct Svc;\nimpl Api for Svc {}\n',
  });
  assert.ok(heritage(g, 'implements').some(x => x.source.endsWith(':Svc') && x.target.endsWith(':Api')));
});

// Fix 3: C++ header inheritance (same-file base) and self-name external base.
test('C++ header inheritance resolves a same-file base', async () => {
  const g = await structural({
    'core.h': 'namespace fmt { struct basic_specs {}; struct format_specs : basic_specs {}; }\n',
  });
  const e = heritage(g, 'extends').find(x => x.source.includes('format_specs') && x.target.startsWith('class:') && x.target.includes('basic_specs'));
  assert.ok(e, 'format_specs extends basic_specs');
});

test('C++ class extending a same-named std base is external, not a self-loop', async () => {
  const g = await structural({
    'x.h': 'class numpunct : public std::numpunct<char> {};\n',
  });
  const ext = heritage(g, 'extends');
  assert.ok(!ext.some(x => x.source === x.target), 'no self-loop');
  assert.ok(ext.some(x => x.source.endsWith(':numpunct') && x.target === 'external:cpp:numpunct'), 'external std base');
});

// Fix 3: an ambiguous local base with no preference is logged, not guessed.
test('ambiguous cross-file base is logged unresolved (no false edge)', async () => {
  const g = await structural({
    'a.h': 'class Base {};\n',
    'b.h': 'class Base {};\n',
    'd.h': 'class D : public Base {};\n',
  });
  assert.ok(!heritage(g, 'extends').some(x => x.source.endsWith(':D')), 'no guessed extends edge');
  assert.ok((g.unresolved ?? []).some(u => u.kind === 'heritage' && u.reason === 'base-ambiguous' && u.base === 'Base'));
});

// Regression: a local unique base still binds EXTRACTED with a line.
test('local unique base heritage keeps EXTRACTED provenance and line', async () => {
  const g = await structural({
    'Svc.java': 'package com.app;\nclass Base {}\nclass Svc extends Base {}\n',
  });
  const e = heritage(g, 'extends').find(x => x.source.endsWith(':Svc') && x.target.endsWith(':Base'));
  assert.ok(e);
  assert.equal(e.provenance, 'EXTRACTED');
  assert.ok(Number.isInteger(e.line));
});