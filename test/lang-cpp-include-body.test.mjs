import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import cfg from '../src/lang/cpp.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const { Language, Parser } = await import(require.resolve('web-tree-sitter'));
await Parser.init();
const WASM = path.dirname(require.resolve('tree-sitter-wasms/package.json')) + '/out';
const parser = new Parser();
parser.setLanguage(await Language.load(path.join(WASM, 'tree-sitter-cpp.wasm')));
const extract = (file, src) => { const t = parser.parse(src); try { return cfg.extract(file, src, t.rootNode); } finally { t.delete(); } };

// Fix 6: include-path resolution tries a top-level include/ directory.
test('cpp resolveImport finds headers under include/', () => {
  const files = { 'include/fmt/format.h': '', 'test/format-test.cc': '' };
  assert.equal(cfg.resolveImport('test/format-test.cc', 'fmt/format.h', files), 'include/fmt/format.h');
  // existing relative / root behaviour is preserved.
  assert.equal(cfg.resolveImport('src/a.cc', 'a.h', { 'src/a.h': '' }), 'src/a.h');
  assert.equal(cfg.resolveImport('a.cc', 'a.h', { 'a.h': '' }), 'a.h');
  // parent-escaping specifiers must not climb out of the include root.
  assert.equal(cfg.resolveImport('main.cc', '../outside.h', { 'outside.h': '' }), null);
  assert.equal(cfg.resolveImport('a.cc', '<vector>', { vector: '' }), null);
});

// Fix 6: class/struct nodes require a body (no fake nodes from usage sites).
test('cpp does not emit a class node for `using Stat = struct stat;`', () => {
  const facts = extract('os.cc', 'using Stat = struct stat;\nstruct Real { int x; };\nclass Fwd;\n');
  const classes = facts.definitions.filter(d => d.type === 'class').map(d => d.name);
  assert.deepEqual(classes, ['Real'], 'only the bodied struct is a node');
  assert.ok(!classes.includes('stat'), 'no fake stat node from the using-declaration');
  assert.ok(!classes.includes('Fwd'), 'no node for a forward declaration');
});

test('cpp class with an empty body is still a node and keeps inheritance', () => {
  const facts = extract('x.cc', 'class Svc : public Base {};\n');
  const svc = facts.definitions.find(d => d.name === 'Svc');
  assert.ok(svc && svc.type === 'class');
  assert.deepEqual(facts.heritage, [{ className: 'Svc', base: 'Base', kind: 'extends' }]);
});