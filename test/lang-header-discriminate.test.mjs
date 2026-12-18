import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage, looksLikeCpp, extraLanguageFor } from '../src/multilang.mjs';
import { structural } from '../src/structural.mjs';

// Fix 1: content-aware .h discrimination. Extension-only routing stays C by
// default (registry contract); source sniffing routes C++ headers to cpp.
test('extraLanguageFor keeps the extension default for .h', () => {
  assert.equal(extraLanguageFor('a.h'), 'c');
  assert.equal(extraLanguageFor('a.cpp'), 'cpp');
});

test('looksLikeCpp detects C++ markers and ignores comments/strings', () => {
  for (const src of [
    'class Foo {};',
    'namespace app { void f(); }',
    'template<typename T> struct S {};',
    'struct S { public: void f(); };',
    'void f() noexcept;',
    'using X = int;',
    'std::vector<int> v;',
    '#include <vector>',
    '#include <cstdio>',
    'extern "C" { void f(); }',
    'constexpr int x = 1;',
    'enum class Color { Red };',
  ]) assert.equal(looksLikeCpp(src), true, src);
  for (const src of [
    'struct Point { int x; int y; };',
    'typedef struct { int n; char data[]; } sds;',   // C99 flexible array member
    '#include <stdio.h>\nint f(void);',
    '// class Foo in a comment\nstruct S { int x; };',
    '/* namespace */ struct S { int x; };',
    'const char *s = "class namespace";',
    '#ifndef SDS_H\n#define SDS_H\nstruct sdshdr8 { unsigned char len; char buf[]; };\n#endif',
  ]) assert.equal(looksLikeCpp(src), false, src);
});

test('detectLanguage routes .h by content, leaves other extensions alone', () => {
  assert.equal(detectLanguage('core.h', 'namespace fmt { class basic_specs {}; }'), 'cpp');
  assert.equal(detectLanguage('sds.h', 'struct sdshdr8 { unsigned char len; char buf[]; };'), 'c');
  assert.equal(detectLanguage('a.c', 'class Foo {};'), 'c');     // .c never promoted
  assert.equal(detectLanguage('a.cpp', 'int x;'), 'cpp');
  assert.equal(detectLanguage('a.go', 'package main'), 'go');
  assert.equal(detectLanguage('a.js', 'class Foo {}'), null);
});

test('structural parses a C++ .h with the cpp engine and a pure-C .h with the c engine', async () => {
  const graph = await structural({
    'cpphdr.h': 'namespace app { class Svc : public Base { public: void run() {} }; }',
    'chdr.h': 'struct Point { int x; int y; };',
    'use.cpp': '#include "cpphdr.h"\n#include "chdr.h"\n',
  });
  // cpp engine: namespace-qualified class node + method, inheritance to external Base.
  const svc = graph.nodes.find(n => n.type === 'class' && n.name === 'Svc' && n.file === 'cpphdr.h');
  assert.ok(svc, 'C++ header class extracted with cpp grammar');
  assert.equal(svc.id, 'class:cpphdr.h:app.Svc');
  assert.ok(graph.nodes.some(n => n.type === 'function' && n.name === 'run' && n.file === 'cpphdr.h'));
  assert.ok(graph.edges.some(e => e.label === 'extends' && e.source === svc.id && e.target === 'external:cpp:Base'));
  // c engine: plain struct node, no namespace qualification.
  const point = graph.nodes.find(n => n.type === 'class' && n.name === 'Point' && n.file === 'chdr.h');
  assert.ok(point, 'pure-C header struct stays on the c engine');
  assert.equal(point.id, 'class:chdr.h:Point');
  // include wiring resolves both headers.
  assert.ok(graph.edges.some(e => e.label === 'imports' && e.source === 'file:use.cpp' && e.target === 'file:cpphdr.h'));
  assert.ok(graph.edges.some(e => e.label === 'imports' && e.source === 'file:use.cpp' && e.target === 'file:chdr.h'));
});