import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/commands/why.mjs';

// Fake formatter: passthrough styling, captures print() lines.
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

// Temporarily capture console.log for --json, restoring afterwards.
async function captureLog(fn) {
  const original = console.log;
  const out = [];
  console.log = (...a) => { out.push(a.join(' ')); };
  try { await fn(); } finally { console.log = original; }
  return out;
}

const NODE = { id: 'function:src/auth.mjs:getAuthUser', name: 'getAuthUser', type: 'function', file: 'src/auth.mjs', line: 12 };
const METRICS = { fanIn: 7, fanOut: 3, degree: 10, centrality: 0.8, complexity: 6, tested: false, confidence: 0.9 };
const ASSESS = {
  symbol: NODE.id, name: 'getAuthUser', riskScore: 62, verdict: 'high', reviewRequired: true,
  blastTotal: 14, crossService: 2, untestedAffected: 9, possiblePaths: 3,
  factors: { blast: 0.28, hub: 0.8, cross: 0.4, testGap: 0.9, uncertainty: 0.21, complexity: 0.3 },
  recommendations: [
    '9 impacted production symbol(s) have no linked tests — add or run coverage before changing.',
    '"getAuthUser" is a high-centrality hub — stage the change and keep a compatible shim.',
  ],
};
const DEPENDENTS = {
  id: NODE.id, count: 2, total: 2, truncated: false,
  items: [
    { label: 'calls', provenance: 'RESOLVED', confidence: 0.95, node: { id: 'function:src/api.mjs:loginHandler', name: 'loginHandler', type: 'function', file: 'src/api.mjs', line: 30 } },
    { label: 'calls', provenance: 'EXTRACTED', confidence: 0.9, node: { id: 'function:src/api.mjs:sessionMiddleware', name: 'sessionMiddleware', type: 'function', file: 'src/api.mjs', line: 44 } },
  ],
};
const DEPENDENCIES = {
  id: NODE.id, count: 1, total: 1, truncated: false,
  items: [
    { label: 'calls', provenance: 'EXTRACTED', confidence: 0.9, node: { id: 'function:src/db.mjs:findUser', name: 'findUser', type: 'function', file: 'src/db.mjs', line: 8 } },
  ],
};

function makeCtx({ positional = ['getAuthUser'], flags = {}, asJson = false, overrides = {} } = {}) {
  const calls = [];
  const fmt = makeFmt();
  const executeMcpTool = async (root, name, argsObj) => {
    calls.push({ name, args: argsObj });
    if (overrides[name]) return overrides[name];
    switch (name) {
      case 'get_node': return { node: NODE, metrics: METRICS, incomingCount: 2, outgoingCount: 1 };
      case 'assess_change': return ASSESS;
      case 'get_dependents': return DEPENDENTS;
      case 'get_dependencies': return DEPENDENCIES;
      default: return { error: `unexpected tool ${name}` };
    }
  };
  const ctx = {
    root: '/repo', args: [], positional,
    flagValue: (name) => flags[name],
    fmt, asJson, executeMcpTool,
    openStore: () => ({ load: () => null, close() {} }),
    resolve: (p) => p,
  };
  return { ctx, calls, fmt };
}

test('why composes identity, risk, callers and callees (human)', async () => {
  const { ctx, calls, fmt } = makeCtx();
  await run(ctx);
  const text = fmt.lines.join('\n');
  assert.match(text, /getAuthUser/);
  assert.match(text, /function/);
  assert.match(text, /src\/auth\.mjs:12/);
  assert.match(text, /62\/100/);
  assert.match(text, /HIGH/);
  assert.match(text, /loginHandler/);
  assert.match(text, /findUser/);
  assert.match(text, /high-centrality hub/);
  assert.deepEqual(calls.map((c) => c.name), ['get_node', 'assess_change', 'get_dependents', 'get_dependencies']);
  // Downstream calls use the resolved node ID.
  assert.equal(calls.find((c) => c.name === 'assess_change').args.symbol, NODE.id);
  assert.equal(calls.find((c) => c.name === 'get_dependents').args.id, NODE.id);
  assert.equal(calls.find((c) => c.name === 'get_dependencies').args.id, NODE.id);
});

test('why passes --depth to assess_change and defaults to 3', async () => {
  const { ctx, calls } = makeCtx({ flags: { '--depth': '2' } });
  await run(ctx);
  assert.equal(calls.find((c) => c.name === 'assess_change').args.depth, 2);
  const { ctx: ctx2, calls: calls2 } = makeCtx();
  await run(ctx2);
  assert.equal(calls2.find((c) => c.name === 'assess_change').args.depth, 3);
});

test('why --json dumps the composed dossier', async () => {
  const { ctx } = makeCtx({ asJson: true });
  const out = await captureLog(() => run(ctx));
  const obj = JSON.parse(out[0]);
  assert.equal(obj.identity.name, 'getAuthUser');
  assert.equal(obj.identity.file, 'src/auth.mjs');
  assert.equal(obj.identity.line, 12);
  assert.equal(obj.risk.riskScore, 62);
  assert.equal(obj.risk.verdict, 'high');
  assert.equal(obj.metrics.fanIn, 7);
  assert.equal(obj.callers.items[0].name, 'loginHandler');
  assert.equal(obj.callees.items[0].name, 'findUser');
  assert.equal(obj.neighborhood.incomingCount, 2);
});

test('why rejects missing symbol with usage', async () => {
  const { ctx } = makeCtx({ positional: [] });
  await assert.rejects(() => run(ctx), /usage: weavex why/);
});

test('why handles not-found gracefully with suggestions', async () => {
  const { ctx } = makeCtx({
    overrides: {
      get_node: {
        error: 'Node "getAuthUsr" not found',
        suggestions: [{ name: 'getAuthUser', id: NODE.id }],
        hint: 'Call search_symbols to discover valid node IDs.',
      },
    },
  });
  await assert.rejects(() => run(ctx), (err) => {
    assert.match(err.message, /not found/);
    assert.match(err.message, /getAuthUser/);
    assert.match(err.message, /search_symbols/);
    return true;
  });
});

test('why renders ambiguous candidates as readable identities, not [object Object]', async () => {
  const { ctx } = makeCtx({
    positional: ['query'],
    overrides: {
      get_node: {
        error: 'Ambiguous symbol "query"; use an exact node ID.',
        candidates: [
          { name: 'query', id: 'function:src/lib/server/db.ts:query' },
          { name: 'query', id: 'function:optimized-worker/worker/db.py:query' },
        ],
      },
    },
  });
  await assert.rejects(() => run(ctx), (err) => {
    assert.match(err.message, /Ambiguous symbol/);
    assert.match(err.message, /function:src\/lib\/server\/db\.ts:query/);
    assert.match(err.message, /function:optimized-worker\/worker\/db\.py:query/);
    assert.doesNotMatch(err.message, /\[object Object\]/);
    return true;
  });
});

test('why passes through string candidates unchanged', async () => {
  const { ctx } = makeCtx({
    positional: ['query'],
    overrides: { get_node: { error: 'Ambiguous symbol "query"', candidates: ['function:src/a.ts:query', 'function:src/b.ts:query'] } },
  });
  await assert.rejects(() => run(ctx), (err) => {
    assert.match(err.message, /function:src\/a\.ts:query/);
    assert.doesNotMatch(err.message, /\[object Object\]/);
    return true;
  });
});

test('why rejects invalid --depth', async () => {
  const { ctx } = makeCtx({ flags: { '--depth': '99' } });
  await assert.rejects(() => run(ctx), /--depth/);
});

test('why throws on assess_change tool error', async () => {
  const { ctx } = makeCtx({ overrides: { assess_change: { error: 'Symbol "x" was not found by exact ID or unique name.' } } });
  await assert.rejects(() => run(ctx), /not found/);
});
