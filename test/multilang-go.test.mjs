import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { extraLanguageFor, extraConfig } from '../src/multilang.mjs';

const files = {
  'go.mod': 'module example.com/app\n\ngo 1.21\n',
  'main.go': 'package main\nimport "example.com/app/util"\nfunc main() {\n  util.Helper(1)\n  local()\n}\nfunc local() {}\n',
  'util/util.go': 'package util\ntype Server struct { Name string }\nfunc (s *Server) Start() error { return nil }\nfunc Helper(x int) int { if x > 0 { return x }; return 0 }\n',
};

test('registry maps Go extension and exposes a config', () => {
  assert.equal(extraLanguageFor('main.go'), 'go');
  assert.equal(extraLanguageFor('x.js'), null);
  assert.ok(extraConfig('go').resolveImport);
});

test('Go engine extracts functions, methods, structs and resolves go.mod imports', async () => {
  const graph = await analyze(files);
  const names = graph.nodes.map(n => `${n.type}:${n.name}`);
  assert.ok(names.includes('function:main'), 'main function');
  assert.ok(names.includes('function:Helper'), 'Helper function');
  assert.ok(names.includes('function:Start'), 'Start method');
  assert.ok(names.includes('class:Server'), 'Server struct');
  const start = graph.nodes.find(n => n.name === 'Start');
  assert.equal(start.className, 'Server', 'method receiver class');
  // go.mod-aware import resolution: main.go -> util/util.go
  const imp = graph.edges.find(e => e.label === 'imports' && e.source === 'file:main.go' && e.target === 'file:util/util.go');
  assert.ok(imp, 'intra-module import resolved');
  assert.equal(imp.provenance, 'EXTRACTED');
  // cross-file unique-name call to Helper is INFERRED
  const call = graph.edges.find(e => e.label === 'calls' && e.target === 'function:util/util.go:Helper');
  assert.ok(call, 'call to Helper resolved');
  assert.equal(call.provenance, 'INFERRED');
  // same-file call to local is EXTRACTED
  const localCall = graph.edges.find(e => e.label === 'calls' && e.target === 'function:main.go:local');
  assert.ok(localCall, 'local call resolved');
  assert.equal(localCall.provenance, 'EXTRACTED');
  // metrics + confidence attached
  const helper = graph.nodes.find(n => n.name === 'Helper');
  assert.ok(helper.metadata.metrics.complexity >= 2);
  assert.ok(graph.edges.every(e => typeof e.confidence === 'number'));
});

test('Go stdlib/external imports stay unresolved (honest)', async () => {
  const graph = await analyze({ 'go.mod': 'module example.com/app\n', 'a.go': 'package main\nimport "fmt"\nfunc f() { fmt.Println("x") }\n' });
  const imp = graph.edges.find(e => e.label === 'imports' && e.source === 'file:a.go');
  assert.equal(imp, undefined, 'fmt is external, no local file edge');
});