/**
 * Bounded LRU cache. Long-running processes (watch daemon, MCP server) must not
 * grow unbounded; this caps cached entries and evicts the least-recently-used.
 * Map iteration order is insertion order, so re-inserting on get/set keeps the
 * most-recently-used at the tail and the oldest at the head.
 */
export class LruCache {
  constructor(max = 1000) {
    if (!Number.isInteger(max) || max < 1) throw new Error('LruCache max must be a positive integer');
    this.max = max;
    this.map = new Map();
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  has(key) {
    return this.map.has(key);
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return this;
  }

  delete(key) {
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}