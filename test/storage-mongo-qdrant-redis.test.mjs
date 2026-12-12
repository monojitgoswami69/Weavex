import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('database detector tracks MongoDB collections & indexes, Qdrant vector stores, and static Redis Lua writes', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'storage-web', type: 'module', dependencies: { '@upstash/redis': '1.0.0' } }),
    'src/rate-limit.ts': [
      'import { Redis } from "@upstash/redis";',
      'const RATE_SCRIPT = `',
      '  local c = redis.call("INCR", KEYS[1])',
      '  if c == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end',
      '  return c',
      '`;',
      'export async function checkLimit(redis: Redis, key: string) {',
      '  const script = redis.createScript(RATE_SCRIPT);',
      '  return script.exec([key], ["60"]);',
      '}',
    ].join('\n'),
    'backend/pyproject.toml': '[project]\nname = "storage-py"\ndependencies = ["motor", "qdrant-client"]\n',
    'backend/database.py': [
      'from motor.motor_asyncio import AsyncIOMotorClient',
      'class Database:',
      '    def __init__(self, url: str, db_name: str):',
      '        self.client = AsyncIOMotorClient(url)',
      '        self.db = self.client["app_db"]',
      '    async def setup(self):',
      '        await self.db.sessions.create_index("uid")',
      '    async def get_doc(self, doc_id: str):',
      '        return await self.db.documents.find_one({"id": doc_id})',
      '    async def save_doc(self, payload: dict):',
      '        return await self.db["documents"].insert_one(payload)',
    ].join('\n'),
    'backend/vector_store.py': [
      'from qdrant_client import QdrantClient',
      'class VectorStore:',
      '    def __init__(self, collection: str = "documents"):',
      '        self.client = QdrantClient(path="./qdrant_data")',
      '        self.collection_name = collection',
      '    def ensure(self):',
      '        self.client.create_collection(collection_name=self.collection_name)',
      '    def add(self, pts):',
      '        self.client.upsert(collection_name=self.collection_name, points=pts)',
      '    def find(self, vec):',
      '        return self.client.search(collection_name=self.collection_name, query_vector=vec)',
    ].join('\n'),
  };

  const graph = await analyze(files);
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));

  assert.ok(nodes.has('database:mongodb:app_db'), 'MongoDB named database node');
  assert.ok(nodes.has('collection:mongodb:app_db:sessions'), 'MongoDB sessions collection');
  assert.ok(nodes.has('collection:mongodb:app_db:documents'), 'MongoDB documents collection');
  assert.ok(nodes.has('index:collection:mongodb:app_db:sessions:uid'), 'MongoDB index node');

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/database.py:Database.get_doc' &&
    e.target === 'collection:mongodb:app_db:documents' &&
    e.label === 'reads_from'));
  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/database.py:Database.save_doc' &&
    e.target === 'collection:mongodb:app_db:documents' &&
    e.label === 'writes_to'));

  assert.ok(nodes.has('collection:qdrant:backend:documents'), 'Qdrant scoped vector collection');
  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/vector_store.py:VectorStore.add' &&
    e.target === 'collection:qdrant:backend:documents' &&
    e.label === 'writes_to'));
  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/vector_store.py:VectorStore.find' &&
    e.target === 'collection:qdrant:backend:documents' &&
    e.label === 'reads_from'));

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:src/rate-limit.ts:checkLimit' &&
    e.target === 'cache:redis' &&
    e.label === 'writes_to' &&
    Array.isArray(e.metadata?.scriptCommands) &&
    e.metadata.scriptCommands.includes('INCR')));
});
