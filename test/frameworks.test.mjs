import test from 'node:test';
import assert from 'node:assert/strict';
import { structural } from '../src/structural.mjs';
import { addFrameworks } from '../src/frameworks.mjs';
import { resolveTypeScript } from '../src/typescript.mjs';

const routeEdges = (graph) => graph.edges.filter((edge) => edge.label === 'routes');
const handleEdges = (graph) => graph.edges.filter((edge) => edge.label === 'handles');

test('extracts Express routes with literal paths and named local handlers', async () => {
  const files = {
    'src/api.ts': `import express from 'express';
const app = express();
function listUsers(req: unknown, res: unknown) {}
const createUser = (req: unknown, res: unknown) => {};
function middleware() {}
app.get('/users', listUsers);
app.post('/users', middleware, createUser);
app.route('/health').get(listUsers);
app.get(pathFromConfig, listUsers);
app.use('/users', listUsers);
app.get('/inline', (req, res) => {});
`+
      `const fake = { get(path: string, callback: () => void) {} };\nfake.get('/not-express', listUsers);\napiClient.get('/also-not-express', listUsers);`,
  };
  const graph = await structural(files);
  resolveTypeScript(files, graph);
  addFrameworks(files, graph);
  const routes = routeEdges(graph);
  const routeNodes = graph.nodes.filter((node) => node.type === 'route');
  assert.deepEqual(routeNodes.map((route) => [route.method, route.path]).sort((a, b) => a.join().localeCompare(b.join())), [
    ['GET', '/health'], ['GET', '/inline'], ['GET', '/users'], ['POST', '/users'],
  ]);
  assert.equal(routes.length, 4);
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/api.ts:listUsers'));
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/api.ts:createUser'));
  // FW-07: a preceding Express middleware callback is NOT the route handler; only the
  // final callback earns a `handles` edge (middleware is linked by backend.mjs instead).
  assert.ok(!handleEdges(graph).some((edge) => edge.target === 'function:src/api.ts:middleware'));
  assert.ok(handleEdges(graph).some((edge) => edge.source === 'route:src/api.ts:POST:%2Fusers' && edge.target === 'function:src/api.ts:createUser'));
});

test('extracts Next.js App Router named method exports and maps the file route path', async () => {
  const files = {
    'src/app/api/items/route.ts': `export async function GET(request: Request) { return Response.json([]); }
export const POST = async (request: Request) => Response.json({});
function helper() {}
`,
    'app/(admin)/api/users/[id]/route.ts': `export function DELETE() { return new Response(); }`,
    'app/api/no-route/page.ts': `export function GET() { return null; }`,
  };
  const graph = await structural(files);
  resolveTypeScript(files, graph);
  addFrameworks(files, graph);
  const routes = graph.nodes.filter((node) => node.type === 'route').map((node) => [node.file, node.method, node.path]);
  assert.deepEqual(routes.sort((a, b) => a.join().localeCompare(b.join())), [
    ['app/(admin)/api/users/[id]/route.ts', 'DELETE', '/api/users/[id]'],
    ['src/app/api/items/route.ts', 'GET', '/api/items'],
    ['src/app/api/items/route.ts', 'POST', '/api/items'],
  ]);
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/app/api/items/route.ts:GET'));
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/app/api/items/route.ts:POST'));
  assert.ok(!handleEdges(graph).some((edge) => edge.target.endsWith(':helper')));
  assert.ok(!routes.some(([file]) => file.endsWith('page.ts')));
});


test('extracts Nest controller routes from imported decorators and maps handlers', async () => {
  const files = {
    'src/cats.controller.ts': `import { Controller as RouteController, Get as Read, Post } from '@nestjs/common';
@RouteController('/api/cats/')
export class CatsController {
  @Read()
  list() { return []; }
  @Post(':id')
  save() { return {}; }
}
function Controller() { return () => {}; }
@Controller()
class NotNest { @Get('ignored') fake() {} }
`,
  };
  const graph = await structural(files);
  resolveTypeScript(files, graph);
  addFrameworks(files, graph);
  const routes = graph.nodes.filter((node) => node.type === 'route').map((node) => [node.method, node.path]);
  assert.deepEqual(routes.sort((a, b) => a.join().localeCompare(b.join())), [
    ['GET', '/api/cats'], ['POST', '/api/cats/:id'],
  ]);
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/cats.controller.ts:CatsController.list'));
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/cats.controller.ts:CatsController.save'));
});

test('extracts Express CommonJS routes with inline callbacks and middleware factories', async () => {
  const files = {
    'index.js': `module.exports = require('./lib/express');`,
    'lib/express.js': `exports = module.exports = createApplication;
exports.Router = Router;
function createApplication() {}
function Router() {}`,
    'other/index.js': `module.exports = require('./factory');`,
    'other/factory.js': `module.exports = function createApplication() {};`,
    'src/root-server.js': `const express = require('../');
var app = module.exports = express();
app.get('/root', function (req, res) {});
const other = require('../other');
const fake = other();
fake.get('/not-an-express-root', function (req, res) {});
`,
    'src/server.js': `let uninitialized;
const express = require('../../lib/express');
const app = express();
function list(req, res) {}
function requireRole(role) { return (req, res, next) => next(); }
app.get('/inline', (req, res) => res.send('ok'));
app.post('/mixed', requireRole('admin'), list);
const { Router } = require('express');
const router = Router();
router.delete('/items/:id', function (req, res) { res.end(); });
const fake = { get(path, handler) {} };
fake.get('/not-a-route', list);
`,
  };
  const graph = await structural(files);
  resolveTypeScript(files, graph);
  addFrameworks(files, graph);
  const routes = graph.nodes.filter((node) => node.type === 'route').map((node) => [node.method, node.path]);
  assert.deepEqual(routes.sort((a, b) => a.join().localeCompare(b.join())), [
    ['DELETE', '/items/:id'], ['GET', '/inline'], ['GET', '/root'], ['POST', '/mixed'],
  ]);
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/server.js:list'));
  assert.ok(!handleEdges(graph).some((edge) => edge.source === 'route:src/server.js:GET:%2Finline'));
});

test('does nothing for Python snapshots', async () => {
  const files = { 'api.py': "@app.get('/items')\ndef items():\n    return []\n" };
  const graph = await structural(files);
  addFrameworks(files, graph);
  assert.equal(graph.nodes.some((node) => node.type === 'route'), false);
});
