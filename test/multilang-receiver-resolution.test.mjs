import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';

const calls = (g) => g.edges.filter(e => e.label === 'calls');
const unresolved = (g, reason) => (g.unresolved ?? []).filter(u => u.kind === 'call' && (!reason || u.reason === reason));

// Fix 2a: an external/stdlib receiver must never bind a local namesake.
test('Go: os.Stat is external even when a local Stat struct exists', async () => {
  const g = await structural({
    'go.mod': 'module example.com/app\n',
    'a.go': 'package main\nimport "os"\ntype Stat struct{ X int }\nfunc f() { os.Stat("x") }\n',
  });
  assert.ok(!calls(g).some(e => e.target.endsWith(':Stat')), 'no call edge to the local Stat namesake');
  assert.ok(unresolved(g, 'external').some(u => u.callee === 'Stat' && /go-external-package:os/.test(u.detail ?? '')));
});

test('Go: call-result receiver on an external package stays unresolved (exec..Output)', async () => {
  const g = await structural({
    'go.mod': 'module example.com/app\n',
    'a.go': 'package main\nimport "os/exec"\nfunc f() { exec.CommandContext("x").Output() }\n',
  });
  assert.ok(!calls(g).some(e => e.target.endsWith('.Output') || e.target.endsWith(':Output')));
});

test('Java: java.lang and imported-external receivers are not bound locally', async () => {
  const g = await structural({
    'A.java': 'package com.app;\nimport java.util.List;\nclass A { void f() { System.out.println("x"); List.size(); } }\n',
    'List.java': 'package com.app;\nclass List { void size() {} }\n',
  });
  // System.out.println -> java.lang external; List.size -> imported java.util.List external,
  // must NOT bind the local com.app.List namesake.
  assert.ok(!calls(g).some(e => e.target.endsWith(':List.size')), 'external import not bound to local List');
  assert.ok(unresolved(g, 'external').some(u => u.callee === 'size'));
});

test('C++: std:: qualifier and libc names are external, not bound to test mocks', async () => {
  const g = await structural({
    'src/os.cc': '#include <cstdio>\nvoid f() { std::error_code ec; fopen("x"); }\n',
    'test/posix-mock.cc': 'int fopen(const char* p) { return 0; }\n',
  });
  assert.ok(!calls(g).some(e => e.target.includes('posix-mock')), 'libc fopen not bound to the test mock');
  assert.ok(!calls(g).some(e => e.target.endsWith(':error_code')), 'std::error_code not bound locally');
  assert.ok(unresolved(g, 'external').some(u => u.callee === 'fopen'));
});

test('Rust: std prelude scoped call and unrelated-receiver method are not bound', async () => {
  const g = await structural({
    'Cargo.toml': '[package]\nname="app"\n',
    'src/chain.rs': 'pub struct Chain;\nimpl Chain { pub fn next(&self) {} }\n',
    'build.rs': 'fn main() { let rustc = 1; rustc.next(); }\n',
    'src/x.rs': 'fn f() { Default::default(); }\n',
  });
  assert.ok(!calls(g).some(e => e.file === 'build.rs' && e.target.endsWith(':Chain.next')), 'rustc.next not bound to Chain.next');
  assert.ok(!calls(g).some(e => e.file === 'src/x.rs' && e.target.endsWith(':Chain.default')));
  assert.ok(unresolved(g).some(u => u.file === 'src/x.rs' && u.callee === 'default'));
});

// Fix 2b: ambiguous names prefer the same-file / same-package candidate.
test('Go: ambiguous callee resolves to the same-file definition', async () => {
  const g = await structural({
    'go.mod': 'module example.com/app\n',
    'p/call.go': 'package p\nfunc Run() {}\nfunc C() { Run() }\n',
    'p/other.go': 'package p\nfunc Run() {}\n',
  });
  const e = calls(g).find(x => x.file === 'p/call.go' && x.target.endsWith(':Run'));
  assert.ok(e, 'same-file Run resolved despite ambiguity');
  assert.equal(e.target, 'function:p/call.go:Run');
  assert.equal(e.provenance, 'EXTRACTED');
});

test('Java: same-file addPaginationModel-style call recovered across ambiguous names', async () => {
  const g = await structural({
    'OwnerController.java': 'package com.app;\nclass OwnerController { void addPaginationModel() {} void processFindForm() { addPaginationModel(); } }\n',
    'VetController.java': 'package com.app;\nclass VetController { void addPaginationModel() {} }\n',
  });
  const e = calls(g).find(x => x.file === 'OwnerController.java' && x.target.endsWith('.addPaginationModel'));
  assert.ok(e, 'same-file ambiguous call recovered');
  assert.equal(e.target, 'function:OwnerController.java:OwnerController.addPaginationModel');
});

// Fix 2d: dropped/ambiguous/external calls are logged, not silent.
test('ambiguous cross-file calls with no preference are logged unresolved', async () => {
  const g = await structural({
    'go.mod': 'module example.com/app\n',
    'p1/a.go': 'package p1\nfunc Run() {}\n',
    'p2/b.go': 'package p2\nfunc Run() {}\n',
    'p3/c.go': 'package p3\nfunc C() { Run() }\n',
  });
  assert.ok(!calls(g).some(e => e.file === 'p3/c.go' && e.target.endsWith(':Run')), 'truly ambiguous call not guessed');
  assert.ok(unresolved(g, 'ambiguous').some(u => u.file === 'p3/c.go' && u.callee === 'Run'));
});

// Preserve existing strengths: Go nested selectors and same-file closures.
test('Go nested selector p.Compose.Down still resolves via receiver class hint', async () => {
  const g = await structural({
    'go.mod': 'module example.com/app\n',
    'docker/docker.go': 'package docker\ntype Compose struct{}\nfunc (c *Compose) Down() {}\n',
    'cmd/down.go': 'package cmd\nimport "example.com/app/docker"\nfunc f(p *docker.Compose) { p.Compose.Down() }\n',
  });
  // receiver text p.Compose -> last segment Compose matches className Compose.
  const e = calls(g).find(x => x.file === 'cmd/down.go' && x.target.endsWith(':Compose.Down'));
  assert.ok(e, 'nested-selector method call preserved');
});