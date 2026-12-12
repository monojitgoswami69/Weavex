import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('FastAPI extracts nested include_router prefixes, router deps, Annotated/Security, middleware, lifespan, WebSocket, and test dependency_overrides', async () => {
  const files = {
    'pyproject.toml': '[project]\nname = "fastapi-app"\ndependencies = ["fastapi"]\n',
    'deps.py': [
      'def verify_router():',
      '    return True',
      'def get_user():',
      '    return "u1"',
      'def get_scope():',
      '    return "admin"',
    ].join('\n'),
    'schemas.py': [
      'class ItemIn:',
      '    name: str',
      'class ItemOut:',
      '    id: str',
    ].join('\n'),
    'users.py': [
      'from typing import Annotated',
      'from fastapi import APIRouter, Depends, Security',
      'from deps import get_user, get_scope',
      'from schemas import ItemIn, ItemOut',
      '',
      'users_router = APIRouter(prefix="/users")',
      '',
      '@users_router.post("/", response_model=ItemOut)',
      'def create_item(body: ItemIn, user: Annotated[str, Depends(get_user)], scope = Security(get_scope)):',
      '    return body',
    ].join('\n'),
    'v1.py': [
      'from fastapi import APIRouter, Depends',
      'from deps import verify_router',
      'from users import users_router',
      '',
      'v1_router = APIRouter(prefix="/v1", dependencies=[Depends(verify_router)])',
      'v1_router.include_router(users_router, prefix="/org")',
    ].join('\n'),
    'main.py': [
      'from fastapi import FastAPI',
      'from v1 import v1_router',
      '',
      'def lifespan(app):',
      '    yield',
      '',
      'app = FastAPI(lifespan=lifespan)',
      'app.add_middleware("CORSMiddleware")',
      'app.include_router(v1_router, prefix="/api")',
      '',
      '@app.websocket("/ws/{room}")',
      'async def ws_room(room: str):',
      '    pass',
    ].join('\n'),
    'tests/test_api.py': [
      'from main import app',
      'from deps import get_user',
      '',
      'def fake_user():',
      '    return "test-u"',
      '',
      'app.dependency_overrides[get_user] = fake_user',
    ].join('\n'),
  };

  const graph = await analyze(files);
  const routes = new Map(graph.nodes.filter((n) => n.type === 'route').map((n) => [n.path, n]));
  assert.ok(routes.has('/api/v1/org/users'), `nested router path missing; got ${[...routes.keys()]}`);
  assert.equal(routes.get('/api/v1/org/users').method, 'POST');

  const injects = graph.edges.filter((e) => e.label === 'injects' && e.source === 'function:users.py:create_item');
  assert.ok(injects.some((e) => e.target === 'function:deps.py:get_user'), 'Annotated Depends');
  assert.ok(injects.some((e) => e.target === 'function:deps.py:get_scope'), 'Security dependency');
  assert.ok(injects.some((e) => e.target === 'function:deps.py:verify_router'), 'inherited router-level dependency');

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:users.py:create_item' && e.target === 'class:schemas.py:ItemIn' && e.label === 'accepts_type'));
  assert.ok(graph.edges.some((e) =>
    e.source === 'function:users.py:create_item' && e.target === 'class:schemas.py:ItemOut' && e.label === 'returns_type'));

  assert.ok(graph.edges.some((e) =>
    e.source === 'router:main.py:app' && e.target === 'function:main.py:lifespan' && e.label === 'handles'));

  const ws = graph.nodes.find((n) => n.type === 'websocket_event');
  assert.ok(ws && ws.metadata?.path === '/ws/{room}', 'WebSocket event node');
  assert.ok(graph.edges.some((e) => e.source === ws.id && e.target === 'function:main.py:ws_room' && e.label === 'handles'));

  const corsMw = graph.nodes.find((n) => n.type === 'middleware' && n.name === 'CORSMiddleware');
  assert.ok(corsMw, 'middleware node created');
  assert.ok(graph.edges.some((e) =>
    e.source === corsMw.id && e.target === routes.get('/api/v1/org/users').id && e.label === 'intercepts'),
    'app middleware should intercept nested router route');

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:tests/test_api.py:fake_user' &&
    e.target === 'function:deps.py:get_user' &&
    e.label === 'substitutes'), 'test dependency_overrides should emit substitutes edge');
});
