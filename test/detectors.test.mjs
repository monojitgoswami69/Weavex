import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('detects Python FastAPI endpoints, env var names without secrets, and database models', async () => {
  const files = {
    'backend/main.py': `
import os
from fastapi import FastAPI, APIRouter

app = FastAPI()
router = APIRouter(prefix="/api/v1")

@router.get("/items/{item_id}")
async def read_item(item_id: str):
    key = os.getenv("STRIPE_API_KEY")
    return {"item_id": item_id}

app.include_router(router)
`,
    'prisma/schema.prisma': `
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id    Int     @id @default(autoincrement())
  email String  @unique
  posts Post[]
}

model Post {
  id       Int  @id @default(autoincrement())
  authorId Int
  author   User @relation(fields: [authorId], references: [id])
}
`,
    '.env': 'STRIPE_API_KEY=sk_live_SUPER_SECRET_VALUE_DO_NOT_LEAK\nDATABASE_URL=postgres://user:pass@host/db\n',
  };

  const graph = await analyze(files);
  const routeNode = graph.nodes.find(n => n.type === 'route' && n.path === '/api/v1/items/{item_id}');
  assert.ok(routeNode, 'should emit real FastAPI endpoint node with prefix and path');
  assert.equal(routeNode.method, 'GET');

  const envNode = graph.nodes.find(n => n.type === 'env_var' && n.name === 'STRIPE_API_KEY');
  assert.ok(envNode, 'should extract env var name');

  // Privacy invariant: secret value must NEVER appear anywhere in serialized graph
  const serialized = JSON.stringify(graph);
  assert.ok(!serialized.includes('SUPER_SECRET_VALUE_DO_NOT_LEAK'), 'must never persist .env secret values');

  const tables = graph.nodes.filter(n => n.type === 'table').map(n => n.name.toLowerCase());
  assert.ok(tables.includes('user') && tables.includes('post'), 'should detect Prisma tables');
});

test('traces frontend fetch calls to backend Express endpoints and avoids unrelated matches', async () => {
  const files = {
    'package.json': JSON.stringify({
      name: 'demo-app',
      dependencies: { express: '^4.19.0', react: '^19.0.0' },
    }),
    'server/app.ts': `
import express from 'express';
const app = express();
export function listOrders(req: any, res: any) { res.json([]); }
export function createOrder(req: any, res: any) { res.json({}); }
app.get('/api/orders', listOrders);
app.post('/api/orders', createOrder);
`,
    'client/Orders.tsx': `
import React from 'react';
export function Orders() {
  const load = () => fetch('/api/orders');
  const submit = () => fetch('/api/orders', { method: 'POST' });
  const missing = () => fetch('/api/nonexistent');
  return <div />;
}
`,
  };

  const graph = await analyze(files);
  const fetches = graph.edges.filter(e => e.label === 'fetches');
  const submits = graph.edges.filter(e => e.label === 'submits_to');
  assert.ok(fetches.length >= 1, 'should trace GET fetch to backend endpoint');
  assert.ok(submits.length >= 1, 'should trace POST fetch to backend endpoint');
  assert.ok(graph.unresolved.some(u => u.url === '/api/nonexistent'), 'unmatched internal API call stays unresolved');

  // External package declared & referenced
  const expressPkg = graph.nodes.find(n => n.type === 'external_package' && n.name === 'express');
  assert.ok(expressPkg, 'should detect express external package');
  assert.equal(expressPkg.metadata?.referenced, true);
});
