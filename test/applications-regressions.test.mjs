import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverApplications } from '../src/applications.mjs';
import { analyze } from '../src/analyze.mjs';

const S = { analysisMode: 'structural' };
const pkg = (data) => JSON.stringify(data);
const model = (files) => discoverApplications(files);
const byRoot = (m, root) => m.applications.find((a) => a.metadata.root === root);

test('FW-03: Compose container ports stay internal; published host ports drive localhost matching', async () => {
  const files = {
    'docker-compose.yml': ['services:', '  a:', '    build: ./a', '    ports:', '      - "8080:3000"', '  b:', '    build: ./b', '    ports:', '      - "3000:3000"'].join('\n'),
    'a/package.json': pkg({ name: 'a', dependencies: { express: '4.19.0' } }),
    'a/server.js': "const express=require('express');const app=express();app.get('/shared',function ha(req,res){res.json({});});",
    'b/package.json': pkg({ name: 'b', dependencies: { express: '4.19.0' } }),
    'b/server.js': "const express=require('express');const app=express();app.get('/shared',function hb(req,res){res.json({});});app.listen(3000);",
    'client.js': "export function callShared(){return fetch('http://localhost:3000/shared');}",
  };
  const m = model(files);
  const appA = byRoot(m, 'a');
  // Regression: the container port 3000 must not appear among host-visible ports.
  assert.ok((appA?.metadata?.ports ?? []).includes(8080), 'published port kept');
  assert.ok(!(appA?.metadata?.ports ?? []).includes(3000), 'container port not host-visible');
  assert.ok((appA?.metadata?.internalPorts ?? []).includes(3000), 'container port recorded internal');

  const graph = await analyze(files, null, null, S);
  const e = graph.edges.find((x) => x.source === 'function:client.js:callShared' && ['fetches', 'requests'].includes(x.label));
  // Regression: localhost:3000 resolves to b (published 3000), not a (container 3000).
  assert.equal(e?.target, 'route:b/server.js:GET:%2Fshared', 'published-port service wins');
});

test('FW-04: Next middleware/proxy entry paths are not double-prefixed', async () => {
  const m = model({
    'frontend/package.json': pkg({ name: 'frontend', dependencies: { next: '15.0.0' }, scripts: { dev: 'next dev' } }),
    'frontend/middleware.ts': 'export function middleware() {}',
    'frontend/app/page.tsx': 'export default function P() { return null; }',
  });
  const app = byRoot(m, 'frontend');
  const entries = app?.metadata?.entryPoints ?? [];
  assert.ok(entries.some((e) => e.file === 'frontend/middleware.ts' && e.role === 'proxy'), 'middleware entry correct');
  assert.ok(!entries.some((e) => e.file.includes('frontend/frontend')), 'no doubled directory prefix');
});

test('FW-11: distinct Python web initializers under one root manifest are separate services', async () => {
  const m = model({
    'pyproject.toml': '[project]\nname = "root"\ndependencies = ["fastapi"]\n',
    'shared.py': 'X = 1\n',
    'services/a/main.py': 'from fastapi import FastAPI\nimport shared\napp = FastAPI()\n',
    'services/b/main.py': 'from fastapi import FastAPI\nimport shared\napp = FastAPI()\n',
  });
  assert.ok(m.applications.length >= 2, 'two services discovered');
  // Positive control: a single FastAPI service under a root stays one application.
  const single = model({
    'pyproject.toml': '[project]\nname = "solo"\ndependencies = ["fastapi"]\n',
    'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  });
  assert.equal(single.applications.length, 1, 'single service not split');
});

test('FW-12: a server initializing its own directory under services/ is a separate unit', async () => {
  const m = model({
    'package.json': pkg({ name: 'root', dependencies: { express: '4.19.0' } }),
    'services/api/server.js': "const express=require('express');const app=express();app.get('/x',function h(req,res){});app.listen(3000);",
  });
  assert.ok(byRoot(m, 'services/api'), 'services/api is its own application');
});

test('FW-13: database/cache client connection ports are not claimed as listen ports', async () => {
  const m = model({
    'package.json': pkg({ name: 'root', dependencies: { bullmq: '5.0.0' }, scripts: { worker: 'node worker.js' } }),
    'worker.js': "const { Worker } = require('bullmq');\nconst { createClient } = require('redis');\nconst redis = createClient({ port: 6379 });\nnew Worker('email', async () => {});\n",
  });
  const worker = m.applications.find((a) => a.metadata.kind === 'worker');
  assert.ok(!(worker?.metadata?.ports ?? []).includes(6379), 'redis port excluded');

  // Positive control: a genuine server listen port is still collected.
  const server = model({
    'package.json': pkg({ name: 'api', dependencies: { express: '4.19.0' } }),
    'server.js': "const http=require('http');const server=http.createServer((req,res)=>res.end('ok'));server.listen({ port: 3000 });",
  });
  const api = byRoot(server, '');
  assert.ok((api?.metadata?.ports ?? []).includes(3000), 'real listen port kept');
});

test('FW-14: framework-runner script ports (next dev -p) are collected', async () => {
  const m = model({
    'package.json': pkg({ name: 'web', dependencies: { next: '15.0.0' }, scripts: { dev: 'next dev -p 3000' } }),
    'app/page.tsx': 'export default function P() { return null; }',
  });
  const app = m.applications.find((a) => a.metadata.framework === 'nextjs');
  assert.ok((app?.metadata?.ports ?? []).includes(3000), 'framework script port kept');
});

test('FW-15: pages-router Next apps expose pages/index and pages/_app entries', async () => {
  const m = model({
    'package.json': pkg({ name: 'web', dependencies: { next: '15.0.0' }, scripts: { dev: 'next dev' } }),
    'pages/index.tsx': 'export default function P() { return null; }',
    'pages/_app.tsx': 'export default function A({ Component }) { return null; }',
  });
  const app = m.applications.find((a) => a.metadata.framework === 'nextjs');
  const entries = app?.metadata?.entryPoints ?? [];
  assert.ok(entries.some((e) => e.file === 'pages/index.tsx'), 'pages/index entry');
  assert.ok(entries.some((e) => e.file === 'pages/_app.tsx'), 'pages/_app entry');
});

test('GG-04: a server file with an unconventional name is still an entry by content', async () => {
  const m = model({
    'package.json': pkg({ name: 'api', dependencies: { express: '4.19.0' }, scripts: { start: 'node "my server.js"' } }),
    'my server.js': "const express=require('express');const app=express();app.get('/x',function h(req,res){});app.listen(3000);",
  });
  const app = byRoot(m, '');
  const entries = app?.metadata?.entryPoints ?? [];
  assert.ok(entries.some((e) => e.file === 'my server.js'), 'space-named server is an entry');
  assert.ok((app?.metadata?.ports ?? []).includes(3000), 'its listen port collected');
});