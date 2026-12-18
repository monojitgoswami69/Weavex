import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { structural } from '../src/structural.mjs';
import { resolveTypeScript } from '../src/typescript.mjs';

const resolve = async (files) => resolveTypeScript(files, await structural(files));
const entryFor = (graph, file, callee) => graph.unresolved.find((entry) => entry.file === file && entry.callee === callee);

// Fix 2 (HIGH noise): a multi-line callee (`users.map(function(user){\n…\n}).join`)
// must be normalized to a clean single-line member name, never raw source text.
test('normalizes multi-line callees to a clean single-line member name', async () => {
  const files = {
    'a.js': "export function f(users) {\n  return users.map(function (user) {\n    return '<li>' + user.name + '</li>';\n  }).join(',');\n}",
  };
  const graph = await resolve(files);
  const entries = graph.unresolved.filter((entry) => entry.file === 'a.js');
  assert.ok(entries.every((entry) => !/[\r\n]/.test(entry.callee)), 'no callee contains a newline');
  // Only the outermost call of the chain is listed (member-chain dedup).
  assert.equal(entries.length, 1);
  assert.equal(entries[0].callee, 'users.map(...).join');
});

// Fix 3 (HIGH noise): member-chain inflation collapses to the outermost call.
test('dedupes a member chain to the outermost call', async () => {
  const files = { 'chain.js': 'export function g(s) { return s.trim().split(",").map((x) => x); }' };
  const graph = await resolve(files);
  const entries = graph.unresolved.filter((entry) => entry.file === 'chain.js');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].callee, 's.trim(...).split(...).map');
});

// Fix 3: argument calls are independent sites and are kept (not chain-deduped).
test('keeps independent argument calls while deduping chains', async () => {
  const files = { 'args.js': 'export function g(a, b) { return outer(a.trim(), b.split(",")); }' };
  const graph = await resolve(files);
  const callees = graph.unresolved.filter((entry) => entry.file === 'args.js').map((entry) => entry.callee).sort();
  // outer(...) is the outermost; a.trim() and b.split() are arguments -> kept.
  assert.ok(callees.includes('a.trim'));
  assert.ok(callees.includes('b.split'));
});

// Fix 3: every unresolved call site carries a category; require/builtin are not
// counted as actionable internal-miss.
test('classifies unresolved call sites into diagnostic categories', async () => {
  const files = {
    'src/helper.js': 'export const helper = 42;',
    'src/a.js': `import { helper } from './helper';
import { thing } from 'some-external-pkg';
import fs from 'node:fs';
export function f(arr) {
  helper();
  thing();
  fs.readFileSync('x');
  console.log('x');
  require('x');
  arr.map((x) => x);
  missingLocal();
}`,
  };
  const graph = await resolve(files);
  const cat = (callee) => entryFor(graph, 'src/a.js', callee)?.category;
  assert.equal(cat('helper'), 'internal-miss');        // relative project import that failed to map
  assert.equal(cat('thing'), 'external-import');       // bare third-party specifier
  assert.equal(cat('fs.readFileSync'), 'builtin');     // node builtin module
  assert.equal(cat('console.log'), 'builtin');         // builtin global
  assert.equal(cat('require'), 'builtin');             // CJS loader itself
  assert.equal(cat('arr.map'), 'dynamic');             // member on an opaque parameter receiver
  assert.equal(cat('missingLocal'), 'dynamic');        // opaque local, not a project function
  // The actionable bucket excludes builtins and the require loader.
  const internal = graph.unresolved.filter((entry) => entry.category === 'internal-miss');
  assert.ok(internal.every((entry) => entry.callee !== 'require' && !/^console\./.test(entry.callee)));
});

// Fix 3: a tsconfig path alias into the project is internal, not external.
test('treats a project path-alias import as internal rather than external', async () => {
  const files = {
    'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./src/*"]}}}',
    'src/api.js': 'export const api = { quiz: { get: null } };',
    'src/page.js': "import { api } from '@/api';\nexport function load() { api.quiz.get(1); }",
  };
  const graph = await analyze(files);
  const entry = graph.unresolved.find((e) => e.file === 'src/page.js' && /api\.quiz\.get/.test(e.callee ?? ''));
  assert.ok(entry, 'api.quiz.get call site listed');
  assert.equal(entry.category, 'internal-miss');
});
