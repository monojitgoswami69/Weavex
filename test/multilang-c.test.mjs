import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import cfg from '../src/lang/c.mjs';
import { buildCallHeritageEdges } from '../src/multilang.mjs';

// Load the project's web-tree-sitter + bundled C wasm (same runtime as structural.mjs).
const require = createRequire(new URL('../package.json', import.meta.url));
const { Language, Parser } = await import(require.resolve('web-tree-sitter'));
await Parser.init();
const WASM = path.dirname(require.resolve('tree-sitter-wasms/package.json')) + '/out';
const parser = new Parser();
parser.setLanguage(await Language.load(path.join(WASM, 'tree-sitter-c.wasm')));
const extract = (file, src) => {
  const tree = parser.parse(src);
  try { return cfg.extract(file, src, tree.rootNode); }
  finally { tree.delete(); }
};

test('C engine config matches the multilang contract', () => {
  assert.equal(cfg.id, 'c');
  assert.deepEqual(cfg.extensions, ['.c', '.h']);
  assert.equal(typeof cfg.extract, 'function');
  assert.equal(typeof cfg.resolveImport, 'function');
});

test('extracts functions, includes and calls from the reference sample', () => {
  const src = '#include <stdio.h>\n#include "local.h"\nint helper(int x){ if(x){return 1;} return 0; }\nint main(){ helper(1); printf("x"); return 0; }\n';
  const facts = extract('main.c', src);
  assert.deepEqual(facts.definitions, [
    { id: 'function:main.c:helper', name: 'helper', type: 'function', file: 'main.c', line: 3, endLine: 3, _parent: 'file:main.c' },
    { id: 'function:main.c:main', name: 'main', type: 'function', file: 'main.c', line: 4, endLine: 4, _parent: 'file:main.c' },
  ]);
  assert.deepEqual(facts.imports, [
    { specifier: '<stdio.h>', system: true },
    { specifier: 'local.h' },
  ]);
  assert.deepEqual(facts.calls, [
    { callee: 'helper', line: 4, source: 'function:main.c:main' },
    { callee: 'printf', line: 4, source: 'function:main.c:main' },
  ]);
  assert.deepEqual(facts.heritage, []);
});

test('unwraps pointer and parenthesized declarators; skips prototypes', () => {
  const src = 'int *ptrfn(int x){ return 0; }\nint (paren)(void){ return 0; }\nstatic inline int add(int a, int b){ return a+b; }\nint proto(int x);\n';
  const facts = extract('decl.c', src);
  const names = facts.definitions.map(d => d.name).sort();
  assert.deepEqual(names, ['add', 'paren', 'ptrfn']);
  assert.ok(facts.definitions.every(d => d.type === 'function'));
  assert.ok(!names.includes('proto'), 'prototype is a declaration, not a definition');
});

test('extracts struct definitions once, not at usage sites', () => {
  const src = 'struct Point;\nstruct Point { int x; int y; };\nstruct Point make(void){ struct Point p; p.x = 1; return p; }\n';
  const facts = extract('point.c', src);
  const classes = facts.definitions.filter(d => d.type === 'class');
  assert.deepEqual(classes, [
    { id: 'class:point.c:Point', name: 'Point', type: 'class', file: 'point.c', line: 2, endLine: 2, _parent: 'file:point.c' },
  ]);
  assert.ok(facts.definitions.some(d => d.type === 'function' && d.name === 'make'));
});

test('anonymous typedef structs are skipped; named typedef structs extracted', () => {
  const src = 'typedef struct { int z; } Anon;\ntypedef struct Named { int z; } Named;\n';
  const facts = extract('typedef.c', src);
  const classes = facts.definitions.filter(d => d.type === 'class');
  assert.deepEqual(classes.map(d => d.name), ['Named']);
});

test('call source follows the enclosing function through nested blocks', () => {
  const src = 'int leaf(void){ return 7; }\nint top(void){ if(1){ leaf(); } return leaf(); }\n';
  const facts = extract('nested.c', src);
  assert.deepEqual(facts.calls, [
    { callee: 'leaf', line: 2, source: 'function:nested.c:top' },
    { callee: 'leaf', line: 2, source: 'function:nested.c:top' },
  ]);
});

test('indirect calls (function pointers, field calls) are not extracted', () => {
  const src = 'struct S { int (*fp)(int); };\nvoid run(struct S s, void (*cb)(int)){ cb(1); (*cb)(2); s.fp(3); }\n';
  const facts = extract('indirect.c', src);
  assert.deepEqual(facts.calls, [
    { callee: 'cb', line: 2, source: 'function:indirect.c:run' },
  ]);
  assert.deepEqual(facts.definitions.filter(d => d.type === 'class').map(d => d.name), ['S']);
});

test('header files extract inline functions and system includes', () => {
  const src = '#ifndef LOCAL_H\n#define LOCAL_H\n#include <stddef.h>\nint proto(int x);\nstatic inline int inc(int v){ return v+1; }\n#endif\n';
  const facts = extract('local.h', src);
  assert.deepEqual(facts.definitions.map(d => `${d.type}:${d.name}`), ['function:inc']);
  assert.deepEqual(facts.imports, [{ specifier: '<stddef.h>', system: true }]);
  assert.deepEqual(facts.calls, []);
});

test('empty/comment-only files yield empty facts', () => {
  assert.deepEqual(extract('empty.c', '/* nothing here */\n'), { definitions: [], imports: [], calls: [], heritage: [] });
});

test('resolveImport resolves quoted includes relative to the including file', () => {
  const files = { 'src/local.h': '', 'src/main.c': '', 'src/sub/other.h': '', 'src/b/x.h': '', 'local.h': '' };
  assert.equal(cfg.resolveImport('src/main.c', 'local.h', files), 'src/local.h'); // relative wins over root
  assert.equal(cfg.resolveImport('main.c', 'local.h', files), 'local.h');
  assert.equal(cfg.resolveImport('src/main.c', 'sub/other.h', files), 'src/sub/other.h');
  assert.equal(cfg.resolveImport('src/a/main.c', '../b/x.h', files), 'src/b/x.h');
  assert.equal(cfg.resolveImport('src/main.c', './local.h', files), 'src/local.h');
});

test('resolveImport falls back to the repo root', () => {
  const files = { 'include/common.h': '', 'src/main.c': '' };
  assert.equal(cfg.resolveImport('src/main.c', 'include/common.h', files), 'include/common.h');
  assert.equal(cfg.resolveImport('src/deep/main.c', 'include/common.h', files), 'include/common.h');
});

test('resolveImport returns null for system and missing includes', () => {
  const files = { 'src/main.c': '', 'src/stdio.h': '', 'stdio.h': '' };
  assert.equal(cfg.resolveImport('src/main.c', '<stdio.h>', files), null); // system even if a same-named file exists
  assert.equal(cfg.resolveImport('src/main.c', 'nope.h', files), null);
  assert.equal(cfg.resolveImport('main.c', '../outside.h', { 'outside.h': '' }), null); // outside the repo
  assert.equal(cfg.resolveImport('src/main.c', '', files), null);
});

test('facts compose with buildCallHeritageEdges (EXTRACTED/INFERRED)', () => {
  const aSrc = '#include "b.h"\nint main(void){ helper(1); local(); return 0; }\nint local(void){ return 0; }\n';
  const bHeader = 'int helper(int x);\n';
  const bSrc = 'int helper(int x){ return x; }\n';
  const files = { 'a.c': aSrc, 'b.h': bHeader, 'b.c': bSrc };
  const facts = { 'a.c': extract('a.c', aSrc), 'b.h': extract('b.h', bHeader), 'b.c': extract('b.c', bSrc) };
  const edges = buildCallHeritageEdges(facts, files);
  const helperEdge = edges.find(e => e.label === 'calls' && e.target === 'function:b.c:helper');
  assert.ok(helperEdge, 'cross-file unique-name call resolved');
  assert.equal(helperEdge.source, 'function:a.c:main');
  assert.equal(helperEdge.provenance, 'INFERRED');
  const localEdge = edges.find(e => e.label === 'calls' && e.target === 'function:a.c:local');
  assert.ok(localEdge, 'same-file call resolved');
  assert.equal(localEdge.provenance, 'EXTRACTED');
  assert.equal(cfg.resolveImport('a.c', 'b.h', files), 'b.h');
});
