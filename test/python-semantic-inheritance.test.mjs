import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePython } from '../src/python.mjs';

const extendsEdges = (graph) => graph.edges.filter((e) => e.label === 'extends' || e.label === 'inherits');

// Fix #6: emit inheritance edges for class base lists. Local bases resolve precisely
// through imports; external bases (e.g. enum.Enum) become honest external nodes rather
// than being silently dropped. No aggressive global name matching.

test('local same-file base emits a resolved extends edge with location', async () => {
  const graph = await analyzePython({
    'app.py': 'class Parent:\n    pass\nclass Child(Parent):\n    pass\n',
  });
  const edge = extendsEdges(graph).find((e) => e.source === 'class:app.py:Child' && e.target === 'class:app.py:Parent');
  assert.ok(edge, `expected Child extends Parent: ${JSON.stringify(extendsEdges(graph))}`);
  assert.equal(edge.provenance, 'RESOLVED');
  assert.equal(edge.file, 'app.py');
  assert.equal(edge.line, 3);
});

test('cross-module imported base resolves to the defining class', async () => {
  const graph = await analyzePython({
    'base.py': 'class Base:\n    pass\n',
    'app.py': 'from base import Base\nclass Child(Base):\n    pass\n',
  });
  const edge = extendsEdges(graph).find((e) => e.source === 'class:app.py:Child' && e.target === 'class:base.py:Base');
  assert.ok(edge, `expected Child extends base.Base: ${JSON.stringify(extendsEdges(graph))}`);
  assert.equal(edge.provenance, 'RESOLVED');
});

test('external base (Enum) is modeled as an honest external node, not dropped', async () => {
  const graph = await analyzePython({
    'app.py': 'from enum import Enum\nclass EnrollmentStatus(Enum):\n    A = 1\n',
  });
  const edge = extendsEdges(graph).find((e) => e.source === 'class:app.py:EnrollmentStatus');
  assert.ok(edge, 'expected an inheritance edge for the Enum subclass');
  assert.equal(edge.target, 'extclass:Enum');
  assert.equal(edge.file, 'app.py');
  assert.equal(edge.line, 2);
  const extNode = graph.nodes.find((n) => n.id === 'extclass:Enum');
  assert.ok(extNode, 'expected a virtual external class node for Enum');
  assert.equal(extNode.type, 'class');
  assert.equal(extNode.metadata?.external, true);
});

test('multiple Enum subclasses each get an inheritance edge', async () => {
  const graph = await analyzePython({
    'app.py': 'from enum import Enum\nclass A(Enum):\n    x = 1\nclass B(Enum):\n    y = 2\nclass C(Enum):\n    z = 3\n',
  });
  const edges = extendsEdges(graph).filter((e) => e.target === 'extclass:Enum');
  assert.equal(edges.length, 3, `expected three Enum inheritance edges: ${JSON.stringify(edges)}`);
});

test('precision: imported base binds to the imported class, not an unrelated same-named class', async () => {
  const graph = await analyzePython({
    'a.py': 'class Base:\n    pass\n',
    'b.py': 'class Base:\n    pass\n',
    'c.py': 'from a import Base\nclass Child(Base):\n    pass\n',
  });
  const edges = extendsEdges(graph).filter((e) => e.source === 'class:c.py:Child');
  assert.ok(edges.some((e) => e.target === 'class:a.py:Base'), `expected Child extends a.Base: ${JSON.stringify(edges)}`);
  assert.ok(!edges.some((e) => e.target === 'class:b.py:Base'), 'fabricated Child extends b.Base (name collision)');
});

test('precision: an unimported base never fabricates an edge to a same-named class in another file', async () => {
  const graph = await analyzePython({
    'b.py': 'class Base:\n    pass\n',
    'c.py': 'class Child(Base):\n    pass\n',
  });
  const edges = extendsEdges(graph).filter((e) => e.source === 'class:c.py:Child');
  assert.ok(!edges.some((e) => e.target === 'class:b.py:Base'), 'fabricated cross-file inheritance without an import');
});

test('generic base strips its type argument and still resolves', async () => {
  const graph = await analyzePython({
    'base.py': 'class Base:\n    pass\n',
    'app.py': 'from base import Base\nclass Child(Base[int]):\n    pass\n',
  });
  const edge = extendsEdges(graph).find((e) => e.source === 'class:app.py:Child' && e.target === 'class:base.py:Base');
  assert.ok(edge, `expected generic base to resolve: ${JSON.stringify(extendsEdges(graph))}`);
});