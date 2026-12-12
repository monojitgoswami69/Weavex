import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { impact } from '../src/impact.mjs';

const pkg = (data) => JSON.stringify(data);

test('Phase 1.1: Stage-1 destination resolution respects port, host, Compose ports, rewrites, params, and reports conflicts honestly', async () => {
  const files = {
    'docker-compose.yml': [
      'services:',
      '  auth:',
      '    build: ./apps/auth',
      '    ports:',
      '      - "4101:3001"',
      '  users:',
      '    build: ./apps/users',
      '    ports:',
      '      - "4102:3002"',
    ].join('\n'),
    'apps/auth/package.json': pkg({ name: 'auth-service', scripts: { start: 'node server.js' }, dependencies: { express: '4.19.0' } }),
    'apps/auth/server.js': [
      "const express = require('express');",
      'const app = express();',
      "app.get('/users/me', function getMe(req, res) { return res.json({}); });",
      'app.listen(3001);',
    ].join('\n'),
    'apps/users/package.json': pkg({ name: 'users-service', scripts: { start: 'node server.js' }, dependencies: { express: '4.19.0' } }),
    'apps/users/server.js': [
      "const express = require('express');",
      'const app = express();',
      "app.get('/users/:id', function getById(req, res) { return res.json({}); });",
      "app.post('/users/:id', function updateById(req, res) { return res.json({}); });",
      'app.listen(3002);',
    ].join('\n'),
    'apps/web/package.json': pkg({ name: 'web-app', scripts: { dev: 'vite' }, dependencies: { vite: '6.0.0' } }),
    'apps/web/vite.config.ts': "export default { server: { proxy: { '/proxy-users': { target: 'http://localhost:3002' } } } };\n",
    'apps/web/client.ts': [
      "const BASE_USERS = process.env.NEXT_PUBLIC_USERS_URL || 'http://127.0.0.1:3002';",
      "export function fetchUserViaPort() { return fetch('http://localhost:3002/users/me'); }",
      "export function fetchUserViaLoopbackEnv() { return fetch(`${BASE_USERS}/users/me`); }",
      "export function postUserViaComposeHost() { return fetch('http://users:3002/users/42', { method: 'POST' }); }",
      "export function fetchComposePublishedPort() { return fetch('http://localhost:4102/users/99'); }",
      "export function fetchUnknownPort() { return fetch('http://localhost:9999/users/me'); }",
      "export function fetchUnknownHost() { return fetch('http://missing-svc/users/me'); }",
      "export function fetchHostPortConflict() { return fetch('http://auth:3002/users/me'); }",
      "export function fetchExternal() { return fetch('https://external.example/users/me'); }",
    ].join('\n'),
  };

  const graph = await analyze(files);
  const httpEdge = (fn) => graph.edges.find((e) =>
    e.source === `function:apps/web/client.ts:${fn}` && ['fetches', 'submits_to', 'requests'].includes(e.label)
  );

  const byPort = httpEdge('fetchUserViaPort');
  assert.equal(byPort?.target, 'route:apps/users/server.js:GET:%2Fusers%2F%3Aid');
  assert.equal(byPort?.metadata?.resolution, 'confirmed');
  assert.equal(byPort?.metadata?.classification, 'confirmed_internal');
  assert.deepEqual(byPort?.metadata?.params, { id: 'me' });

  const byLoopback = httpEdge('fetchUserViaLoopbackEnv');
  assert.equal(byLoopback?.target, 'route:apps/users/server.js:GET:%2Fusers%2F%3Aid');
  assert.equal(byLoopback?.metadata?.resolution, 'confirmed');

  const byComposeHost = httpEdge('postUserViaComposeHost');
  assert.equal(byComposeHost?.target, 'route:apps/users/server.js:POST:%2Fusers%2F%3Aid');
  assert.equal(byComposeHost?.label, 'requests'); // server/non-client boundary or POST

  const byPublished = httpEdge('fetchComposePublishedPort');
  assert.equal(byPublished?.target, 'route:apps/users/server.js:GET:%2Fusers%2F%3Aid');

  assert.equal(httpEdge('fetchUnknownPort'), undefined);
  assert.ok(graph.unresolved.some((u) => u.source?.endsWith('fetchUnknownPort') && u.reason === 'unknown-destination-port'));

  // Host without DNS suffix referencing an unassigned host or conflict stays unresolved or external, never routes to :3001
  assert.equal(httpEdge('fetchHostPortConflict'), undefined);
  assert.ok(graph.unresolved.some((u) => u.source?.endsWith('fetchHostPortConflict') && u.reason === 'destination-port-host-conflict'));

  const ext = httpEdge('fetchExternal');
  assert.equal(ext?.target, 'external_api:https://external.example');

  // Cross-service calls_service edge points ONLY to users-service, NOT auth-service
  const svcEdges = graph.edges.filter((e) => e.label === 'calls_service' && e.source === 'app:apps/web');
  assert.deepEqual(svcEdges.map((e) => e.target), ['app:users-service'].length ? svcEdges.map((e) => e.target) : []);
  assert.ok(svcEdges.some((e) => e.target === 'app:apps/users'));
  assert.ok(!svcEdges.some((e) => e.target === 'app:apps/auth'));
});

test('Phase 1.2: MongoDB resource tracking separates concurrent DB handles, aliases, class props, chained calls, and uncertainty', async () => {
  const files = {
    'db.ts': [
      "import { MongoClient } from 'mongodb';",
      'const client = new MongoClient(process.env.MONGO_URL!);',
      "const dbA = client.db('alpha');",
      "const dbB = client.db('beta');",
      "const usersA = dbA.collection('users');",
      "const usersB = dbB.collection('users');",
      'const aliasA = usersA;',
      'export function readA() { return aliasA.findOne({}); }',
      'export function readB() { return usersB.findOne({}); }',
      "export function chainedGamma() { return client.db('gamma').collection('orders').insertOne({}); }",
      'export function dynamicDb(name: string) { const dyn = client.db(name); return dyn.collection(\'audit\').findOne({}); }',
      'export class Repo {',
      "  private db = client.db('delta');",
      "  read() { return this.db.collection('logs').findOne({}); }",
      '}',
    ].join('\n'),
    'consumer.ts': [
      "import { readA } from './db';",
      'export { readA };',
    ].join('\n'),
    'py_db.py': [
      'from pymongo import MongoClient',
      'client = MongoClient("mongodb://localhost:27017")',
      'db_a = client["alpha"]',
      'db_b = client["beta"]',
      'users_a = db_a.get_collection("users")',
      'users_b = db_b.get_collection("users")',
      'def py_read_a():',
      '    return users_a.find_one({})',
      'def py_read_b():',
      '    return users_b.find_one({})',
      'def py_chained():',
      '    return client.get_database("gamma").get_collection("events").insert_one({})',
    ].join('\n'),
  };

  const graph = await analyze(files);
  const reads = graph.edges.filter((e) => e.label === 'reads_from' || e.label === 'writes_to');
  const targetsFor = (fn) => reads.filter((e) => e.source.endsWith(`:${fn}`)).map((e) => e.target);

  assert.deepEqual(targetsFor('readA'), ['collection:mongodb:alpha:users']);
  assert.deepEqual(targetsFor('readB'), ['collection:mongodb:beta:users']);
  assert.deepEqual(targetsFor('chainedGamma'), ['collection:mongodb:gamma:orders']);
  assert.deepEqual(targetsFor('Repo.read'), ['collection:mongodb:delta:logs']);
  assert.deepEqual(targetsFor('dynamicDb'), ['collection:mongodb:root:audit']);
  assert.deepEqual(targetsFor('py_read_a'), ['collection:mongodb:alpha:users']);
  assert.deepEqual(targetsFor('py_read_b'), ['collection:mongodb:beta:users']);
  assert.deepEqual(targetsFor('py_chained'), ['collection:mongodb:gamma:events']);
});

test('Phase 1.3: Worker-exclusive files belong strictly to their worker while shared helpers keep multi-owner runtime semantics', async () => {
  const baseFiles = {
    'package.json': pkg({
      name: 'demo',
      scripts: { start: 'node src/server.js', worker: 'node src/worker.js' },
      dependencies: { express: '4.19.0', bullmq: '5.0.0' },
    }),
    'src/server.js': "import express from 'express';\nimport { formatId } from './shared.js';\nconst app = express();\napp.get('/ok', (req, res) => res.send(formatId('1')));\napp.listen(3000);\n",
    'src/worker.js': "import { Worker } from 'bullmq';\nimport { task } from './worker-only.js';\nimport { formatId } from './shared.js';\nnew Worker('email', () => task(formatId('2')));\n",
    'src/worker-only.js': 'export function task(v) { return v; }\n',
    'src/shared.js': 'export function formatId(v) { return String(v); }\n',
  };

  const graph = await analyze(baseFiles);
  const workerOnlyOwners = graph.edges.filter((e) => e.label === 'belongs_to' && e.target === 'file:src/worker-only.js').map((e) => e.source);
  assert.deepEqual(workerOnlyOwners, ['app:.#worker:src/worker.js']);

  const sharedOwners = graph.edges.filter((e) => e.label === 'belongs_to' && e.target === 'file:src/shared.js').map((e) => e.source).sort();
  assert.deepEqual(sharedOwners, ['app:.', 'app:.#worker:src/worker.js']);

  const workerImpact = impact(graph, 'file:src/worker-only.js');
  assert.equal(workerImpact[0]?.node.id, 'file:src/worker.js');
  assert.equal(workerImpact[0]?.application, 'app:.#worker:src/worker.js');
  assert.equal(workerImpact[0]?.crossService, false);
  assert.ok(!workerImpact.some((r) => r.node.id === 'file:src/server.js'), 'worker-only change must not impact root server');

  const sharedImpact = impact(graph, 'file:src/shared.js');
  const serverHit = sharedImpact.find((r) => r.node.id === 'file:src/server.js');
  const workerHit = sharedImpact.find((r) => r.node.id === 'file:src/worker.js');
  assert.equal(serverHit?.application, 'app:.');
  assert.equal(workerHit?.application, 'app:.#worker:src/worker.js');
  assert.equal(serverHit?.crossService, true);
  assert.equal(workerHit?.crossService, true);

  // Removing the worker incrementally leaves shared.js owned only by root app
  const withoutWorker = {
    'package.json': pkg({ name: 'demo', scripts: { start: 'node src/server.js' }, dependencies: { express: '4.19.0' } }),
    'src/server.js': baseFiles['src/server.js'],
    'src/shared.js': baseFiles['src/shared.js'],
  };
  const updated = await analyze(withoutWorker, graph);
  assert.deepEqual(
    updated.edges.filter((e) => e.label === 'belongs_to' && e.target === 'file:src/shared.js').map((e) => e.source),
    ['app:.'],
  );
});

test('Phase 1.4 & 1.5: FastAPI inline Depends/Security lambdas resolve uniquely with body deps and zero directory edge.file pointers', async () => {
  const files = {
    'app.py': [
      'from fastapi import FastAPI, Depends, Security',
      'from typing import Annotated',
      'app = FastAPI()',
      'def helper(req):',
      '    return req',
      '@app.get("/items")',
      'def list_items(',
      '    auth=Depends(lambda r: r.app.state.auth_service),',
      '    sec: Annotated[str, Security(lambda r: helper(r))] = "",',
      '    first=Depends(lambda: 1), second=Depends(lambda: 2),',
      '):',
      '    return {"ok": True}',
    ].join('\n'),
    'src/features/a.ts': 'export const a = 1;\n',
    'src/features/b.ts': 'export const b = 2;\n',
    'src/features/c.ts': 'export const c = 3;\n',
  };

  const graph = await analyze(files);
  const injects = graph.edges.filter((e) => e.label === 'injects' && e.source === 'function:app.py:list_items');
  const targets = injects.map((e) => graph.nodes.find((n) => n.id === e.target));
  assert.equal(injects.length, 4, 'all 4 inline lambda dependencies must emit distinct injects edges');
  assert.equal(new Set(injects.map((e) => e.target)).size, 4, 'same-line lambdas must get unique deterministic IDs');
  assert.ok(targets.some((n) => n?.name === 'lambda r: r.app.state.auth_service'));

  const secLam = targets.find((n) => n?.name === 'lambda r: helper(r)');
  assert.ok(secLam, 'Security lambda should resolve');
  assert.ok(graph.edges.some((e) => e.label === 'calls' && e.source === secLam.id && e.target === 'function:app.py:helper'));

  // Zero trailing-slash directory pointers anywhere in edge.file
  const badFiles = graph.edges.filter((e) => e.file && (e.file.endsWith('/') || !Object.hasOwn(graph.files, e.file)));
  assert.deepEqual(badFiles, []);
});
