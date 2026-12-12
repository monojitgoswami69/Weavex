import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { impact, normalizeImpactOptions } from '../src/impact.mjs';
import { initStore, openStore } from '../src/store.mjs';
import { analyze } from '../src/analyze.mjs';
import { sync } from '../src/sync.mjs';
import { startServer } from '../src/server.mjs';

// Two applications: an API (services/api) and a browser client (web). A test file, a
// fixture and a maintenance script also reach the same function.
const context = (category, runtime) => ({ category, runtime });
const file = (path, ctx) => ({ id: `file:${path}`, name: path.split('/').at(-1), type: 'file', file: path, metadata: { context: ctx } });
const fn = (path, name) => ({ id: `function:${path}:${name}`, name, type: 'function', file: path, line: 1 });
const edge = (source, target, label) => ({ source, target, label, provenance: 'EXTRACTED' });

const VALIDATE = 'function:services/api/utils.ts:validate';
const ROUTE = 'route:services/api/routes.ts:POST:/items';
const graph = {
  nodes: [
    { id: 'app:api', name: 'api', type: 'application', metadata: { root: 'services/api', path: 'services/api', primary: true } },
    { id: 'app:web', name: 'web', type: 'application', metadata: { root: 'web', path: 'web', primary: true } },
    file('services/api/handler.ts', context('production', 'server')),
    file('services/api/utils.ts', context('production', 'server')),
    file('services/api/utils.test.ts', context('test', 'node')),
    file('tests/fixtures/validator.ts', context('fixture', 'node')),
    file('services/api/dev-consumer.ts', context('production', 'server')),
    file('scripts/reindex.mjs', context('script', 'node')),
    file('services/api/routes.ts', context('production', 'server')),
    file('web/client.ts', context('production', 'browser')),
    file('web/e2e-check.ts', context('test', 'node')),
    fn('services/api/handler.ts', 'create'),
    fn('services/api/utils.ts', 'validate'),
    fn('services/api/utils.test.ts', 'testValidate'),
    fn('tests/fixtures/validator.ts', 'fixtureCheck'),
    fn('services/api/dev-consumer.ts', 'devUse'),
    fn('scripts/reindex.mjs', 'reindex'),
    { id: ROUTE, name: 'POST /items', type: 'route', file: 'services/api/routes.ts', method: 'POST', path: '/items' },
    fn('web/client.ts', 'callApi'),
    fn('web/e2e-check.ts', 'e2eCall'),
  ],
  edges: [
    edge('function:services/api/handler.ts:create', VALIDATE, 'calls'),
    edge(ROUTE, 'function:services/api/handler.ts:create', 'handles'),
    edge('function:web/client.ts:callApi', ROUTE, 'requests'),
    edge('function:web/e2e-check.ts:e2eCall', ROUTE, 'requests'),
    edge('function:services/api/utils.test.ts:testValidate', VALIDATE, 'calls'),
    edge('function:tests/fixtures/validator.ts:fixtureCheck', VALIDATE, 'calls'),
    edge('function:services/api/dev-consumer.ts:devUse', 'function:tests/fixtures/validator.ts:fixtureCheck', 'calls'),
    edge('function:scripts/reindex.mjs:reindex', VALIDATE, 'calls'),
    edge('app:api', ROUTE, 'exposes'),
    edge('app:api', 'file:services/api/handler.ts', 'belongs_to'),
    edge('app:api', 'file:services/api/utils.ts', 'belongs_to'),
    edge('app:api', 'file:services/api/routes.ts', 'belongs_to'),
    edge('app:web', 'file:web/client.ts', 'belongs_to'),
    edge('app:web', 'file:web/e2e-check.ts', 'belongs_to'),
  ],
};
const ids = (results) => results.map(result => result.node.name);
const byName = (results, name) => results.find(result => result.node.name === name);

test('the default scope keeps every caller and equals an explicit "all" scope', () => {
  const all = impact(graph, VALIDATE);
  assert.deepEqual(ids(all).sort(), ['POST /items', 'callApi', 'create', 'devUse', 'e2eCall', 'fixtureCheck', 'reindex', 'testValidate']);
  assert.deepEqual(impact(graph, VALIDATE, { scope: 'all' }), all);
});

test('the production scope drops non-production callers and does not pass through them', () => {
  const results = impact(graph, VALIDATE, { scope: 'production' });
  assert.deepEqual(ids(results).sort(), ['POST /items', 'callApi', 'create']);
  // devUse is production code, but it is only reachable through a fixture.
  assert.equal(byName(results, 'devUse'), undefined);
  for (const name of ['testValidate', 'fixtureCheck', 'reindex', 'e2eCall']) assert.equal(byName(results, name), undefined, name);
});

test('results report their context, owning application and whether the path crosses a service', () => {
  const callApi = byName(impact(graph, VALIDATE, { scope: 'production' }), 'callApi');
  assert.deepEqual(callApi.context, { category: 'production', runtime: 'browser' });
  assert.equal(callApi.application, 'app:web');
  assert.equal(callApi.crossService, true);

  const create = byName(impact(graph, VALIDATE, { scope: 'production' }), 'create');
  assert.equal(create.application, 'app:api');
  assert.equal(create.crossService, false);

  const testValidate = byName(impact(graph, VALIDATE), 'testValidate');
  assert.deepEqual(testValidate.context, { category: 'test', runtime: 'node' });
  assert.equal(testValidate.isTest, true);
});

test('changing an application reaches its dependents: the routes it exposes and their callers', () => {
  const results = impact(graph, 'app:api', { scope: 'production' });
  const route = byName(results, 'POST /items');
  assert.equal(route.direct, true);
  assert.equal(route.relations[0].label, 'exposes');
  // The application's own handlers are what changed, not what is impacted by it.
  assert.deepEqual(ids(results).sort(), ['POST /items', 'callApi']);
  assert.equal(byName(results, 'callApi').crossService, true);
  assert.equal(byName(results, 'callApi').application, 'app:web');
  // Without the scope, the test caller of an exposed route appears too.
  assert.deepEqual(ids(impact(graph, 'app:api')).sort(), ['POST /items', 'callApi', 'e2eCall']);
});

test('test-only filtering recognises test files by execution context, not only by name', () => {
  const results = impact(graph, VALIDATE, { onlyTests: true });
  assert.deepEqual(ids(results).sort(), ['e2eCall', 'testValidate']);
});

test('scope options are validated and normalized', () => {
  assert.equal(normalizeImpactOptions({}).scope, 'all');
  assert.equal(normalizeImpactOptions({ scope: ' Production ' }).scope, 'production');
  assert.throws(() => normalizeImpactOptions({ scope: 'everything' }), /--scope must be "all" or "production"/);
  assert.deepEqual(normalizeImpactOptions({ depth: '2', edges: 'calls,imports', scope: 'production' }), {
    maxDepth: 2, edgeTypes: new Set(['calls', 'imports']), onlyTests: false, scope: 'production',
  });
});

test('the server and the CLI expose the production scope', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weavex-impact-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, 'src', 'lib'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'src', 'lib', 'validate.mjs'), 'export function validate(value) { return Boolean(value); }\n');
  writeFileSync(join(root, 'src', 'api.mjs'), "import { validate } from './lib/validate.mjs';\nexport function create(item) { return validate(item); }\n");
  writeFileSync(join(root, 'src', 'validate.test.mjs'), "import { validate } from './lib/validate.mjs';\nexport function testValidate() { return validate(1); }\n");
  writeFileSync(join(root, 'scripts', 'reindex.mjs'), "import { validate } from '../src/lib/validate.mjs';\nexport function reindex() { return validate(2); }\n");

  initStore(root);
  const store = openStore(root);
  t.after(() => store.close());
  await sync(root, store, analyze);

  const srv = await startServer({ root, store, port: 0, openBrowser: false, enableWatch: false });
  t.after(() => srv.close());

  const all = await (await fetch(`${srv.url}/api/impact?symbol=validate`)).json();
  assert.equal(all.scope, 'all');
  assert.deepEqual(all.results.map(r => r.name).sort(), ['create', 'reindex', 'testValidate', 'validate.test.mjs']);

  const production = await (await fetch(`${srv.url}/api/impact?symbol=validate&scope=production`)).json();
  assert.equal(production.scope, 'production');
  assert.deepEqual(production.results.map(r => r.name), ['create']);
  assert.equal(production.results[0].context.category, 'production');
  // The field is always present; this repository declares no application.
  assert.equal(production.results[0].application, null);

  const invalid = await fetch(`${srv.url}/api/impact?symbol=validate&scope=everything`);
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /--scope must be/);

  const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const text = run('impact', 'validate', '--scope', 'production', root);
  assert.match(text, /Scope: production/);
  assert.match(text, /create \(src\/api\.mjs/);
  assert.doesNotMatch(text, /testValidate|reindex/);
  const json = JSON.parse(run('impact', 'validate', '--scope', 'production', '--json', root));
  assert.equal(json.scope, 'production');
  assert.deepEqual(json.results.map(r => r.name), ['create']);
  assert.equal(json.results[0].context.category, 'production');
  assert.throws(() => run('impact', 'validate', '--scope', 'everything', root), /--scope must be "all" or "production"/);
});
