import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/commands/query.mjs';

function makeFmt() {
  const lines = [];
  const id = (x) => String(x);
  return {
    lines,
    heading: id, bold: id, dim: id, cmd: id,
    sym: { dot: '·', info: 'ℹ', fail: '✖', arrow: '→', ok: '✔', warn: '⚠', check: '✓', diamond: '◆' },
    print: (input) => { lines.push(...(Array.isArray(input) ? input : [input])); },
  };
}

async function captureLog(fn) {
  const original = console.log;
  const out = [];
  console.log = (...a) => { out.push(a.join(' ')); };
  try { await fn(); } finally { console.log = original; }
  return out;
}

const node = (id, name, type, file, line, metrics) => ({ id, name, type, file, line, metadata: { metrics } });
const GRAPH = { nodes: [
  node('function:src/a.mjs:hotFn', 'hotFn', 'function', 'src/a.mjs', 1, { fanIn: 60, fanOut: 2, degree: 62, centrality: 0.9, complexity: 4, tested: false, confidence: 0.9 }),
  node('function:src/b.mjs:coldFn', 'coldFn', 'function', 'src/b.mjs', 2, { fanIn: 3, fanOut: 1, degree: 4, centrality: 0.1, complexity: 2, tested: true, confidence: 0.8 }),
  node('function:src/c.mjs:hotTested', 'hotTested', 'function', 'src/c.mjs', 3, { fanIn: 80, fanOut: 4, degree: 84, centrality: 1.0, complexity: 8, tested: true, confidence: 0.95 }),
  node('class:src/d.mjs:HotClass', 'HotClass', 'class', 'src/d.mjs', 4, { fanIn: 70, fanOut: 3, degree: 73, centrality: 0.85, complexity: 5, tested: false, confidence: 0.7 }),
  node('route:src/r.mjs:GET /x', 'GET /x', 'route', 'src/r.mjs', 5, { fanIn: 1, fanOut: 0, degree: 1, centrality: 0.05, tested: false, confidence: null }),
] };

function makeCtx({ expression, flags = {}, asJson = false, graph = GRAPH } = {}) {
  const positional = Array.isArray(expression) ? expression : (expression ? [expression] : []);
  const fmt = makeFmt();
  let closed = false;
  const openStore = () => ({ load: () => graph, close() { closed = true; } });
  const ctx = {
    root: '/repo', args: [], positional,
    flagValue: (n) => flags[n],
    fmt, asJson,
    executeMcpTool: async () => ({ error: 'not used by query' }),
    openStore, resolve: (p) => p,
  };
  return { ctx, fmt, isClosed: () => closed };
}

const ids = (obj) => obj.results.map((r) => r.id);
const jsonRun = async (opts) => JSON.parse((await captureLog(() => run(makeCtx({ ...opts, asJson: true }).ctx)))[0]);

test('query AND-combines type + metric + untested', async () => {
  const obj = await jsonRun({ expression: 'type:function fanIn>50 untested' });
  assert.deepEqual(ids(obj), ['function:src/a.mjs:hotFn']);
  assert.equal(obj.count, 1);
  assert.equal(obj.total, 1);
});

test('query type filter is case-insensitive', async () => {
  const obj = await jsonRun({ expression: 'type:FUNCTION' });
  assert.equal(obj.total, 3);
});

test('query name~ and file~ substring (case-insensitive)', async () => {
  const obj = await jsonRun({ expression: 'name~hot' });
  assert.deepEqual(ids(obj).sort(), ['class:src/d.mjs:HotClass', 'function:src/a.mjs:hotFn', 'function:src/c.mjs:hotTested'].sort());
  const obj2 = await jsonRun({ expression: 'file~src/a' });
  assert.deepEqual(ids(obj2), ['function:src/a.mjs:hotFn']);
});

test('query tested / untested flags', async () => {
  const obj = await jsonRun({ expression: 'tested' });
  assert.deepEqual(ids(obj).sort(), ['function:src/b.mjs:coldFn', 'function:src/c.mjs:hotTested'].sort());
  const obj2 = await jsonRun({ expression: 'untested' });
  assert.equal(obj2.total, 3);
});

test('query numeric operators >, >=, =, ==, <', async () => {
  assert.deepEqual(ids(await jsonRun({ expression: 'fanIn=60' })), ['function:src/a.mjs:hotFn']);
  assert.deepEqual(ids(await jsonRun({ expression: 'fanIn==60' })), ['function:src/a.mjs:hotFn']);
  assert.deepEqual(ids(await jsonRun({ expression: 'degree>=73' })).sort(), ['class:src/d.mjs:HotClass', 'function:src/c.mjs:hotTested'].sort());
  assert.deepEqual(ids(await jsonRun({ expression: 'centrality>0.5' })).sort(), ['class:src/d.mjs:HotClass', 'function:src/a.mjs:hotFn', 'function:src/c.mjs:hotTested'].sort());
  assert.deepEqual(ids(await jsonRun({ expression: 'complexity<5' })).sort(), ['function:src/a.mjs:hotFn', 'function:src/b.mjs:coldFn'].sort());
});

test('query respects --limit and reports total', async () => {
  const obj = await jsonRun({ expression: 'type:function', flags: { '--limit': '2' } });
  assert.equal(obj.count, 2);
  assert.equal(obj.total, 3);
  assert.equal(obj.results.length, 2);
});

test('query default limit is 25', async () => {
  const nodes = Array.from({ length: 30 }, (_, i) => node(`function:f${i}`, `fn${i}`, 'function', `f${i}.mjs`, i + 1, { fanIn: i, tested: false }));
  const obj = await jsonRun({ expression: 'type:function', graph: { nodes } });
  assert.equal(obj.count, 25);
  assert.equal(obj.total, 30);
});

test('query rejects unknown token with supported list', async () => {
  const { ctx } = makeCtx({ expression: 'type:function bogus' });
  await assert.rejects(() => run(ctx), (err) => {
    assert.match(err.message, /unknown token "bogus"/);
    assert.match(err.message, /type:<t>/);
    assert.match(err.message, /untested/);
    return true;
  });
});

test('query rejects non-numeric metric value', async () => {
  const { ctx } = makeCtx({ expression: 'fanIn>abc' });
  await assert.rejects(() => run(ctx), /numeric/);
});

test('query throws when no graph saved', async () => {
  const { ctx } = makeCtx({ expression: 'type:function', graph: null });
  await assert.rejects(() => run(ctx), /No graph saved\. Run "weavex sync" first\./);
});

test('query rejects empty expression with usage', async () => {
  const { ctx } = makeCtx({ expression: '' });
  await assert.rejects(() => run(ctx), /usage: weavex query/);
});

test('query human output lists rows with metrics', async () => {
  const { ctx, fmt } = makeCtx({ expression: 'type:function fanIn>50 untested' });
  await run(ctx);
  const text = fmt.lines.join('\n');
  assert.match(text, /hotFn/);
  assert.match(text, /src\/a\.mjs:1/);
  assert.match(text, /fanIn 60/);
  assert.match(text, /tested no/);
});

test('query closes the store', async () => {
  const { ctx, isClosed } = makeCtx({ expression: 'type:function' });
  await run(ctx);
  assert.equal(isClosed(), true);
});

test('query accepts a single quoted expression string', async () => {
  const obj = await jsonRun({ expression: ['type:function fanIn>50 untested'] });
  assert.deepEqual(ids(obj), ['function:src/a.mjs:hotFn']);
});