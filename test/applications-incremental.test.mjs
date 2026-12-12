import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { applicationModel, discoverApplications } from '../src/applications.mjs';
import { isEligibleFile } from '../src/intake.mjs';

// A small full-stack repository: an Express service with a Python module beside it.
const manifest = (extra = {}) => JSON.stringify({
  name: 'orders',
  scripts: { start: 'node src/server.js' },
  dependencies: { express: '4.18.0' },
  ...extra,
});
const repository = (packageJson = manifest()) => ({
  'package.json': packageJson,
  'src/server.js': "const express = require('express');\nconst app = express();\napp.get('/health', (req, res) => res.json({ ok: true }));\napp.listen(3000);\n",
  'src/util.js': 'module.exports = { add: (a, b) => a + b };\n',
  'jobs/notify.py': 'def notify(user):\n    return {"user": user}\n',
});
const appNodes = (graph) => graph.nodes.filter((node) => node.type === 'application').map((node) => node.id).sort();

test('an unchanged repository reuses the compiled snapshot and the Python analysis', async () => {
  const files = repository();
  const first = await analyze(files);
  const second = await analyze(files, first);
  assert.equal(second._jsKey, first._jsKey);
  assert.equal(second._python, first._python);
  assert.deepEqual(appNodes(second), appNodes(first));
  assert.equal(applicationModel(files, second).key, applicationModel(files, first).key);
});

test('editing a manifest that changes the application model invalidates every cache', async () => {
  const first = await analyze(repository());
  assert.deepEqual(appNodes(first), ['app:.']);

  const withWorker = repository(manifest({
    scripts: { start: 'node src/server.js', worker: 'node src/worker.js' },
    dependencies: { express: '4.18.0', bullmq: '5.0.0' },
  }));
  withWorker['src/worker.js'] = "const { Worker } = require('bullmq');\nnew Worker('jobs', async () => {});\n";

  const second = await analyze(withWorker, first);
  assert.notEqual(second._jsKey, first._jsKey, 'the compiled snapshot must be rebuilt');
  assert.notEqual(second._python, first._python, 'the Python analysis must be rerun');
  assert.deepEqual(appNodes(second), ['app:.', 'app:.#worker:src/worker.js']);
  // The container keeps its path-based identifier; the worker is an additional unit.
  const worker = second.nodes.find((node) => node.id === 'app:.#worker:src/worker.js');
  assert.equal(worker.metadata.kind, 'worker');
  assert.equal(worker.metadata.primary, false);
  const owned = second.edges
    .filter((edge) => edge.label === 'belongs_to' && edge.source === worker.id)
    .map((edge) => edge.target);
  assert.deepEqual(owned, ['file:src/worker.js']);
});

test('an unrelated source edit keeps application identifiers and the model stable', async () => {
  const files = repository();
  const first = await analyze(files);
  const edited = { ...files, 'src/util.js': '// a comment\nmodule.exports = { add: (a, b) => a + b };\n' };
  const second = await analyze(edited, first);
  assert.deepEqual(appNodes(second), appNodes(first));
  assert.equal(applicationModel(edited, second).key, applicationModel(files, first).key);
});

test('discovery reuses per-file signals by content hash', () => {
  const files = repository();
  const first = discoverApplications(files);
  const again = discoverApplications(files, { previous: first });
  assert.equal(again.key, first.key);
  assert.equal(again.signals['src/server.js'], first.signals['src/server.js']);
  const edited = { ...files, 'src/util.js': 'module.exports = { add: (a, b) => a - b };\n' };
  const third = discoverApplications(edited, { previous: first });
  assert.equal(third.signals['src/server.js'], first.signals['src/server.js']);
  assert.notEqual(third.signals['src/util.js'], first.signals['src/util.js']);
});

test('process, deployment and workspace definitions are intake-eligible while secrets stay excluded', () => {
  for (const file of [
    'Procfile', 'vercel.json', 'turbo.json', 'nx.json', 'lerna.json', 'rush.json', 'Containerfile',
    'railway.toml', 'netlify.toml', 'render.yaml', 'app.yaml', 'serverless.yml',
    'services/api/Dockerfile', 'services/api/Dockerfile.prod', 'web.Dockerfile', 'ops/docker-compose.prod.yml',
    'services/api/requirements-dev.txt',
  ]) {
    assert.equal(isEligibleFile(file), true, file);
  }
  for (const file of [
    '.env', '.env.production', '.envrc', 'server.pem', 'id_rsa', 'credentials.json', 'secrets.yaml',
    'service-account-prod.json', 'npmrc', 'deploy.tfvars', 'package-lock.json', 'pnpm-lock.yaml',
  ]) {
    assert.equal(isEligibleFile(file), false, file);
  }
});
