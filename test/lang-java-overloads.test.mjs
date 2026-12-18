import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';

// Fix 4: overloaded methods must survive as distinct nodes (no scope+name collapse).
test('Java overloads produce distinct nodes with stable disambiguated ids', async () => {
  const g = await structural({
    'Owner.java': 'package com.app;\nclass Owner { public Pet getPet(String name) {} public Pet getPet(Integer id) {} public Pet getPet(String name, boolean b) {} }\n',
  });
  const pets = g.nodes.filter(n => n.type === 'function' && n.name === 'getPet' && n.file === 'Owner.java');
  assert.equal(pets.length, 3, 'all three overloads survive');
  const ids = pets.map(n => n.id).sort();
  assert.deepEqual(ids, [
    'function:Owner.java:Owner.getPet',
    'function:Owner.java:Owner.getPet#2',
    'function:Owner.java:Owner.getPet#3',
  ]);
  // first occurrence keeps the bare id; arities are captured for call matching.
  assert.deepEqual(pets.map(n => n.arity).sort(), [1, 1, 2]);
});

test('Java call prefers the arity-matched overload', async () => {
  const g = await structural({
    'Owner.java': 'package com.app;\nclass Owner { public Pet getPet(String name) {} public Pet getPet(Integer id) {} public Pet getPet(String name, boolean b) {} }\n',
    'C.java': 'package com.app;\nclass C { void f(Owner owner) { owner.getPet("x", true); } }\n',
  });
  const e = g.edges.find(x => x.label === 'calls' && x.file === 'C.java' && x.target.includes('getPet'));
  assert.ok(e, 'overloaded call resolved');
  assert.equal(e.target, 'function:Owner.java:Owner.getPet#3', 'two-argument overload chosen by arity');
});

test('Java zero-arg vs one-arg overload: distinct nodes even when call cannot disambiguate', async () => {
  const g = await structural({
    'VetRepository.java': 'package com.app;\ninterface VetRepository { List<Vet> findAll(); List<Vet> findAll(Pageable p); }\n',
  });
  const all = g.nodes.filter(n => n.name === 'findAll' && n.file === 'VetRepository.java');
  assert.equal(all.length, 2, 'both findAll overloads survive');
});