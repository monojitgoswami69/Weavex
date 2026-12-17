import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/commands/trace.mjs';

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

const TRACE = {
  count: 1,
  traces: [{
    route: { id: 'route:src/routes.mjs:GET /api/users', name: 'GET /api/users', type: 'route', method: 'GET', path: '/api/users', file: 'src/routes.mjs', line: 5 },
    callers: [{ id: 'component:src/UserList.jsx:UserList', name: 'UserList', type: 'component', file: 'src/UserList.jsx', line: 20 }],
    handlers: [{ id: 'function:src/handlers.mjs:getUsers', name: 'getUsers', type: 'function', file: 'src/handlers.mjs', line: 10 }],
    downstream: [{ id: 'table:src/db.mjs:users', name: 'users', type: 'table', file: 'src/db.mjs', line: 3, via: 'reads_from' }],
  }],
};

function makeCtx({ positional = ['/api/users'], asJson = false, result = TRACE } = {}) {
  const calls = [];
  const fmt = makeFmt();
  const executeMcpTool = async (root, name, argsObj) => { calls.push({ name, args: argsObj }); return result; };
  const ctx = {
    root: '/repo', args: [], positional,
    flagValue: () => undefined,
    fmt, asJson, executeMcpTool,
    openStore: () => ({ load: () => null, close() {} }),
    resolve: (p) => p,
  };
  return { ctx, calls, fmt };
}

test('trace formats frontend -> handler -> downstream (human)', async () => {
  const { ctx, calls, fmt } = makeCtx();
  await run(ctx);
  const text = fmt.lines.join('\n');
  assert.match(text, /\/api\/users/);
  assert.match(text, /UserList/);
  assert.match(text, /src\/UserList\.jsx:20/);
  assert.match(text, /getUsers/);
  assert.match(text, /src\/handlers\.mjs:10/);
  assert.match(text, /users/);
  assert.match(text, /reads_from/);
  assert.equal(calls[0].name, 'trace_request');
  assert.equal(calls[0].args.routeOrSymbol, '/api/users');
});

test('trace --json dumps the result', async () => {
  const { ctx } = makeCtx({ asJson: true });
  const out = await captureLog(() => run(ctx));
  const obj = JSON.parse(out[0]);
  assert.equal(obj.count, 1);
  assert.equal(obj.traces[0].route.path, '/api/users');
  assert.equal(obj.traces[0].callers[0].name, 'UserList');
  assert.equal(obj.traces[0].downstream[0].via, 'reads_from');
});

test('trace rejects missing target with usage', async () => {
  const { ctx } = makeCtx({ positional: [] });
  await assert.rejects(() => run(ctx), /usage: weavex trace/);
});

test('trace throws on tool error (no route)', async () => {
  const { ctx } = makeCtx({ result: { error: 'No route matching "/nope" found' } });
  await assert.rejects(() => run(ctx), /No route matching/);
});

test('trace handles empty traces gracefully', async () => {
  const { ctx, fmt } = makeCtx({ result: { count: 0, traces: [] } });
  await run(ctx);
  assert.match(fmt.lines.join('\n'), /No request traces found/);
});