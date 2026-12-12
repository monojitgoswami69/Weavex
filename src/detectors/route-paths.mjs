/** Route path helpers shared by the JavaScript and Python backend detectors. */

/** Normalize an HTTP path: collapse duplicate slashes, ensure leading `/`, strip trailing slash (except `/`). */
export function normalizeRoutePath(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  let p = raw.trim().split(/[?#]/)[0];
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

/** Join route prefix and suffix cleanly. */
export function joinRoutePaths(prefix, suffix) {
  const a = String(prefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  const b = String(suffix ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!a && !b) return '/';
  return normalizeRoutePath('/' + [a, b].filter(Boolean).join('/'));
}

export function extractRouteParams(routePath) {
  const params = [];
  for (const m of routePath.matchAll(/:([A-Za-z_][\w]*)/g)) params.push(m[1]);
  for (const m of routePath.matchAll(/\[(?:\.\.\.)?([A-Za-z_][\w]*)\]/g)) params.push(m[1]);
  for (const m of routePath.matchAll(/<(?:[a-z]+:)?([A-Za-z_][\w]*)>/g)) params.push(m[1]);
  for (const m of routePath.matchAll(/\{([A-Za-z_][\w]*)(?::[^}]+)?\}/g)) params.push(m[1]);
  return [...new Set(params)];
}
