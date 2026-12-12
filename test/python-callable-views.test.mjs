import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('Django resolves imported callable instances, bound methods and partials without guessing factories', async () => {
  const graph = await analyze({
    'views.py': `
from functools import partial as bind, update_wrapper
from django.contrib.auth.decorators import permission_required
class Views:
    def __call__(self, request): pass
    def show(self, request): pass
instance = Views()
bound = instance.show
def detail(request): pass
secure = permission_required("view")(detail)
first = bind(detail, name="one")
second = update_wrapper(bind(first), detail)
unknown = arbitrary(detail)
cycle = other
other = cycle
`,
    'urls.py': `
from django.urls import path
import views
urlpatterns = [
    path("instance/", views.instance),
    path("bound/", views.bound),
    path("partial/", views.second),
    path("protected/", views.secure),
    path("unknown/", views.unknown),
    path("cycle/", views.cycle),
]
`
  });
  for (const [path, target] of Object.entries({
    instance: 'Views.__call__', bound: 'Views.show', partial: 'detail', protected: 'detail',
    unknown: null, cycle: null
  })) {
    const route = graph.nodes.find(n => n.type === 'route' && n.path === '/' + path);
    assert.ok(route);
    const links = graph.edges.filter(e => e.source === route.id && e.label === 'handles');
    assert.deepEqual(links.map(e => e.target), target ? ['function:views.py:' + target] : []);
  }
});
