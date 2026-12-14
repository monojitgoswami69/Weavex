import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

const S = { analysisMode: 'structural' };
const pkg = (data) => JSON.stringify(data);
const run = (files) => analyze(files, null, null, S);
const node = (graph, type, file) => graph.nodes.find((n) => n.type === type && n.file === file);
const edge = (graph, source, label) => graph.edges.find((e) => e.source === source && e.label === label);

test('FW-01: Next middleware only intercepts routes/pages of its own application', async () => {
  const graph = await run({
    'apps/a/package.json': pkg({ name: 'a', dependencies: { next: '15.0.0' } }),
    'apps/a/middleware.ts': "export function middleware() {}\nexport const config = { matcher: ['/dashboard/:path*'] };\n",
    'apps/a/app/dashboard/page.tsx': 'export default function A() { return null; }',
    'apps/b/package.json': pkg({ name: 'b', dependencies: { next: '15.0.0' } }),
    'apps/b/app/dashboard/page.tsx': 'export default function B() { return null; }',
  });
  const mw = node(graph, 'middleware', 'apps/a/middleware.ts');
  const ownPage = node(graph, 'page', 'apps/a/app/dashboard/page.tsx');
  const otherPage = node(graph, 'page', 'apps/b/app/dashboard/page.tsx');
  assert.ok(mw && ownPage && otherPage, 'fixture nodes exist');
  const intercepts = graph.edges.filter((e) => e.source === mw.id && e.label === 'intercepts');
  // Positive control: the middleware still intercepts its OWN app's matching page.
  assert.ok(intercepts.some((e) => e.target === ownPage.id), 'own-app page intercepted');
  // Regression: it must NOT reach across into another application.
  assert.ok(!intercepts.some((e) => e.target === otherPage.id), 'no cross-app interception');
});

test('FW-02: Next basePath stays scoped to the application that declares it', async () => {
  const graph = await run({
    'package.json': pkg({ name: 'root', dependencies: { next: '15.0.0' } }),
    'src/app/api/chat/route.ts': 'export async function GET() { return new Response("ok"); }',
    'apps/admin/package.json': pkg({ name: 'admin', dependencies: { next: '15.0.0' } }),
    'apps/admin/next.config.mjs': "export default { basePath: '/admin' };\n",
    'apps/admin/app/api/health/route.ts': 'export async function GET() { return new Response("ok"); }',
  });
  const rootRoute = node(graph, 'route', 'src/app/api/chat/route.ts');
  const adminRoute = node(graph, 'route', 'apps/admin/app/api/health/route.ts');
  assert.ok(rootRoute && adminRoute);
  // Positive control: the admin app's own route carries its basePath.
  assert.ok(adminRoute.path.startsWith('/admin'), 'admin route prefixed');
  // Regression: the root app's route must not inherit the admin basePath (path or fullPaths).
  assert.equal(rootRoute.path, '/api/chat', 'root path unprefixed');
  assert.ok(!(rootRoute.metadata?.fullPaths ?? []).some((p) => p.startsWith('/admin')), 'root fullPaths unprefixed');
});

test('FW-05: CommonJS object-literal and named re-exports propagate queue producers', async () => {
  const objectForm = await run({
    'queues.cjs': "const { Queue } = require('bullmq');\nconst emailQueue = new Queue('email');\nmodule.exports = { emailQueue };\n",
    'producer.cjs': "const { emailQueue } = require('./queues.cjs');\nfunction send(){ return emailQueue.add('job', {}); }\n",
  });
  assert.ok(objectForm.edges.some((e) => e.source === 'function:producer.cjs:send' && e.label === 'enqueues' && e.target === 'queue:email'),
    'object-literal export produces an enqueues edge');

  const namedForm = await run({
    'queues.mjs': "import { Queue } from 'bullmq';\nconst emailQueue = new Queue('email');\nexport { emailQueue };\n",
    'producer.mjs': "import { emailQueue } from './queues.mjs';\nexport function send(){ return emailQueue.add('job', {}); }\n",
  });
  assert.ok(namedForm.edges.some((e) => e.source === 'function:producer.mjs:send' && e.label === 'enqueues' && e.target === 'queue:email'),
    'named export produces an enqueues edge');
});

test('FW-06: Express mount prefix respects path-segment boundaries', async () => {
  const graph = await run({
    'server.js': "const express=require('express');const app=express();const router=require('./routes');app.use('/api', router);",
    'routes.js': "const express=require('express');const router=express.Router();router.get('/apiary',function h(req,res){res.json({});});router.get('/api/health',function h2(req,res){res.json({});});module.exports=router;",
  });
  const apiary = graph.nodes.find((n) => n.type === 'route' && n.file === 'routes.js' && n.path === '/apiary');
  const health = graph.nodes.find((n) => n.type === 'route' && n.file === 'routes.js' && n.path === '/api/health');
  // Regression: '/apiary' is NOT already under '/api', so it must be mounted.
  assert.ok((apiary?.metadata?.fullPaths ?? []).includes('/api/apiary'), 'apiary mounted at /api/apiary');
  // Positive control: a route already prefixed with '/api/' is not double-prefixed.
  assert.ok(!(health?.metadata?.fullPaths ?? []).includes('/api/api/health'), 'no double prefix');
});

test('FW-08: httpx Client base_url steers a relative path to the configured service', async () => {
  const graph = await run({
    'worker/client.py': "import httpx\nclient = httpx.Client(base_url='http://localhost:4000')\ndef f():\n    return client.get('/items')\n",
    'worker/server.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/items")\ndef worker_items():\n    return []\n',
    'worker/pyproject.toml': '[project]\nname = "worker"\ndependencies = ["httpx", "fastapi"]\n',
    'api/server.js': "const express=require('express');const app=express();app.get('/items',function h(req,res){res.json({});});app.listen(4000);",
    'api/package.json': pkg({ name: 'api', dependencies: { express: '4.19.0' } }),
  });
  const e = edge(graph, 'function:worker/client.py:f', 'requests');
  // Regression: the competing same-service /items route must NOT win over base_url.
  assert.equal(e?.target, 'route:api/server.js:GET:%2Fitems', 'base_url destination wins');
});

test('FW-09: Express proxy to a loopback target is traced internally with pathRewrite', async () => {
  const graph = await run({
    'package.json': pkg({ name: 'web', dependencies: { express: '4.19.0' } }),
    'server.js': "const express=require('express');const {createProxyMiddleware}=require('http-proxy-middleware');const app=express();app.use('/api', createProxyMiddleware({ target:'http://localhost:4000', pathRewrite:{'^/api':''} }));",
    'backend.js': "const express=require('express');const app=express();app.get('/users',function h(req,res){res.json({});});app.listen(4000);",
    'client.js': "export function load(){return fetch('/api/users');}",
  });
  const e = edge(graph, 'function:client.js:load', 'requests') ?? edge(graph, 'function:client.js:load', 'fetches');
  assert.equal(e?.target, 'route:backend.js:GET:%2Fusers', 'rewritten internal route traced');
  // Regression: a loopback proxy must not be misclassified as an external API.
  assert.ok(!graph.nodes.some((n) => n.type === 'external_api' && n.id.includes('localhost:4000')), 'no loopback external_api');

  // Positive control: a genuinely external proxy target still becomes an external_api.
  const external = await run({
    'package.json': pkg({ name: 'web', dependencies: { express: '4.19.0' } }),
    'server.js': "const express=require('express');const {createProxyMiddleware}=require('http-proxy-middleware');const app=express();app.use('/ext', createProxyMiddleware({ target:'https://api.example.com' }));",
  });
  assert.ok(external.nodes.some((n) => n.type === 'external_api' && n.id.includes('api.example.com')), 'external proxy preserved');
});

test('FW-10: Vite object-form proxy with nested braces is detected and traced', async () => {
  const graph = await run({
    'package.json': pkg({ name: 'web', dependencies: { vite: '6.0.0' } }),
    'vite.config.ts': "export default { server: { proxy: { '/api': { target: 'http://localhost:4000', changeOrigin: true, configure: (proxy) => { proxy.on('error', () => {}); } } } } };\n",
    'backend.js': "const express=require('express');const app=express();app.get('/api/users',function h(req,res){res.json({});});app.listen(4000);",
    'client.js': "export function load(){return fetch('/api/users');}",
  });
  const proxy = node(graph, 'proxy', 'vite.config.ts');
  assert.ok(proxy, 'nested-brace proxy node detected');
  const e = edge(graph, 'function:client.js:load', 'requests') ?? edge(graph, 'function:client.js:load', 'fetches');
  assert.equal(e?.target, 'route:backend.js:GET:%2Fapi%2Fusers', 'vite proxy traced to backend route');
});

test('AN-04: decorators resolve via local/imported definitions, not string literals or unrelated files', async () => {
  // Regression: a competing same-named decorator in another (non-imported) file must not win.
  const wrongFile = await run({
    'aaa.py': 'def my_decorator(fn):\n    return fn\n',
    'deco.py': 'def my_decorator(fn):\n    return fn\n',
    'app.py': 'from deco import my_decorator\n@my_decorator\ndef view():\n    pass\n',
  });
  const dec = wrongFile.edges.filter((e) => e.label === 'decorated_by');
  assert.deepEqual(dec.map((e) => e.target), ['decorator:deco.py:my_decorator'], 'imported definition wins');

  // Regression: a decorator name appearing only inside a string literal creates no edge.
  const stringLiteral = await run({
    'deco.py': 'def my_decorator(fn):\n    return fn\n',
    'app.py': 'from deco import my_decorator\nDOC = """\n@my_decorator\ndef view():\n    pass\n"""\ndef real():\n    pass\n',
  });
  assert.equal(stringLiteral.edges.filter((e) => e.label === 'decorated_by').length, 0, 'no phantom decorated_by');

  // Positive control: a same-file decorator still links.
  const local = await run({
    'app.py': 'def my_decorator(fn):\n    return fn\n@my_decorator\ndef view():\n    pass\n',
  });
  assert.ok(local.edges.some((e) => e.label === 'decorated_by' && e.target === 'decorator:app.py:my_decorator'), 'local decorator links');
});