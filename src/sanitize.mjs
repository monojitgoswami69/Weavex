/**
 * Centralized metadata sanitization and privacy guard for Weavex.
 *
 * Ensures that URL credentials, fragments, sensitive query parameter values,
 * raw authorization headers, connection strings, tokens, and secret literals
 * are NEVER persisted to SQLite, cached in memory, exposed via HTTP APIs,
 * or forwarded to optional AI endpoints.
 */

export const SANITIZER_VERSION = 2;

const LEGACY_ENRICHMENT_GRAPH_KEYS = [
  'enrichment', 'enrichmentStatus', 'enrichmentQueue', 'enrichmentCache', 'pendingEnrichment',
];

const LEGACY_ENRICHMENT_NODE_KEYS = [
  'summary', 'summaryDigest', 'aiSummary', 'aiPurpose', 'aiDescription', 'aiInsights',
  'enrichmentStatus', 'enrichedAt', 'enrichmentVersion', 'enrichmentError',
  'enrichmentProvider', 'enrichmentHash', 'pendingEnrichment',
];

/** Strip obsolete background-enrichment fields from legacy graphs while preserving structural fields. */
export function stripLegacyEnrichment(graph) {
  if (!graph || typeof graph !== 'object') return graph;
  for (const key of LEGACY_ENRICHMENT_GRAPH_KEYS) {
    if (key in graph) delete graph[key];
  }
  if (Array.isArray(graph.nodes)) {
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object') continue;
      for (const key of LEGACY_ENRICHMENT_NODE_KEYS) {
        if (key in node) delete node[key];
      }
    }
  }
  return graph;
}

const SENSITIVE_KEY_RE = /^(?:key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|secret|client[_-]?secret|password|passwd|pwd|pass|session|session[_-]?id|sid|jwt|sig|signature|x-api-key|credential|credentials|private[_-]?key|code|verifier|state|cookie|set-cookie|sas|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

const SENSITIVE_CONTAINER_KEYS = new Set([
  'headers', 'authorization', 'auth', 'cookie', 'cookies', 'set-cookie',
  'password', 'passwd', 'secret', 'secrets', 'token', 'accessToken',
  'refreshToken', 'apiKey', 'api_key', 'privateKey', 'private_key',
  'credentials', 'connectionString', 'connection_string', 'dsn',
  'rawBody', 'body', 'rawCommand', 'sourceText', 'codeSnippet',
]);

const SECRET_VALUE_PATTERNS = [
  // Bearer / Basic auth headers
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, '$1 [REDACTED]'],
  // Connection strings with embedded userinfo: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@'],
  // Well-known token prefixes
  [/\b(sk_(?:live|test)_[A-Za-z0-9]{10,}|pk_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g, '[REDACTED]'],
  // Query parameters anywhere in a raw string: ?token=abc or &api_key=xyz
  [/([?&][A-Za-z0-9_.-]{1,64})=([^&#\s"'`]+)/g, '$1=[REDACTED]'],
  // Encoded route/query strings often appear in framework declarations and logs.
  [/(%3[fF]|%26)([A-Za-z0-9_.-]{1,64})(%3[dD])((?:%[0-9a-fA-F]{2}|[^%&#\s"'`])+)/g, '$1$2$3[REDACTED]'],
];

/**
 * Sanitize a URL or route string for safe metadata storage.
 * - Strips userinfo (user:pass@) and #fragments.
 * - Strips all query parameter values (retains parameter names only).
 */
export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  // Handle full http/https or custom-scheme URLs (including template placeholders `${}`)
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const placeholder = '__WEAVEX_VAR__';
  const safeInput = trimmed.replace(/\$\{\}/g, placeholder);

  if (hasScheme) {
    try {
      const parsed = new URL(safeInput);
      const paramNames = [...new Set([...parsed.searchParams.keys()])]
        .map(k => k.replaceAll(placeholder, '${}'))
        .filter(Boolean);
      const base = `${parsed.origin}${parsed.pathname}`.replaceAll(placeholder, '${}');
      return paramNames.length ? `${base}?${paramNames.join('&')}` : base;
    } catch {
      // Fall through to string-level sanitization
    }
  }

  // Strip fragment and userinfo
  let cleaned = trimmed.replace(/#[\s\S]*$/, '');
  cleaned = cleaned.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/i, '$1');

  const qIdx = cleaned.indexOf('?');
  if (qIdx >= 0) {
    const base = cleaned.slice(0, qIdx);
    const qs = cleaned.slice(qIdx + 1);
    const keys = [...new Set(
      qs.split('&')
        .map(part => part.split('=')[0]?.trim())
        .filter(k => k && k !== '${}'),
    )];
    return keys.length ? `${base}?${keys.join('&')}` : base;
  }
  return cleaned;
}

/** Extract unique query parameter names without their values. */
export function extractQueryParamNames(rawUrl) {
  if (typeof rawUrl !== 'string') return [];
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) return [];
  const qs = rawUrl.slice(qIdx + 1).replace(/#[\s\S]*$/, '');
  return [...new Set(
    qs.split('&')
      .map(p => p.split('=')[0]?.trim())
      .filter(k => k && !k.includes('${}')),
  )];
}

/** Redact secrets, tokens, credentials, and query parameter values from arbitrary strings. */
export function sanitizeString(value) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Sanitize a module specifier (import / re-export / require / dynamic-import).
 *
 * Specifiers are URL-like references, so we strip userinfo exactly like
 * sanitizeUrl (covering BOTH `user:pass@` and username-only `user@`, which
 * sanitizeString alone does not redact), then run the value-level secret
 * redaction so embedded tokens and query-parameter values are masked just as
 * elsewhere. Legitimate specifiers (relative paths, package names, bare URLs
 * without secrets) are returned byte-identical. Idempotent.
 */
export function sanitizeSpecifier(value) {
  if (typeof value !== 'string') return value;
  const withoutUserinfo = value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/i, '$1');
  return sanitizeString(withoutUserinfo);
}

/**
 * Sanitize the structural facts cache (`graph._fileFacts`) IN PLACE.
 *
 * Every string value (module specifiers under `imports[].specifier`,
 * `js.imports[].source`, `js.reexports[].source`, `js.callSites[].source`,
 * `js.jsxCalls[].source`, and any other nested string) is passed through
 * sanitizeSpecifier. Keys, object/array shapes, and non-string values are
 * preserved so the analyzer/resolvers keep consuming the same structure.
 *
 * In-place mutation preserves shared references (DAG-safe) and object identity;
 * a WeakSet of visited objects cuts cycles. sanitizeSpecifier is idempotent, so
 * repeated calls are stable.
 */
export function sanitizeFileFacts(facts) {
  if (!facts || typeof facts !== 'object') return facts;
  const seen = new WeakSet();
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const item = obj[i];
        if (typeof item === 'string') obj[i] = sanitizeSpecifier(item);
        else walk(item);
      }
      return;
    }
    for (const key of Object.keys(obj)) {
      const item = obj[key];
      if (typeof item === 'string') obj[key] = sanitizeSpecifier(item);
      else walk(item);
    }
  };
  walk(facts);
  return facts;
}

// Structural graph-node metadata fields that share names with OAuth/query secrets.
// They are preserved ONLY as direct string fields of node-shaped objects (string
// `id` + string `type`), and still pass through value-level secret redaction.
const STRUCTURAL_NODE_FIELDS = new Set(['signature', 'code', 'state']);

/** Recursively sanitize a metadata/evidence/diagnostic object in a cycle-safe, bounded way. */
export function sanitizeValue(value, keyName = '', depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  if (depth > 8) return undefined;

  if (typeof value === 'string') {
    if (keyName === 'url' || keyName === 'target' || keyName === 'destination' || keyName === 'origin') {
      return sanitizeUrl(value);
    }
    if (SENSITIVE_KEY_RE.test(keyName) && keyName !== 'env_var') {
      return '[REDACTED]';
    }
    return sanitizeString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  // `seen` tracks the current ANCESTOR PATH only: shared (non-cyclic) references
  // are sanitized again at each occurrence instead of being silently dropped.
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => sanitizeValue(item, keyName, depth + 1, seen));
    }

    const isGraphNode = typeof value.id === 'string' && typeof value.type === 'string';
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isGraphNode && STRUCTURAL_NODE_FIELDS.has(k) && typeof v === 'string') {
        out[k] = sanitizeString(v);
        continue;
      }
      if (SENSITIVE_CONTAINER_KEYS.has(k) || (SENSITIVE_KEY_RE.test(k) && k !== 'queryKeys' && k !== 'envVars')) {
        continue;
      }
      const clean = sanitizeValue(v, k, depth + 1, seen);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Sanitize an entire Weavex graph object before persistence, API response, or export. */
export function sanitizeGraph(graph) {
  if (!graph || typeof graph !== 'object') return graph;
  stripLegacyEnrichment(graph);

  // Some graph identifiers encode route paths. Sanitize those opaque IDs only
  // when needed, and rewrite edge endpoints through the same mapping. Keep all
  // ordinary IDs unchanged; add a local suffix only if redaction merges IDs.
  const idMap = new Map();
  const usedIds = new Set();
  if (Array.isArray(graph.nodes)) {
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object' || typeof node.id !== 'string') continue;
      const cleanId = sanitizeString(node.id);
      let nextId = cleanId;
      if (usedIds.has(nextId)) {
        let suffix = 2;
        while (usedIds.has(`${cleanId}~${suffix}`)) suffix++;
        nextId = `${cleanId}~${suffix}`;
      }
      usedIds.add(nextId);
      if (nextId !== node.id) idMap.set(node.id, nextId);
      node.id = nextId;
    }
  }

  if (Array.isArray(graph.nodes)) {
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'external_api' && typeof node.name === 'string') {
        node.name = sanitizeUrl(node.name);
      } else if (typeof node.name === 'string') {
        node.name = sanitizeString(node.name);
      }
      // Paths and labels can contain route/query snippets. ID changes above are
      // limited to strings the sanitizer actually changes and remapped in edges.
      for (const key of ['path', 'className', 'method']) {
        if (typeof node[key] === 'string') node[key] = sanitizeString(node[key]);
      }
      if (node.metadata) node.metadata = sanitizeValue(node.metadata, 'metadata');
    }
  }

  if (Array.isArray(graph.edges)) {
    for (const edge of graph.edges) {
      if (!edge || typeof edge !== 'object') continue;
      if (idMap.has(edge.source)) edge.source = idMap.get(edge.source);
      if (idMap.has(edge.target)) edge.target = idMap.get(edge.target);
      if (edge.metadata) edge.metadata = sanitizeValue(edge.metadata, 'metadata');
      if (Array.isArray(edge.evidence)) {
        edge.evidence = edge.evidence.map(ev => sanitizeValue(ev, 'evidence'));
      }
    }
  }

  if (Array.isArray(graph.unresolved)) {
    graph.unresolved = graph.unresolved.map(item => sanitizeValue(item, 'unresolved'));
  }

  if (Array.isArray(graph.diagnostics)) {
    graph.diagnostics = graph.diagnostics.map(d =>
      typeof d === 'string' ? sanitizeString(d) : sanitizeValue(d, 'diagnostic'));
  }

  // I-SEC-01: the structural facts cache carries module specifiers verbatim.
  // Redact credentials/tokens inside them at BOTH persistence and load so raw
  // secrets never reach SQLite or a served graph. Structure is preserved.
  if (graph._fileFacts && typeof graph._fileFacts === 'object') {
    sanitizeFileFacts(graph._fileFacts);
  }

  graph.sanitizedVersion = SANITIZER_VERSION;
  return graph;
}
