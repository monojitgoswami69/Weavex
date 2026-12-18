import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

// Fix 5: extra-language manifests (go.mod / Cargo.toml) must not fall into the
// JS bucket, which previously made a pure-Go repo report typescript="active".
test('pure-Go repo with go.mod reports typescript not-needed (no JS files)', async () => {
  const g = await analyze({
    'go.mod': 'module github.com/gin-gonic/gin\n\ngo 1.21\n',
    'gin.go': 'package gin\ntype Engine struct{}\nfunc New() *Engine { return &Engine{} }\n',
  }, null, null, { analysisMode: 'full' });
  assert.equal(g.analysis.engines.typescript, 'not-needed');
  assert.equal(g.analysis.engines.python, 'not-needed');
  assert.ok(!g.diagnostics.some(d => d.file === 'go.mod'), 'go.mod is not parsed as JS');
});

test('pure-Rust repo with Cargo.toml reports typescript/python not-needed', async () => {
  const g = await analyze({
    'Cargo.toml': '[package]\nname="anyhow"\nversion="1.0.0"\n',
    'src/lib.rs': 'pub struct Error;\npub fn f() {}\n',
  }, null, null, { analysisMode: 'full' });
  assert.equal(g.analysis.engines.typescript, 'not-needed');
  assert.equal(g.analysis.engines.python, 'not-needed');
});

test('a real JS file alongside go.mod still engages the JS engine', async () => {
  const g = await analyze({
    'go.mod': 'module example.com/app\n',
    'a.go': 'package main\nfunc main() {}\n',
    'doc/app.js': 'export function run() { return 1; }\n',
  }, null, null, { analysisMode: 'structural' });
  assert.equal(g.analysis.engines.typescript, 'skipped'); // structural mode skips TS compiler
  assert.ok(g.nodes.some(n => n.type === 'function' && n.name === 'run' && n.file === 'doc/app.js'));
});

test('manifests remain available for module/crate resolution but are not JS source', async () => {
  const g = await analyze({
    'go.mod': 'module example.com/app\n',
    'main.go': 'package main\nimport "example.com/app/util"\nfunc main() { util.Helper() }\n',
    'util/util.go': 'package util\nfunc Helper() {}\n',
  }, null, null, { analysisMode: 'structural' });
  // go.mod-aware import resolution still works (manifest read by the Go engine).
  assert.ok(g.edges.some(e => e.label === 'imports' && e.source === 'file:main.go' && e.target === 'file:util/util.go'));
  assert.equal(g.analysis.engines.typescript, 'not-needed');
});