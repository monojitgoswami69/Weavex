import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

const callEdges = (graph) => graph.edges.filter((edge) => edge.label === 'calls');
const findCall = (graph, source, target) => callEdges(graph).find((edge) => edge.source === source && edge.target === target);

// Fix 5 (MED coverage): same-file `this.*` prototype dispatch.
// `res.send = function(){ this.json(); }` dispatches on `res`, whose members are
// assigned in the same file. Add an INFERRED structural fallback (express E15/16).
test('resolves same-file this.* prototype dispatch as INFERRED', async () => {
  const files = {
    'lib/response.js': `var res = Object.create(null);
module.exports = res;
res.send = function send(body) { return this.json(body); };
res.json = function json(obj) { return this.send(obj); };`,
  };
  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  const sendJson = findCall(graph, 'function:lib/response.js:res.send', 'function:lib/response.js:res.json');
  const jsonSend = findCall(graph, 'function:lib/response.js:res.json', 'function:lib/response.js:res.send');
  assert.ok(sendJson, 'res.send -> res.json linked');
  assert.ok(jsonSend, 'res.json -> res.send linked');
  assert.equal(sendJson.provenance, 'INFERRED');
  assert.equal(sendJson.file, 'lib/response.js');
  assert.ok(Number.isInteger(sendJson.line) && sendJson.line > 0);
});

// Fix 5: application.js this.defaultConfiguration (express E24).
test('resolves this.defaultConfiguration within the same application object', async () => {
  const files = {
    'lib/application.js': `var app = {};
app.init = function init() { this.defaultConfiguration(); };
app.defaultConfiguration = function defaultConfiguration() { this.set('x', 1); };
app.set = function set(key, value) { return value; };
module.exports = app;`,
  };
  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  assert.ok(findCall(graph, 'function:lib/application.js:app.init', 'function:lib/application.js:app.defaultConfiguration'));
  assert.ok(findCall(graph, 'function:lib/application.js:app.defaultConfiguration', 'function:lib/application.js:app.set'));
});

// Fix 5: prototype-chain form `Foo.prototype.bar = function(){ this.baz(); }`.
test('resolves this.* on a prototype-chain assignment surface', async () => {
  const files = {
    'lib/widget.js': `function Widget() {}
Widget.prototype.bar = function bar() { return this.baz(); };
Widget.prototype.baz = function baz() { return 1; };
module.exports = Widget;`,
  };
  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  const edge = findCall(graph, 'function:lib/widget.js:Widget.prototype.bar', 'function:lib/widget.js:Widget.prototype.baz');
  assert.ok(edge, 'prototype bar -> baz linked');
  assert.equal(edge.provenance, 'INFERRED');
});

// Fix 5 negative control: `this.get` on an external app object (no same-file
// member assignment) must NOT fabricate an edge (express examples/resource).
test('does not resolve this.* when the member is not assigned in the same file', async () => {
  const files = {
    'examples/resource/index.js': `var app = require('express');
app.resource = function resource() { this.get('/users', function (req, res) { res.send('ok'); }); };`,
  };
  const graph = await analyze(files, null, null, { analysisMode: 'structural' });
  assert.ok(!callEdges(graph).some((edge) => edge.source === 'function:examples/resource/index.js:app.resource' && /:get$/.test(edge.target)),
    'no fabricated this.get edge for an external receiver');
});

// Fix 5: the fallback also surfaces in full mode (compiler cannot type `this`
// without @types, so the structural INFERRED edge must survive).
test('same-file this.* fallback survives in full semantic mode', async () => {
  const files = {
    'lib/response.js': `var res = Object.create(null);
module.exports = res;
res.send = function send(body) { return this.json(body); };
res.json = function json(obj) { return obj; };`,
  };
  const graph = await analyze(files, null, null, { analysisMode: 'full' });
  assert.ok(findCall(graph, 'function:lib/response.js:res.send', 'function:lib/response.js:res.json'));
});
