import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('Flask add_url_rule resolves positional, endpoint, and instance method handlers', async () => {
  const graph = await analyze({
    'app.py': `
from flask import Flask
app = Flask(__name__)

def positional_handler():
    return 'positional'

app.add_url_rule('/positional', None, positional_handler)

@app.endpoint('named-endpoint')
def endpoint_handler():
    return 'endpoint'

app.add_url_rule('/endpoint', endpoint='named-endpoint')

class Views:
    def instance_handler(self):
        return 'instance'

    def register(self):
        app.add_url_rule('/instance', view_func=self.instance_handler)

class BaseView:
    pass

class ChosenView:
    pass

def register_class_view():
    view = BaseView.as_view('class-view')
    view.view_class = ChosenView
    app.add_url_rule('/class-view', view_func=view)

app.add_url_rule('/endpoint-only', endpoint='only')
`,
  });

  for (const [routePath, handler] of [
    ['/positional', 'positional_handler'],
    ['/endpoint', 'endpoint_handler'],
    ['/instance', 'instance_handler'],
    ['/class-view', 'ChosenView'],
  ]) {
    const route = graph.nodes.find(node => node.type === 'route' && node.file === 'app.py' && node.path === routePath);
    assert.ok(route, `expected ${routePath} route`);
    assert.ok(graph.edges.some(edge => edge.source === route.id && edge.label === 'handles' && edge.target.endsWith(handler)),
      `${routePath} should resolve to ${handler}`);
  }
  const endpointOnly = graph.nodes.find(node => node.type === 'route' && node.path === '/endpoint-only');
  assert.equal(endpointOnly.metadata.endpointOnly, true);
  assert.ok(!graph.edges.some(edge => edge.source === endpointOnly.id && edge.label === 'handles'));
});

test('Flask route identity retains same-path routes on different subdomains', async () => {
  const graph = await analyze({
    'app.py': `
from flask import Flask
app = Flask(__name__)

@app.route('/same', subdomain='one')
def one():
    return 'one'

@app.route('/same', subdomain='two')
def two():
    return 'two'
`,
  });

  const routes = graph.nodes.filter(node => node.type === 'route' && node.file === 'app.py' && node.path === '/same');
  assert.equal(routes.length, 2);
  assert.deepEqual(new Set(routes.map(route => route.metadata.subdomain)), new Set(['one', 'two']));
  for (const [route, handler] of routes.map(route => [route, route.metadata.subdomain])) {
    assert.ok(graph.edges.some(edge => edge.source === route.id && edge.label === 'handles' && edge.target.endsWith(`:${handler}`)));
  }
});

test('Flask distinguishes inline handlers, endpoint-only rules and missing view references', async () => {
  const graph = await analyze({ 'app.py': `
from flask import Flask
app = Flask(__name__)
def setup():
    url = '/first'
    app.add_url_rule(url, url, lambda: 1); app.add_url_rule('/second', view_func=lambda: 2)
    app.add_url_rule('/link', endpoint='link')
    app.add_url_rule('/unknown', endpoint='unknown', view_func=unknown)
` });
  const byPath = path => graph.nodes.find(n => n.type === 'route' && n.path === path);
  const targets = ['/first', '/second'].map(path =>
    graph.edges.find(e => e.source === byPath(path).id && e.label === 'handles').target);
  assert.notEqual(targets[0], targets[1]);
  assert.ok(targets.every(id => graph.nodes.find(n => n.id === id)?.metadata.anonymous));
  assert.equal(byPath('/link').metadata.endpointOnly, true);
  assert.ok(!byPath('/unknown').metadata.endpointOnly);
});
