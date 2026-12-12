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
    ['GET', '/health'], ['GET', '/users'], ['POST', '/users'],
  ]);
  assert.equal(routes.length, 3);
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/api.ts:listUsers'));
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/api.ts:createUser'));
  assert.ok(handleEdges(graph).some((edge) => edge.target === 'function:src/api.ts:middleware'));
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

test('does nothing for Python snapshots', async () => {
  const files = { 'api.py': "@app.get('/items')\ndef items():\n    return []\n" };
  const graph = await structural(files);
  addFrameworks(files, graph);
  assert.equal(graph.nodes.some((node) => node.type === 'route'), false);
});
