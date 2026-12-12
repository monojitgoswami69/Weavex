import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('Next.js App Router resolves re-exported handlers, aliased re-exports, and nested Next apps with basePath', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'root-web', dependencies: { next: '15.0.0', react: '19.0.0' } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'src/features/chat/api/index.ts': [
      'export async function GET() { return new Response("ok"); }',
      'export async function POST(req: Request) { return new Response("created"); }',
    ].join('\n'),
    'src/app/api/chat/route.ts': 'export const runtime = "nodejs";\nexport { GET, POST } from "@/features/chat/api";\n',
    'src/features/chat/api/custom.ts': 'export async function handlePut() { return new Response("put"); }\n',
    'src/app/api/chat/custom/route.ts': 'export { handlePut as PUT } from "@/features/chat/api/custom";\n',
    'src/features/chat/client.ts': 'export function sendChat() { return fetch("/api/chat", { method: "POST" }); }\n',

    'apps/admin/package.json': JSON.stringify({ name: 'admin-web', dependencies: { next: '15.0.0', react: '19.0.0' } }),
    'apps/admin/next.config.mjs': 'export default { basePath: "/admin" };\n',
    'apps/admin/app/page.tsx': 'export default function AdminHome() { return null; }\n',
    'apps/admin/app/api/health/route.ts': 'export async function GET() { return new Response("healthy"); }\n',
  };

  const graph = await analyze(files);
  const routes = new Map(graph.nodes.filter((n) => n.type === 'route').map((n) => [n.id, n]));
  const handles = graph.edges.filter((e) => e.label === 'handles');

  assert.ok(routes.has('route:src/app/api/chat/route.ts:GET:%2Fapi%2Fchat'));
  assert.ok(routes.has('route:src/app/api/chat/route.ts:POST:%2Fapi%2Fchat'));
  assert.ok(routes.has('route:src/app/api/chat/custom/route.ts:PUT:%2Fapi%2Fchat%2Fcustom'));
  assert.ok(routes.has('route:apps/admin/app/api/health/route.ts:GET:%2Fadmin%2Fapi%2Fhealth'));

  assert.ok(handles.some((e) =>
    e.source === 'route:src/app/api/chat/route.ts:GET:%2Fapi%2Fchat' &&
    e.target === 'function:src/features/chat/api/index.ts:GET'));
  assert.ok(handles.some((e) =>
    e.source === 'route:src/app/api/chat/route.ts:POST:%2Fapi%2Fchat' &&
    e.target === 'function:src/features/chat/api/index.ts:POST'));
  assert.ok(handles.some((e) =>
    e.source === 'route:src/app/api/chat/custom/route.ts:PUT:%2Fapi%2Fchat%2Fcustom' &&
    e.target === 'function:src/features/chat/api/custom.ts:handlePut'));
  assert.ok(handles.some((e) =>
    e.source === 'route:apps/admin/app/api/health/route.ts:GET:%2Fadmin%2Fapi%2Fhealth' &&
    e.target === 'function:apps/admin/app/api/health/route.ts:GET'));

  const pages = graph.nodes.filter((n) => n.type === 'page');
  assert.ok(pages.some((p) => p.file === 'apps/admin/app/page.tsx' && p.name === '/admin'));

  const chatSubmit = graph.edges.find((e) =>
    e.source === 'function:src/features/chat/client.ts:sendChat' &&
    e.target === 'route:src/app/api/chat/route.ts:POST:%2Fapi%2Fchat');
  assert.ok(chatSubmit, 'client fetch should trace to re-exported POST route');
});
