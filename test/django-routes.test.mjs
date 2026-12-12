import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('resolves Django lambdas, re-exported views, and as_view aliases', async () => {
  const graph = await analyze({
    'views.py': `
def greeting(request):
    return None

class DetailView:
    pass
`,
    'exports.py': `
from views import greeting as public_greeting
`,
    'urls.py': `
from django.urls import path
from django.contrib.auth.decorators import login_required
from exports import public_greeting
from views import DetailView

item_handler = DetailView.as_view()
urlpatterns = [
    path('lambda/', lambda request: None),
    path('exported/', public_greeting),
    path('aliased/', item_handler),
    path('wrapped/', login_required(DetailView.as_view())),
]
`,
  });

  const route = (path) => graph.nodes.find((node) => node.type === 'route' && node.path === path);
  const handlersFor = (node) => graph.edges.filter((edge) => edge.source === node?.id && edge.label === 'handles');

  const lambda = route('/lambda');
  assert.ok(lambda);
  assert.equal(graph.nodes.find((node) => node.id === handlersFor(lambda)[0]?.target)?.name, '<lambda>');

  const reexported = route('/exported');
  assert.ok(handlersFor(reexported).some((edge) => edge.target === 'function:views.py:greeting'));

  for (const path of ['/aliased', '/wrapped']) {
    const node = route(path);
    assert.ok(node, `expected Django route ${path}`);
    assert.ok(handlersFor(node).some((edge) => edge.target === 'class:views.py:DetailView'));
  }
});

test('models Django URL collections and inline include lists as mounts', async () => {
  const graph = await analyze({
    'admin_config.py': `
class AdminSite:
    pass
site = AdminSite()
`,
    'admin_urls.py': `
from django.urls import path
urlpatterns = [path('dashboard/', lambda request: None)]
`,
    'urls.py': `
from django.urls import include, path
from admin_config import site
urlpatterns = [
    path('admin/', site.urls),
    path('admin-alt/', (site.get_urls(), 'admin', 'admin-alt')),
    path('empty/', include([])),
    path('nested/', include('admin_urls')),
]
`,
  });

  const routePaths = graph.nodes.filter((node) => node.type === 'route').map((node) => node.path);
  assert.ok(!routePaths.includes('/admin'), 'site.urls should be a mount, not a leaf route');
  assert.ok(!routePaths.includes('/admin-alt'), 'site.get_urls tuple should be a mount, not a leaf route');
  assert.ok(!routePaths.includes('/empty'), 'include([]) should be represented as a mount');

  const mounts = graph.edges.filter((edge) => edge.label === 'mounts');
  const admin = mounts.find(edge => edge.target === 'file:admin_config.py');
  assert.deepEqual(admin?.metadata.prefixes, ['/admin', '/admin-alt']);
  assert.ok(mounts.some((edge) => edge.metadata?.prefix === '/empty' && graph.nodes.some((node) => node.id === edge.target && node.type === 'router')));
  assert.ok(mounts.some((edge) => edge.metadata?.prefix === '/nested' && edge.target === 'file:admin_urls.py'));
  assert.ok(graph.nodes.some((node) => node.type === 'route' && node.path === '/nested/dashboard'));
});

test('extracts translated Django route literals', async () => {
  const graph = await analyze({
    'urls.py': `
from django.urls import path
from django.utils.translation import gettext_lazy as _
urlpatterns = [path(_('hello/'), lambda request: None)]
`,
  });
  assert.ok(graph.nodes.some((node) => node.type === 'route' && node.path === '/hello'));
});

test('inline URL lists preserve distinct same-line lambdas and starred includes are mounts', async () => {
  const graph = await analyze({ 'urls.py': `
from django.urls import include, path
urlpatterns = [
    path('prefix/', include([path('a/', lambda r: 1), path('b/', lambda r: 2)])),
    path('other/', include(*other.urls)),
]
` });
  const routes = graph.nodes.filter(n => n.type === 'route');
  assert.deepEqual(routes.map(n => n.path).sort(), ['/prefix/a', '/prefix/b']);
  const targets = routes.map(n => graph.edges.find(e => e.label === 'handles' && e.source === n.id).target);
  assert.notEqual(targets[0], targets[1]);
  assert.ok(graph.edges.some(e => e.label === 'mounts' && e.metadata.prefix === '/other'));
});

test('callable views inherit __call__ across module boundaries and cycles terminate', async () => {
  const graph = await analyze({
    'base.py': 'class Feed:\n    def __call__(self, request): pass',
    'views.py': 'import base\nclass FeedA(base.Feed): pass\nclass FeedB(FeedA): pass\nclass Loop(Loop): pass',
    'urls.py': `
from django.urls import path
import views
urlpatterns = [path('feed/', views.FeedB()), path('cycle/', views.Loop())]
`,
  });
  const links = graph.edges.filter(e => e.label === 'handles');
  assert.equal(links.length, 1);
  assert.equal(links[0].target, 'function:base.py:Feed.__call__');
  assert.equal(graph.nodes.find(n => n.id === links[0].source).path, '/feed');
});
