import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('same-path Flask routes remain scoped to their application owners', async () => {
  const graph = await analyze({
    'routes.py': `
from flask import Flask
public = Flask('public')
admin = Flask('admin')

@public.get('/orders')
def public_orders():
    return []

@admin.get('/orders')
def admin_orders():
    return []

@public.get('/health')
def health():
    return 'ok'
`,
  });

  const orders = graph.nodes.filter(node => node.type === 'route' && node.file === 'routes.py' && node.path === '/orders');
  assert.equal(orders.length, 2, 'each Flask application should own a distinct /orders route');
  assert.equal(new Set(orders.map(node => node.id)).size, 2);
  assert.deepEqual(new Set(orders.map(node => node.method)), new Set(['GET']));
  assert.deepEqual(new Set(orders.map(route => graph.edges.find(edge => edge.source === route.id && edge.label === 'handles')?.target)),
    new Set(graph.nodes.filter(node => ['public_orders', 'admin_orders'].includes(node.name)).map(node => node.id)));

  const health = graph.nodes.find(node => node.type === 'route' && node.file === 'routes.py' && node.path === '/health');
  assert.equal(health?.id, 'route:routes.py:GET:%2Fhealth', 'a unique route keeps its established ID');
});

test('same-path FastAPI routes on separate routers keep separate handlers', async () => {
  const graph = await analyze({
    'routes.py': `
from fastapi import APIRouter
public = APIRouter()
admin = APIRouter()

@public.get('/orders')
def public_orders():
    return []

@admin.get('/orders')
def admin_orders():
    return []
`,
  });

  const orders = graph.nodes.filter(node => node.type === 'route' && node.file === 'routes.py' && node.path === '/orders');
  assert.equal(orders.length, 2);
  assert.deepEqual(new Set(orders.map(route => graph.edges.find(edge => edge.source === route.id && edge.label === 'handles')?.target)),
    new Set(graph.nodes.filter(node => ['public_orders', 'admin_orders'].includes(node.name)).map(node => node.id)));
});

test('same-path Express routes on separate applications keep separate handlers', async () => {
  const graph = await analyze({
    'routes.js': `
import express from 'express';
const publicApp = express();
const adminApp = express();
function publicOrders(req, res) { res.send('public'); }
function adminOrders(req, res) { res.send('admin'); }
publicApp.get('/orders', publicOrders);
adminApp.get('/orders', adminOrders);
`,
  });

  const orders = graph.nodes.filter(node => node.type === 'route' && node.file === 'routes.js' && node.path === '/orders');
  assert.equal(orders.length, 2);
  assert.deepEqual(new Set(orders.map(route => graph.edges.find(edge => edge.source === route.id && edge.label === 'handles')?.target)),
    new Set(graph.nodes.filter(node => ['publicOrders', 'adminOrders'].includes(node.name)).map(node => node.id)));
});

test('local Flask fixtures reusing app and handler names retain separate scopes', async () => {
  const graph = await analyze({ 'test_routes.py': `
from flask import Flask

def test_first(app):
    @app.get('/')
    def index(): return 'one'

def test_second(app):
    @app.get('/')
    def index(): return 'two'
` });
  const routes = graph.nodes.filter(n => n.type === 'route');
  assert.equal(routes.length, 2);
  for (const route of routes) {
    const links = graph.edges.filter(e => e.source === route.id && e.label === 'handles');
    assert.equal(links.length, 1);
    assert.equal(links[0].target, 'function:test_routes.py:' + route.metadata.owner.split('.')[0] + '.index');
  }
});

test('Flask add_url_rule fixtures reusing app and handler names retain separate scopes', async () => {
  const graph = await analyze({ 'test_routes.py': `
from flask import Flask

def test_first(app):
    def index(): return 'one'
    app.add_url_rule('/', view_func=index)

def test_second(app):
    def index(): return 'two'
    app.add_url_rule('/', view_func=index)
` });
  const routes = graph.nodes.filter(n => n.type === 'route');
  assert.equal(routes.length, 2);
  for (const route of routes) {
    const links = graph.edges.filter(e => e.source === route.id && e.label === 'handles');
    assert.equal(links.length, 1);
    assert.equal(links[0].target, 'function:test_routes.py:' + route.metadata.owner.split('.')[0] + '.index');
  }
});
