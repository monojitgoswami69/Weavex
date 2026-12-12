import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('Python import roots isolate sibling services, block private cross-app imports, and report ambiguity', async () => {
  const files = {
    'services/billing/pyproject.toml': '[project]\nname = "billing"\ndependencies = ["fastapi"]\n',
    'services/billing/main.py': 'from fastapi import FastAPI\nfrom routes.items import list_items\nfrom services.orders.orders_secret import secret_fn\n\napp = FastAPI()\n\ndef run():\n    return list_items()\n',
    'services/billing/routes/__init__.py': '',
    'services/billing/routes/items.py': 'def list_items():\n    return ["b1"]\n',

    'services/orders/pyproject.toml': '[project]\nname = "orders"\ndependencies = ["fastapi"]\n',
    'services/orders/main.py': 'from fastapi import FastAPI\nfrom routes.items import list_items\n\napp = FastAPI()\n\ndef run():\n    return list_items()\n',
    'services/orders/routes/__init__.py': '',
    'services/orders/routes/items.py': 'def list_items():\n    return ["o1"]\n',
    'services/orders/orders_secret.py': 'def secret_fn():\n    return 42\n',

    // Two valid import roots for one app: package root (services/multi) and src root (services/multi/src)
    'services/multi/pyproject.toml': '[project]\nname = "multi"\n[tool.setuptools.packages.find]\nwhere = ["src"]\n',
    'services/multi/shared.py': 'VALUE = 1\n',
    'services/multi/src/shared.py': 'VALUE = 2\n',
    'services/multi/src/consumer.py': 'import shared\n',
  };

  const graph = await analyze(files);
  const imports = graph.edges.filter((e) => e.label === 'imports');

  assert.ok(imports.some((e) => e.source === 'file:services/billing/main.py' && e.target === 'file:services/billing/routes/items.py'));
  assert.ok(!imports.some((e) => e.source === 'file:services/billing/main.py' && e.target === 'file:services/orders/routes/items.py'));
  assert.ok(imports.some((e) => e.source === 'file:services/orders/main.py' && e.target === 'file:services/orders/routes/items.py'));
  assert.ok(!imports.some((e) => e.source === 'file:services/billing/main.py' && e.target === 'file:services/orders/orders_secret.py'));

  const scopeBlocked = graph.unresolved.find(
    (u) => u.kind === 'import' && u.file === 'services/billing/main.py' && u.name === 'services.orders.orders_secret'
  );
  assert.ok(scopeBlocked, 'cross-app private Python import should be reported in unresolved');
  assert.equal(scopeBlocked.reason, 'application-scope');

  assert.ok(!imports.some((e) => e.source === 'file:services/multi/src/consumer.py'));
  const ambig = graph.unresolved.find(
    (u) => u.kind === 'import' && u.file === 'services/multi/src/consumer.py' && u.name === 'shared'
  );
  assert.ok(ambig, 'ambiguous multi-root Python import should be reported rather than guessed');
  assert.equal(ambig.reason, 'ambiguous');
  assert.ok(Array.isArray(ambig.candidates) && ambig.candidates.includes('services/multi/shared.py') && ambig.candidates.includes('services/multi/src/shared.py'));
});

test('non-production global override excludes production call targets and scopes patches to compatible entry callers', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'override-app', type: 'module' }),
    'src/client.ts': '"use client";\nexport async function loadHome() { return fetch("/api/home"); }\n',
    'src/server-helper.ts': 'export async function fetchInternal() { return fetch("http://localhost:3000/ok"); }\n',
    'scripts/node-runner.ts': 'import "./node-fixture";\nimport { fetchInternal } from "../src/server-helper";\nexport function main() { return fetchInternal(); }\n',
    'scripts/node-fixture.ts': 'globalThis.fetch = function fakeFetch() { return Promise.resolve(null as any); };\n',
  };

  const graph = await analyze(files);
  const callsToFixture = graph.edges.filter(
    (e) => e.label === 'calls' && String(e.target).includes('node-fixture.ts')
  );
  assert.equal(callsToFixture.length, 0, 'production/server/client callers must never get calls edges to non-production overrides');

  const overrideRec = graph.unresolved.find(
    (u) => u.kind === 'test-override' && u.file === 'scripts/node-fixture.ts' && !u.override
  );
  assert.ok(overrideRec, 'global override record must be tracked in graph.unresolved');

  const patches = graph.edges.filter((e) => e.label === 'patches' && e.source.includes('node-fixture.ts'));
  assert.ok(
    patches.some((e) => e.target === 'function:src/server-helper.ts:fetchInternal'),
    'compatible Node/universal caller sharing an entry with the fixture should receive a patches edge'
  );
  assert.ok(
    !patches.some((e) => e.target === 'function:src/client.ts:loadHome'),
    'browser runtime client must not receive a patches edge from a Node-only script fixture'
  );
});
