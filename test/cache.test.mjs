import test from 'node:test';
import assert from 'node:assert/strict';
import { LruCache } from '../src/cache.mjs';

test('LruCache evicts least-recently-used beyond max', () => {
  const c = new LruCache(2);
  c.set('a', 1); c.set('b', 2); c.set('c', 3);
  assert.equal(c.size, 2);
  assert.equal(c.has('a'), false);
  assert.equal(c.get('b'), 2);
  assert.equal(c.get('c'), 3);
});

test('LruCache get refreshes recency', () => {
  const c = new LruCache(2);
  c.set('a', 1); c.set('b', 2);
  c.get('a'); // a is now most-recent
  c.set('c', 3); // should evict b, not a
  assert.equal(c.has('a'), true);
  assert.equal(c.has('b'), false);
  assert.equal(c.has('c'), true);
});

test('LruCache set updates existing without growing', () => {
  const c = new LruCache(2);
  c.set('a', 1); c.set('a', 9);
  assert.equal(c.size, 1);
  assert.equal(c.get('a'), 9);
  c.delete('a');
  assert.equal(c.has('a'), false);
  c.clear();
  assert.equal(c.size, 0);
});

test('LruCache rejects invalid max', () => {
  assert.throws(() => new LruCache(0), /positive integer/);
  assert.throws(() => new LruCache(1.5), /positive integer/);
});