import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { EXTRA_LANGS, extraLanguageFor } from '../src/multilang.mjs';
import { isSourceCodeFile, SAFE_BASENAMES } from '../src/intake.mjs';

test('intake eligibility gate admits the new languages and their manifests', () => {
  for (const f of ['a.go', 'A.java', 'a.rs', 'a.c', 'a.h', 'a.cpp', 'a.cc', 'a.hpp']) {
    assert.equal(isSourceCodeFile(f), true, `${f} must be eligible for intake`);
  }
  assert.ok(SAFE_BASENAMES.has('go.mod'));
  assert.ok(SAFE_BASENAMES.has('Cargo.toml'));
});

test('registry exposes all five fundamental languages', () => {
  assert.deepEqual(Object.keys(EXTRA_LANGS).sort(), ['c', 'cpp', 'go', 'java', 'rust']);
  assert.equal(extraLanguageFor('a.go'), 'go');
  assert.equal(extraLanguageFor('A.java'), 'java');
  assert.equal(extraLanguageFor('a.c'), 'c');
  assert.equal(extraLanguageFor('a.h'), 'c');
  assert.equal(extraLanguageFor('a.cpp'), 'cpp');
  assert.equal(extraLanguageFor('a.rs'), 'rust');
});

test('full analyze() pipeline extracts a polyglot repo (Go/Java/C/C++/Rust)', async () => {
  const files = {
    'go.mod': 'module example.com/app\n',
    'svc.go': 'package main\nfunc GoFn() {}\n',
    'Svc.java': 'package com.app;\npublic class Svc { public void run() {} }\n',
    'lib.c': 'int cfn(int x){ return x; }\n',
    'lib.cpp': 'class CppSvc { public: void run() {} };\n',
    'Cargo.toml': '[package]\nname="app"\n',
    'src/main.rs': 'pub struct RsSvc { x: i32 }\npub fn rsfn() {}\n',
  };
  const graph = await analyze(files);
  const has = (type, name) => graph.nodes.some(n => n.type === type && n.name === name);
  assert.ok(has('function', 'GoFn'), 'Go function');
  assert.ok(has('class', 'Svc'), 'Java class');
  assert.ok(has('function', 'run'), 'Java method');
  assert.ok(has('function', 'cfn'), 'C function');
  assert.ok(has('class', 'CppSvc'), 'C++ class');
  assert.ok(has('class', 'RsSvc'), 'Rust struct');
  assert.ok(has('function', 'rsfn'), 'Rust function');
  // every edge carries provenance + confidence; every symbol node carries metrics
  assert.ok(graph.edges.every(e => e.provenance && typeof e.confidence === 'number'));
  const goFn = graph.nodes.find(n => n.name === 'GoFn');
  assert.ok(goFn.metadata.metrics, 'metrics attached to Go symbol');
});

test('external imports are labelled by language ecosystem, not always npm', async () => {
  const files = {
    'go.mod': 'module example.com/x\n',
    'a.go': 'package main\nimport "fmt"\nfunc F() { fmt.Println("hi") }\n',
    'm.rs': 'use serde::Serialize;\npub fn g() {}\n',
    'Cargo.toml': '[package]\nname="x"\n',
  };
  const graph = await analyze(files);
  const ext = graph.nodes.filter(n => n.type === 'external_package');
  assert.ok(ext.some(n => n.id === 'extpkg:go:fmt'), 'Go stdlib fmt labelled go ecosystem');
  assert.ok(ext.some(n => n.id === 'extpkg:cargo:serde'), 'Rust crate serde labelled cargo ecosystem');
  assert.ok(!ext.some(n => n.id === 'extpkg:npm:fmt'), 'fmt must NOT be labelled npm');
});
