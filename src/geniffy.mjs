// Geniffy REST API v1 client (verified against https://docs.geniffy.com/api, docs updated 2026-12-13).
//
// Weavex uses Geniffy as its OPTIONAL managed semantic-retrieval + engineering-memory layer.
// This client is server-side only: the API key is read from the process environment and is
// NEVER persisted, returned in results, or written to logs/errors. The local deterministic
// graph remains the source of structural truth and works fully without Geniffy.
//
// Transport: Node's global fetch (Node >= 22). `fetchImpl` is injectable for deterministic
// unit tests (mocked Geniffy). No SDK dependency is added; the SDK (`npm i geniffy`) is a thin
// wrapper over this same REST contract.
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const GENIFFY_BASE_URL = 'https://api.geniffy.com/v1';
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RETRIES = 2;

/** Structured Geniffy API error. Carries the documented envelope; never carries the API key. */
export class GeniffyError extends Error {
  constructor({ code, status, message, requestId, retryAfter, param }) {
    super(message || `Geniffy request failed (${code || status || 'unknown'})`);
    this.name = 'GeniffyError';
    this.code = code || null;
    this.status = status ?? null;
    this.requestId = requestId || null;
    this.retryAfter = retryAfter ?? null;
    this.param = param || null;
  }
}

/** A space name: <=128 chars of [A-Za-z0-9._@+-], starting with a letter, digit or '+'. */
export function isValidSpaceName(name) {
  return typeof name === 'string' && name.length >= 1 && name.length <= 128
    && /^[A-Za-z0-9+][A-Za-z0-9._@+-]*$/.test(name);
}

/**
 * Derive a stable, isolated default space for a repository so two clones/agents of the same
 * project share one space (PS-05 Path 2) while different repositories stay isolated. Callers
 * may override with an explicit shared --space for teammates.
 */
export function deriveSpaceName(repoIdentity) {
  const hash = createHash('sha256').update(String(repoIdentity || 'weavex')).digest('hex').slice(0, 16);
  return `weavex_${hash}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildUrl(baseUrl, path, query) {
  const url = new URL(baseUrl.replace(/\/$/, '') + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function headerGet(headers, name) {
  try {
    if (headers && typeof headers.get === 'function') return headers.get(name);
    if (headers && typeof headers === 'object') return headers[name] ?? headers[name.toLowerCase()] ?? null;
  } catch { /* ignore */ }
  return null;
}

/**
 * Create a Geniffy client bound to one API key + one project space.
 * @param {object} opts
 * @param {string} opts.apiKey      Geniffy API key (from env; never logged/persisted).
 * @param {string} opts.space       Project space name (X-Geniffy-Space).
 * @param {string} [opts.baseUrl]   API base (default https://api.geniffy.com/v1).
 * @param {Function} [opts.fetchImpl] Injectable fetch for tests.
 * @param {number} [opts.timeoutMs] Per-request timeout.
 * @param {number} [opts.maxRetries] Retries for transient failures.
 */
export function createGeniffyClient(opts = {}) {
  const apiKey = opts.apiKey;
  const space = opts.space;
  const baseUrl = opts.baseUrl || GENIFFY_BASE_URL;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxRetries = Number.isInteger(opts.maxRetries) ? opts.maxRetries : DEFAULT_MAX_RETRIES;

  if (typeof apiKey !== 'string' || !apiKey) {
    throw new GeniffyError({ code: 'bad_key', status: 401, message: 'Geniffy API key is missing. Set GENIFFY_API_KEY in the environment (never commit it).' });
  }
  if (!isValidSpaceName(space)) {
    throw new GeniffyError({ code: 'bad_space', status: 422, param: 'space', message: 'A valid Geniffy space name is required (letters, digits, . _ @ + -, <=128 chars).' });
  }
  if (typeof fetchImpl !== 'function') {
    throw new GeniffyError({ code: 'invalid_request', status: 0, message: 'No fetch implementation available (Node >= 22 required).' });
  }

  /**
   * Perform one request with bounded timeout + transient retry.
   * `idempotent` adds (external_id) may retry on never-reached/429; reads retry on 408/429/5xx/network.
   */
  async function request(method, path, { body, query, idempotent = false, read = false, timeout = timeoutMs } = {}) {
    const url = buildUrl(baseUrl, path, query);
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'X-Geniffy-Space': space,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      let res;
      let networkError = null;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        networkError = err;
      } finally {
        clearTimeout(timer);
      }

      if (networkError) {
        const aborted = networkError?.name === 'AbortError';
        const retryable = !aborted || method === 'GET' || read;
        if (retryable && attempt < maxRetries) {
          attempt += 1;
          await sleep(Math.min(500 * attempt, 2000));
          continue;
        }
        throw new GeniffyError({
          code: aborted ? 'timeout' : 'network',
          status: 0,
          message: aborted
            ? `Geniffy request timed out after ${timeout}ms (${method} ${path}).`
            : `Could not reach Geniffy (${method} ${path}): ${networkError?.message || 'network error'}. Local graph tools still work.`,
        });
      }

      const status = res.status;
      const requestId = headerGet(res.headers, 'x-request-id');
      const retryAfterRaw = headerGet(res.headers, 'retry-after');
      const retryAfter = retryAfterRaw != null ? Number(retryAfterRaw) : null;
      let payload = null;
      try { payload = await res.json(); } catch { payload = null; }

      if (res.ok) return payload;

      const env = payload?.error ?? {};
      const code = env.code || null;
      const message = env.message || `Geniffy returned HTTP ${status} for ${method} ${path}.`;
      const transient = status === 408 || status === 429 || status >= 500 || code === 'busy' || code === 'not_ready';
      // Reads retry on transient; idempotent adds retry on 429/409(busy)/5xx; non-idempotent adds do not.
      const mayRetry = transient && (method === 'GET' || read || idempotent || status === 429);
      if (mayRetry && attempt < maxRetries) {
        attempt += 1;
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : Math.min(500 * attempt, 2000);
        await sleep(waitMs);
        continue;
      }
      throw new GeniffyError({ code, status, message, requestId, retryAfter, param: env.param });
    }
  }

  const client = {
    space,
    baseUrl,
    // --- Add memories (sources) ---
    addMemory(input = {}) {
      const body = { space };
      for (const key of ['text', 'url', 'messages', 'title', 'said_at', 'timezone', 'external_id', 'session', 'session_meta', 'labels']) {
        if (input[key] !== undefined) body[key] = input[key];
      }
      return request('POST', '/memories', { body, idempotent: Boolean(input.external_id) });
    },
    addBatch(items = []) {
      return request('POST', '/memories/batch', { body: { items, space }, idempotent: true });
    },
    // --- Recall ---
    search(input = {}) {
      const body = { space };
      for (const key of ['q', 'limit', 'kind', 'labels']) if (input[key] !== undefined) body[key] = input[key];
      return request('POST', '/search', { body, read: true });
    },
    briefing(input = {}) {
      const body = { space };
      for (const key of ['project', 'cue', 'budget_chars', 'tool', 'session', 'turn', 'skip_memories', 'skip_lessons']) {
        if (input[key] !== undefined) body[key] = input[key];
      }
      return request('POST', '/briefing', { body, read: true });
    },
    context(input = {}) {
      const body = { space };
      for (const key of ['question', 'limit', 'kind', 'with_sources', 'labels']) if (input[key] !== undefined) body[key] = input[key];
      return request('POST', '/context', { body, read: true });
    },
    ask(input = {}) {
      const body = { space };
      for (const key of ['question', 'labels']) if (input[key] !== undefined) body[key] = input[key];
      return request('POST', '/ask', { body, read: true });
    },
    listMemories(input = {}) {
      return request('GET', '/memories', { query: { space, limit: input.limit, cursor: input.cursor, kind: input.kind, label: input.label } });
    },
    // --- Sources (readiness / deletion by stable external id) ---
    getSource(input = {}) {
      if (input.id) return request('GET', `/sources/${encodeURIComponent(input.id)}`, { query: { space, wait: input.wait } });
      return request('GET', '/sources', { query: { space, external_id: input.external_id, status: input.status, limit: input.limit, cursor: input.cursor } });
    },
    waitSource(id, seconds = 30) {
      return request('GET', `/sources/${encodeURIComponent(id)}`, { query: { space, wait: Math.min(Math.max(seconds, 0), 50) }, timeout: Math.max(timeoutMs, (Math.min(seconds, 50) + 5) * 1000) });
    },
    deleteSource(input = {}) {
      if (input.id) return request('DELETE', `/sources/${encodeURIComponent(input.id)}`, { query: { space }, idempotent: true });
      return request('DELETE', '/sources', { query: { space, external_id: input.external_id }, idempotent: true });
    },
    deleteSourcesByLabel(labels = []) {
      return request('DELETE', '/sources', { query: { space, label: labels }, idempotent: true });
    },
    // --- Correct / forget ---
    correctMemory(id, text) {
      return request('PATCH', `/memories/${encodeURIComponent(id)}`, { body: { text }, idempotent: true });
    },
    forgetMemory(id) {
      return request('DELETE', `/memories/${encodeURIComponent(id)}`, { idempotent: true });
    },
    forgetSpace(targetSpace = space) {
      return request('DELETE', `/spaces/${encodeURIComponent(targetSpace)}`, { idempotent: true });
    },
    // --- Sessions: whole conversations WITH tool calls → Geniffy learns skills + attempts ---
    saveSession(input = {}) {
      const body = { space };
      for (const key of ['messages', 'session', 'session_meta', 'project', 'title', 'said_at', 'timezone', 'external_id', 'labels', 'tool']) {
        if (input[key] !== undefined) body[key] = input[key];
      }
      return request('POST', '/memories', { body, idempotent: Boolean(input.external_id || input.session) });
    },
    listSessions(input = {}) {
      return request('GET', '/sessions', { query: { space, project: input.project, tool: input.tool, q: input.q, result: input.result, failed: input.failed, limit: input.limit, before: input.before }, read: true });
    },
    getSession(id) {
      return request('GET', `/sessions/${encodeURIComponent(id)}`, { query: { space }, read: true });
    },
    // --- Skills (proven fixes) + attempts (failed fixes), matched by the error's own words ---
    matchSkills(input = {}) {
      const body = { space };
      // The command goes INTO text on its own "$ " line; the API matches on the error's own words.
      for (const key of ['project', 'text', 'k', 'tool', 'session']) if (input[key] !== undefined) body[key] = input[key];
      return request('POST', '/skills/match', { body, read: true });
    },
    listSkills(input = {}) {
      return request('GET', '/skills', { query: { space, project: input.project, tool: input.tool, limit: input.limit }, read: true });
    },
    listRetiredSkills(input = {}) {
      return request('GET', '/skills/retired', { query: { space, project: input.project, limit: input.limit }, read: true });
    },
    listAttempts(input = {}) {
      return request('GET', '/attempts', { query: { space, project: input.project, tool: input.tool, live_only: input.live_only, limit: input.limit }, read: true });
    },
    /** Say whether every file/name a skill uses was found (ok) and what was not (missing, ≤12). */
    checkSkill(id, input = {}) {
      const body = { ok: Boolean(input.ok) };
      if (input.missing !== undefined) body.missing = input.missing;
      return request('POST', `/skills/${encodeURIComponent(id)}/check`, { body, idempotent: true });
    },
    /** Record whether a matched skill helped (true) or failed again (false). Counts toward retirement. */
    skillOutcome(id, helped) {
      return request('POST', `/skills/${encodeURIComponent(id)}/outcome`, { body: { helped: Boolean(helped) } });
    },
    // --- Keys / usage ---
    createKey(input = {}) {
      const body = { space: input.space || space };
      for (const key of ['name', 'expires_at', 'rpm']) if (input[key] !== undefined) body[key] = input[key];
      return request('POST', '/keys', { body });
    },
    usage() {
      return request('GET', '/usage', { query: { space } });
    },
    /** Lightweight connectivity/credential check used by `memory status`. */
    async ping() {
      const started = Date.now();
      const data = await request('GET', '/usage', { query: { space } });
      return { ok: true, latencyMs: Date.now() - started, plan: data?.plan ?? null, space: data?.space ?? space };
    },
  };
  return client;
}

/**
 * Resolve a client from the environment + config without ever exposing the key.
 * Returns null when memory is unconfigured/disabled or no key is present (offline-safe).
 */
export function clientFromEnv(config, { fetchImpl, baseUrl, timeoutMs, maxRetries } = {}) {
  const apiKey = process.env.GENIFFY_API_KEY;
  if (!config?.enabled || !config?.space || typeof apiKey !== 'string' || !apiKey) return null;
  return createGeniffyClient({ apiKey, space: config.space, fetchImpl, baseUrl: baseUrl || config.apiBase || GENIFFY_BASE_URL, timeoutMs, maxRetries });
}

/**
 * Optionally load GENIFFY_API_KEY / GENIFFY_API_BASE from a local, gitignored .env file.
 * Only these two keys are read; existing environment values win; values are NEVER logged.
 * This is a convenience — exporting the variable in the shell works identically.
 */
export function loadMemoryEnv(root) {
  try {
    const file = join(root, '.env');
    if (!existsSync(file)) return;
    const text = readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?(GENIFFY_API_KEY|GENIFFY_API_BASE)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (val && process.env[key] === undefined) process.env[key] = val;
    }
  } catch { /* unreadable .env is ignored; environment still applies */ }
}
