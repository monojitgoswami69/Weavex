import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';
import { impact } from '../src/impact.mjs';

test('external absolute URLs NEVER link to local routes with matching paths', async () => {
  const graph = await analyze({
    'server.ts': `
import express from 'express';
const app = express();
export function getUser(req: any, res: any) { res.json({}); }
app.get('/api/users/:id', getUser);
`,
    'client.ts': `
export function fetchExternal() {
  return fetch('https://external.example/api/users/123');
}
export function fetchSameOrigin() {
  return fetch(window.location.origin + '/api/users/456');
}
`,
  });

  const localRoute = graph.nodes.find(n => n.type === 'route' && n.path === '/api/users/:id');
  assert.ok(localRoute);

  const extFn = graph.nodes.find(n => n.name === 'fetchExternal');
  const sameFn = graph.nodes.find(n => n.name === 'fetchSameOrigin');

  assert.ok(!graph.edges.some(e => e.source === extFn.id && e.target === localRoute.id),
    'external URL must NOT link to local route');
  assert.ok(graph.edges.some(e => e.source === extFn.id && e.target === 'external_api:https://external.example' && e.label === 'requests'),
    'external URL should link to ExternalAPI');
  assert.ok(graph.edges.some(e => e.source === sameFn.id && e.target === localRoute.id),
    'window.location.origin request should link to local route');
});

test('HTTP wrapper + spread let object + DB column + Next.js proxy matcher end-to-end pattern', async () => {
  const graph = await analyze({
    'src/db/schema.ts': `
import { pgTable, text, uuid } from 'drizzle-orm/pg-core';
export const items = pgTable('items', {
  id: uuid('id').primaryKey(),
  status: text('status').notNull(),
});
`,
    'src/lib/repo.ts': `
import { items } from '../db/schema';
const db: any = {};
export async function claimItem(id: string) {
  return db.update(items).set({ status: 'claimed' });
}
`,
    'src/app/api/send-item/route.ts': `
import { claimItem } from '../../../lib/repo';
export async function POST() {
  return claimItem('1');
}
`,
    'src/app/dashboard/page.tsx': `
export default function DashboardPage() { return <main />; }
`,
    'src/proxy.ts': `
export function proxy() {}
export const config = {
  matcher: ['/dashboard/:path*', '/verify/:path*'],
};
`,
    'src/lib/client.ts': `
const API_BASE = '/api';
export async function apiFetch(path: string, init: RequestInit = {}) {
  return fetch(path, { ...init, credentials: 'same-origin' });
}
export async function sendItem(payload: string) {
  let request: RequestInit;
  if (payload.length > 10) {
    request = { method: 'POST', body: payload };
  } else {
    request = { method: 'POST', body: 'short' };
  }
  return apiFetch(\`\${API_BASE}/send-item\`, { ...request });
}
`,
    'src/lib/client.test.ts': `
import { test } from 'node:test';
import { sendItem } from './client';
test('sends item', async () => { await sendItem('hello'); });
`,
  });

  const proxy = graph.nodes.find(n => n.type === 'proxy');
  const dashPage = graph.nodes.find(n => n.type === 'page' && n.name === '/dashboard');
  const apiRoute = graph.nodes.find(n => n.type === 'route' && n.path === '/api/send-item');
  const sendItemFn = graph.nodes.find(n => n.name === 'sendItem');

  assert.ok(proxy && dashPage && apiRoute && sendItemFn);
  assert.ok(graph.edges.some(e => e.source === proxy.id && e.target === dashPage.id && e.label === 'intercepts'),
    'proxy must intercept matching /dashboard page');
  assert.ok(!graph.edges.some(e => e.source === proxy.id && e.target === apiRoute.id),
    'proxy must NOT intercept unmatched /api/send-item');
  assert.ok(graph.edges.some(e => e.source === sendItemFn.id && e.target === apiRoute.id && e.label === 'requests'),
    'apiFetch wrapper with spread let request must resolve to POST /api/send-item');

  const imp = impact(graph, 'column:items:status').map(r => r.node.id);
  assert.ok(imp.includes(sendItemFn.id), 'column impact reaches frontend sendItem');
  assert.ok(imp.includes('test_suite:src/lib/client.test.ts'), 'column impact reaches client test suite');
});

test('FastAPI cross-file router prefixes, Flask blueprints, Django/DRF URLs, and Express inline callbacks', async () => {
  const graph = await analyze({
    'fastapi_users.py': `
from fastapi import APIRouter, Depends
def get_db():
    return None
router = APIRouter(prefix="/users")
@router.get("/{user_id}")
def get_user(user_id: int, db=Depends(get_db)):
    return {"id": user_id}
`,
    'fastapi_main.py': `
from fastapi import FastAPI
from fastapi_users import router
app = FastAPI()
app.include_router(router, prefix="/v1")
`,
    'flask_bp.py': `
from flask import Blueprint
bp = Blueprint("orders", __name__, url_prefix="/orders")
@bp.route("/", methods=["GET", "POST"])
def list_orders():
    return []
`,
    'flask_app.py': `
from flask import Flask
from flask_bp import bp
app = Flask(__name__)
app.register_blueprint(bp, url_prefix="/api")
`,
    'dj_views.py': `
def user_detail(request, pk):
    return None
class ItemViewSet:
    def list(self, request):
        return []
    def retrieve(self, request, pk=None):
        return {}
`,
    'dj_app_urls.py': `
from django.urls import path
from dj_views import user_detail
urlpatterns = [
    path('<int:pk>/', user_detail, name='user-detail'),
]
`,
    'dj_urls.py': `
from django.urls import path, include
from rest_framework.routers import DefaultRouter
from dj_views import ItemViewSet
router = DefaultRouter()
router.register('items', ItemViewSet)
urlpatterns = [
    path('users/', include('dj_app_urls')),
    path('api/', include(router.urls)),
]
`,
    'express_inline.js': `
const express = require('express');
const app = express();
app.get('/ping', (req, res) => res.send('pong'));
`,
  });

  // FastAPI cross-file prefix: /v1 + /users + /{user_id} = /v1/users/{user_id}
  const faRoute = graph.nodes.find(n => n.type === 'route' && n.path === '/v1/users/{user_id}');
  assert.ok(faRoute, 'FastAPI cross-file router prefix should compose /v1/users/{user_id}');
  assert.ok(graph.edges.some(e => e.source === faRoute.id && e.label === 'handles' && e.target.endsWith(':get_user')));

  // Flask cross-file blueprint prefix: /api + /orders + / = /api/orders
  const flRoute = graph.nodes.find(n => n.type === 'route' && n.path === '/api/orders' && n.method === 'POST');
  assert.ok(flRoute, 'Flask cross-file blueprint prefix should compose /api/orders');

  // Django nested include + DRF ViewSet
  const djUserRoute = graph.nodes.find(n => n.type === 'route' && n.path === '/users/<int:pk>');
  assert.ok(djUserRoute, 'Django include() should compose /users/<int:pk>');
  assert.ok(graph.edges.some(e => e.source === djUserRoute.id && e.label === 'handles' && e.target.endsWith(':user_detail')));

  const drfListRoute = graph.nodes.find(n => n.type === 'route' && n.path === '/api/items' && n.method === 'GET');
  assert.ok(drfListRoute, 'DRF router.register should emit GET /api/items');
  assert.ok(graph.edges.some(e => e.source === drfListRoute.id && e.label === 'handles' && e.target.endsWith(':ItemViewSet.list')));

  // Express inline arrow handler
  const expRoute = graph.nodes.find(n => n.type === 'route' && n.file === 'express_inline.js' && n.path === '/ping');
  assert.ok(expRoute);
  assert.ok(graph.edges.some(e => e.source === expRoute.id && e.label === 'handles'),
    'Express inline callback must be linked via handles');
});

test('negative guard: ordinary Map.get / state.update / non-web path() must NOT emit false DB or route edges', async () => {
  const graph = await analyze({
    'plain.ts': `
const cache = new Map<string, number>();
export function doWork() {
  cache.get('users');
  cache.delete('users');
  return [1, 2].filter(x => x > 1);
}
`,
    'plain.py': `
def helper(path_fn):
    return path_fn('not/a/route', 'noop')
`,
  });

  assert.equal(graph.nodes.some(n => n.type === 'table' || n.type === 'cache'), false,
    'Map.get/delete must not create table or cache nodes');
  assert.equal(graph.nodes.some(n => n.type === 'route'), false,
    'unrelated path() call without Django urlpatterns must not create route nodes');
});

test('HTTP references on one line belong to their enclosing declarations', async () => {
  const graph = await analyze({
    'server.js': "const app = require('express')(); app.get('/a',function a(){}); app.get('/b',function b(){});",
    'client.ts': "export function first(){return fetch('/a')} export const second=()=>fetch('/b');",
  });
  const requests = graph.edges.filter(e => e.label === 'requests');
  assert.deepEqual(requests.map(e => [e.source, e.target]).sort(), [
    ['function:client.ts:first', 'route:server.js:GET:%2Fa'],
    ['function:client.ts:second', 'route:server.js:GET:%2Fb'],
  ]);
});
