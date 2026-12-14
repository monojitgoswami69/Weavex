import path from 'node:path';
import ts from 'typescript';
import { applicationModel, ownerOf } from '../applications.mjs';
import { parseComposeLaunch, parseJsonLenient } from '../app-manifests.mjs';
import { syntaxProgramFor } from '../typescript.mjs';
import { normalizeRoutePath } from './backend.mjs';
import { PROVENANCE } from '../schema.mjs';
import { sanitizeUrl, extractQueryParamNames } from '../sanitize.mjs';

const clean = (file) => String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const AXIOS_METHODS = new Map([
  ['get', 'GET'], ['post', 'POST'], ['put', 'PUT'],
  ['patch', 'PATCH'], ['delete', 'DELETE'], ['head', 'HEAD'], ['options', 'OPTIONS'],
]);
const AXIOS_BODY_METHODS = new Set(['post', 'put', 'patch']);
const HTTP_CLIENT_PACKAGES = new Set(['axios', 'ky', 'got', 'superagent']);
const FETCH_PACKAGES = new Set(['node-fetch', 'undici', 'cross-fetch', 'isomorphic-fetch', 'whatwg-fetch']);
const SAME_ORIGIN_TOKEN = '__WEAVEX_SAME_ORIGIN__';
const MAX_PROP_DEPTH = 8;
const MAX_WRAPPER_HOPS = 3;

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function fileDir(file) {
  const idx = file.lastIndexOf('/');
  return idx >= 0 ? file.slice(0, idx) : '';
}

function commonDirPrefixLen(fileA, fileB) {
  const partsA = fileDir(fileA).split('/').filter(Boolean);
  const partsB = fileDir(fileB).split('/').filter(Boolean);
  const limit = Math.min(partsA.length, partsB.length);
  let i = 0;
  while (i < limit && partsA[i] === partsB[i]) i++;
  return i;
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '[::1]' || h === '::1';
}

function hasDynamicHost(rawUrl) {
  const m = rawUrl.match(/^https?:\/\/([^/?#]+)/i);
  return Boolean(m && m[1].includes('${}'));
}

function parseSafeOrigin(rawUrl) {
  if (!/^https?:\/\//i.test(rawUrl) || hasDynamicHost(rawUrl)) return null;
  try {
    const safe = rawUrl.replace(/\$\{\}/g, 'weavex_param');
    const u = new URL(safe);
    return sanitizeUrl(u.origin).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function parseSafeUrlParts(rawUrl) {
  if (!/^https?:\/\//i.test(rawUrl)) return null;
  const hostDynamic = hasDynamicHost(rawUrl);
  try {
    const safe = rawUrl.replace(/\$\{\}/g, 'weavex_param');
    const u = new URL(safe);
    const port = u.port ? Number(u.port) : null;
    return {
      origin: hostDynamic ? null : sanitizeUrl(u.origin).replace(/\/+$/, ''),
      protocol: u.protocol ? u.protocol.toLowerCase() : null,
      hostname: hostDynamic ? '${}' : u.hostname.toLowerCase(),
      port: Number.isInteger(port) ? port : null,
      pathname: u.pathname.replaceAll('weavex_param', '${}') || '/',
      hostDynamic,
    };
  } catch {
    return null;
  }
}

function joinBaseAndUrl(base, url) {
  if (!base) return url;
  if (!url) return base;
  if (/^https?:\/\//i.test(url) || url.startsWith(SAME_ORIGIN_TOKEN) || url.startsWith('//')) {
    return url;
  }
  const qMatch = url.match(/^([^?#]*)([\s\S]*)$/);
  const urlPath = qMatch ? qMatch[1] : url;
  const urlSuffix = qMatch ? qMatch[2] : '';

  if (base.startsWith(SAME_ORIGIN_TOKEN)) {
    const baseRest = base.slice(SAME_ORIGIN_TOKEN.length);
    const joined = joinBaseAndUrl(baseRest, url);
    return `${SAME_ORIGIN_TOKEN}${joined.startsWith('/') ? joined : '/' + joined}`;
  }

  if (/^https?:\/\//i.test(base)) {
    const bMatch = base.match(/^([^?#]*)/);
    const baseClean = (bMatch ? bMatch[1] : base).replace(/\/+$/, '');
    const pathClean = urlPath.replace(/^\/+/, '');
    return pathClean ? `${baseClean}/${pathClean}${urlSuffix}` : `${baseClean}${urlSuffix}`;
  }

  const baseTrimmed = base.replace(/\/+$/, '');
  const pathTrimmed = urlPath.replace(/^\/+/, '');
  if (!baseTrimmed && !pathTrimmed) return `/${urlSuffix}`;
  if (!pathTrimmed) return `${baseTrimmed || '/'}${urlSuffix}`;
  if (!baseTrimmed) return `/${pathTrimmed}${urlSuffix}`;
  return `${baseTrimmed}/${pathTrimmed}${urlSuffix}`;
}

function concatTemplateParts(left, right) {
  if (!left) return right;
  if (!right) return left;
  return `${left}${right}`;
}

// FW-10: brace-balanced extraction so object-form dev-server proxies with nested
// objects (headers, configure callbacks, rewrite arrows) are not truncated at the
// first inner `}` the way a lazy `[^}]*` regex would.
function balancedBraceBlock(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}

function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

// Parse a Vite proxy `rewrite: (path) => path.replace(<pattern>, <replacement>)`.
// The pattern may be a regex literal whose body contains escaped slashes (a path
// prefix MUST be written /^\/api/) or a plain string prefix. A lazy `[^/]+` regex
// cannot capture escaped slashes, so scan the literal explicitly instead.
function parseRewriteReplace(text) {
  const rw = text.match(/\brewrite\s*:/);
  if (!rw) return null;
  const s = text.slice(rw.index + rw[0].length);
  const rep = s.match(/\.replace\s*\(/);
  if (!rep) return null;
  let i = rep.index + rep[0].length;
  const skipWs = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  skipWs();
  let from = null;
  if (s[i] === '/') {
    // Regex literal: honor escape sequences and character classes so an escaped
    // slash (\/) or a [/] class does not terminate the body early.
    let j = i + 1;
    let inClass = false;
    let body = '';
    while (j < s.length) {
      const ch = s[j];
      if (ch === '\\') { body += ch + (s[j + 1] ?? ''); j += 2; continue; }
      if (ch === '/' && !inClass) break;
      if (ch === '\n') return null;
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      body += ch; j++;
    }
    if (j >= s.length || s[j] !== '/') return null;
    j++;
    while (j < s.length && /[gimsuy]/.test(s[j])) j++;
    from = body;
    i = j;
  } else if (s[i] === '"' || s[i] === "'" || s[i] === '`') {
    // String-form prefix: escape it so it can be used as a RegExp source.
    const quote = s[i];
    let j = i + 1;
    let str = '';
    while (j < s.length) {
      const ch = s[j];
      if (ch === '\\') { str += s[j + 1] ?? ''; j += 2; continue; }
      if (ch === quote) break;
      str += ch; j++;
    }
    if (j >= s.length) return null;
    from = str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i = j + 1;
  } else {
    return null;
  }
  skipWs();
  if (s[i] !== ',') return null;
  i++;
  skipWs();
  const quote = s[i];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let j = i + 1;
  let to = '';
  while (j < s.length) {
    const ch = s[j];
    if (ch === '\\') { to += s[j + 1] ?? ''; j += 2; continue; }
    if (ch === quote) break;
    to += ch; j++;
  }
  if (j >= s.length) return null;
  return { from, to };
}

function parseViteProxyEntries(content) {
  const marker = content.match(/\bproxy\s*:\s*\{/);
  if (!marker) return [];
  const block = balancedBraceBlock(content, content.indexOf('{', marker.index));
  if (!block) return [];
  const out = [];
  for (const part of splitTopLevelCommas(block.slice(1, -1))) {
    const key = part.match(/^(['"`])([^'"`]+)\1\s*:\s*([\s\S]*)$/);
    if (!key) continue;
    const value = key[3].trim();
    let target = null;
    let rewrite = null;
    if (value.startsWith('{')) {
      const obj = balancedBraceBlock(value, 0);
      if (!obj) continue;
      const tm = obj.match(/\btarget\s*:\s*(['"`])([^'"`]+)\1/);
      if (tm) target = tm[2];
      rewrite = parseRewriteReplace(obj);
    } else {
      const sm = value.match(/^(['"`])([^'"`]+)\1/);
      if (sm) target = sm[2];
    }
    if (target) out.push({ prefix: key[2], target, rewrite });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Path matching (Express optional `:id?`, Next.js `[...slug]` & `[[...slug]]`,
// dynamic `:id` / `[id]` / `{id}` / `<type:id>`, wildcards `*` / `:path*`)
// ---------------------------------------------------------------------------

function normalizeServerPattern(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  let p = raw.trim();
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

function recoverRoutePattern(node, p) {
  const normP = normalizeServerPattern(p);
  if (typeof node.name === 'string') {
    const spaceIdx = node.name.indexOf(' ');
    if (spaceIdx > 0) {
      const namePath = normalizeServerPattern(node.name.slice(spaceIdx + 1));
      if (namePath.startsWith(`${normP}?`)) return namePath;
    }
  }
  if (typeof node.id === 'string' && node.id.startsWith('route:')) {
    const lastColon = node.id.lastIndexOf(':');
    if (lastColon > 0) {
      try {
        const idPath = normalizeServerPattern(decodeURIComponent(node.id.slice(lastColon + 1)));
        if (idPath.startsWith(`${normP}?`)) return idPath;
      } catch { /* ignore */ }
    }
  }
  return normP;
}

function pathSegments(p) {
  return normalizeServerPattern(p).split('/').filter(Boolean);
}

function classifyServerSegment(seg) {
  if (/^\[\[\.\.\.([^\]]+)\]\]$/.test(seg)) {
    return { kind: 'opt_catch_all', name: seg.slice(5, -2) };
  }
  if (/^\[\.\.\.([^\]]+)\]$/.test(seg)) {
    return { kind: 'req_catch_all', name: seg.slice(4, -1) };
  }
  if (/^:([A-Za-z_][\w]*)\*$/.test(seg)) {
    return { kind: 'opt_catch_all', name: seg.slice(1, -1) };
  }
  if (/^:([A-Za-z_][\w]*)\+$/.test(seg)) {
    return { kind: 'req_catch_all', name: seg.slice(1, -1) };
  }
  if (seg === '*') {
    return { kind: 'opt_catch_all', name: '*' };
  }
  if (/^:([A-Za-z_][\w]*)\?$/.test(seg)) {
    return { kind: 'opt_param', name: seg.slice(1, -1) };
  }
  if (/^\{([A-Za-z_][\w]*):path\}$/.test(seg)) {
    return { kind: 'req_catch_all', name: seg.slice(1, -6) };
  }
  if (/^<path:([A-Za-z_][\w]*)>$/.test(seg)) {
    return { kind: 'req_catch_all', name: seg.slice(6, -1) };
  }
  if (
    seg.startsWith(':') ||
    seg === '${}' ||
    /^\[.*\]$/.test(seg) ||
    /^\{.*\}$/.test(seg) ||
    /^<.*>$/.test(seg)
  ) {
    const nameMatch = seg.match(/^[:[{<]?(?:[a-z]+:)?([A-Za-z_][\w]*)/);
    return { kind: 'param', name: nameMatch ? nameMatch[1] : null };
  }
  return { kind: 'literal', name: null };
}

function isClientDynamicSegment(seg) {
  return seg === '${}' || seg.includes('${');
}

function matchLiteralWithDynamicClient(clientSeg, serverSeg) {
  if (clientSeg === '${}') return true;
  if (!clientSeg.includes('${}')) return false;
  const escaped = clientSeg
    .split('${}')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(serverSeg);
}

function betterMatch(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.exact !== b.exact) return a.exact ? a : b;
  if (a.isCatchAll !== b.isCatchAll) return !a.isCatchAll ? a : b;
  if (a.score !== b.score) return a.score > b.score ? a : b;
  return a.fixedLiterals >= b.fixedLiterals ? a : b;
}

/**
 * Match a normalized client path against a normalized server route pattern.
 * Returns `{ score, exact, isCatchAll, fixedLiterals, captures }` or `null`.
 */
function matchRoutePath(clientPath, serverPath) {
  const cSegs = pathSegments(clientPath);
  const sSegs = pathSegments(serverPath);
  const sMeta = sSegs.map(classifyServerSegment);
  const m = cSegs.length;
  const n = sSegs.length;
  const memo = new Map();

  function solve(ci, si) {
    const key = `${ci}\0${si}`;
    if (memo.has(key)) return memo.get(key);

    let res = null;
    if (ci === m && si === n) {
      res = { score: 0, exact: true, isCatchAll: false, fixedLiterals: 0, captures: {} };
    } else if (si < n) {
      const meta = sMeta[si];
      const s = sSegs[si];

      if (ci === m) {
        if (meta.kind === 'opt_param' || meta.kind === 'opt_catch_all') {
          const next = solve(ci, si + 1);
          if (next) {
            res = {
              score: next.score,
              exact: false,
              isCatchAll: next.isCatchAll || meta.kind === 'opt_catch_all',
              fixedLiterals: next.fixedLiterals,
              captures: meta.name ? { ...next.captures, [meta.name]: '' } : next.captures,
            };
          }
        }
      } else {
        const c = cSegs[ci];
        if (meta.kind === 'literal') {
          if (c === s) {
            const next = solve(ci + 1, si + 1);
            if (next) {
              res = {
                score: next.score + 2,
                exact: next.exact,
                isCatchAll: next.isCatchAll,
                fixedLiterals: next.fixedLiterals + 1,
                captures: next.captures,
              };
            }
          } else if (isClientDynamicSegment(c) && matchLiteralWithDynamicClient(c, s)) {
            const next = solve(ci + 1, si + 1);
            if (next) {
              res = {
                score: next.score + 1,
                exact: false,
                isCatchAll: next.isCatchAll,
                fixedLiterals: next.fixedLiterals,
                captures: next.captures,
              };
            }
          }
        } else if (meta.kind === 'param') {
          const next = solve(ci + 1, si + 1);
          if (next) {
            res = {
              score: next.score + 1,
              exact: false,
              isCatchAll: next.isCatchAll,
              fixedLiterals: next.fixedLiterals,
              captures: meta.name ? { ...next.captures, [meta.name]: c } : next.captures,
            };
          }
        } else if (meta.kind === 'opt_param') {
          const take = solve(ci + 1, si + 1);
          const skip = solve(ci, si + 1);
          const takeCand = take ? {
            score: take.score + 1,
            exact: false,
            isCatchAll: take.isCatchAll,
            fixedLiterals: take.fixedLiterals,
            captures: meta.name ? { ...take.captures, [meta.name]: c } : take.captures,
          } : null;
          const skipCand = skip ? {
            score: skip.score,
            exact: false,
            isCatchAll: skip.isCatchAll,
            fixedLiterals: skip.fixedLiterals,
            captures: meta.name ? { ...skip.captures, [meta.name]: '' } : skip.captures,
          } : null;
          res = betterMatch(takeCand, skipCand);
        } else if (meta.kind === 'req_catch_all' || meta.kind === 'opt_catch_all') {
          const minK = meta.kind === 'req_catch_all' ? 1 : 0;
          for (let k = minK; k <= m - ci; k++) {
            const next = solve(ci + k, si + 1);
            if (!next) continue;
            const captured = cSegs.slice(ci, ci + k).join('/');
            const cand = {
              score: next.score + (k > 0 ? 1 : 0),
              exact: false,
              isCatchAll: true,
              fixedLiterals: next.fixedLiterals,
              captures: meta.name ? { ...next.captures, [meta.name]: captured } : next.captures,
            };
            res = betterMatch(res, cand);
          }
        }
      }
    }

    memo.set(key, res);
    return res;
  }

  return solve(0, 0);
}

function applyRewriteCaptures(destination, captures) {
  if (!destination || !captures) return destination;
  let out = destination;
  for (const [key, val] of Object.entries(captures)) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`:${escaped}[*+]?`, 'g'), val);
  }
  return out.replace(/\/{2,}/g, '/').replace(/^(https?:)\/+/, '$1//');
}

// ---------------------------------------------------------------------------
// TypeScript AST & TypeChecker Bounded Static Value Propagation
// ---------------------------------------------------------------------------

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (ts.isParenthesizedExpression(cur) ||
        ts.isAsExpression(cur) ||
        ts.isTypeAssertionExpression(cur) ||
        ts.isNonNullExpression(cur) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur))) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

function propKeyName(propNameNode, sf) {
  if (!propNameNode) return null;
  if (ts.isIdentifier(propNameNode) || ts.isStringLiteral(propNameNode) || ts.isNumericLiteral(propNameNode)) {
    return propNameNode.text;
  }
  return propNameNode.getText(sf).replace(/^['"]|['"]$/g, '');
}

function isSameOriginExpr(node) {
  const cur = unwrapExpr(node);
  if (!cur || !ts.isPropertyAccessExpression(cur) || cur.name.text !== 'origin') return false;
  const recv = unwrapExpr(cur.expression);
  if (ts.isIdentifier(recv) && recv.text === 'location') return true;
  if (ts.isPropertyAccessExpression(recv) && recv.name.text === 'location') {
    const root = unwrapExpr(recv.expression);
    return ts.isIdentifier(root) && (root.text === 'window' || root.text === 'self' || root.text === 'globalThis');
  }
  return false;
}

function isDynamicEnvExpr(node) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    const obj = unwrapExpr(cur.expression);
    if (ts.isPropertyAccessExpression(obj) && obj.name.text === 'env') {
      const root = unwrapExpr(obj.expression);
      if (ts.isIdentifier(root) && root.text === 'process') return true;
      if (ts.isMetaProperty(root)) return true; // import.meta.env
    }
  }
  if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const text = cur.expression.getText();
    if (text === 'Deno.env.get') return true;
  }
  return false;
}

function isInsideConditionalBranch(node, stopAt) {
  let cur = node.parent;
  while (cur && cur !== stopAt) {
    if (ts.isIfStatement(cur) || ts.isConditionalExpression(cur) || ts.isSwitchStatement(cur)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function enclosingScopeFor(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) return cur;
    cur = cur.parent;
  }
  return node.getSourceFile();
}

function parseComposeServiceNames(files) {
  const names = new Set();
  for (const [file, content] of Object.entries(files)) {
    const base = path.posix.basename(file).toLowerCase();
    if (!/^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/.test(base)) continue;
    let inServices = false;
    let servicesIndent = -1;
    let itemIndent = -1;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '');
      if (!line.trim()) continue;
      const indent = line.search(/\S/);
      const trimmed = line.trim();
      if (!inServices) {
        if (/^services:\s*$/.test(trimmed)) {
          inServices = true;
          servicesIndent = indent;
        }
        continue;
      }
      if (indent <= servicesIndent) {
        inServices = false;
        continue;
      }
      if (itemIndent === -1) itemIndent = indent;
      if (indent === itemIndent) {
        const m = trimmed.match(/^([A-Za-z0-9_.-]+):\s*$/);
        if (m) names.add(m[1].toLowerCase());
      }
    }
  }
  return names;
}

function isUrlPathParamName(name) {
  return /^(?:url|path|uri|endpoint|route|href|target|pathname)$/i.test(String(name ?? ''));
}

function createTsEvaluator(program, checker, cwd, inputFiles) {
  const resolveAlias = (sym) => {
    if (!sym || !checker) return null;
    if (sym.flags & ts.SymbolFlags.Alias) {
      try {
        return checker.getAliasedSymbol(sym);
      } catch {
        return sym;
      }
    }
    return sym;
  };

  const getProjectDecl = (sym) => {
    if (!sym) return null;
    const decls = [];
    if (sym.valueDeclaration) decls.push(sym.valueDeclaration);
    if (Array.isArray(sym.declarations)) {
      for (const d of sym.declarations) {
        if (!decls.includes(d)) decls.push(d);
      }
    }
    for (const d of decls) {
      const sf = d.getSourceFile?.();
      if (!sf) continue;
      const rel = clean(path.relative(cwd, sf.fileName));
      if (Object.hasOwn(inputFiles, rel)) return d;
    }
    return null;
  };

  const getImplementationFn = (decl) => {
    if (!decl) return null;
    if (ts.isFunctionLike(decl) && decl.body) return decl;
    if (ts.isVariableDeclaration(decl) && decl.initializer) {
      const init = unwrapExpr(decl.initializer);
      if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) return init;
    }
    if (ts.isPropertyAssignment(decl) && decl.initializer) {
      const init = unwrapExpr(decl.initializer);
      if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) return init;
    }
    if (ts.isShorthandPropertyAssignment(decl)) {
      const valSym = resolveAlias(checker.getShorthandAssignmentValueSymbol(decl));
      const valDecl = getProjectDecl(valSym);
      if (valDecl && valDecl !== decl) return getImplementationFn(valDecl);
    }
    return null;
  };

  const resolveCalleeFn = (callExpr) => {
    const sigDecl = checker?.getResolvedSignature?.(callExpr)?.declaration;
    const fromSig = getImplementationFn(sigDecl);
    if (fromSig) return fromSig;

    const sym = checker ? resolveAlias(checker.getSymbolAtLocation(callExpr.expression)) : null;
    if (!sym) return null;
    for (const d of [sym.valueDeclaration, ...(sym.declarations ?? [])]) {
      const fn = getImplementationFn(d);
      if (fn) return fn;
    }
    return null;
  };

  const collectAssignmentsBefore = (sym, scopeNode, limitPos) => {
    const assigns = [];
    const visit = (node) => {
      if (node.getStart() >= limitPos) return;
      if (node !== scopeNode && ts.isFunctionLike(node)) return;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrapExpr(node.left);
        if (ts.isIdentifier(left)) {
          const lSym = checker ? resolveAlias(checker.getSymbolAtLocation(left)) : null;
          if (lSym && lSym === sym) {
            assigns.push({
              kind: 'assign',
              expr: node.right,
              inBranch: isInsideConditionalBranch(node, scopeNode),
              sf: node.getSourceFile(),
              pos: node.getStart(),
            });
          }
        } else if (ts.isPropertyAccessExpression(left)) {
          const recv = unwrapExpr(left.expression);
          if (ts.isIdentifier(recv)) {
            const rSym = checker ? resolveAlias(checker.getSymbolAtLocation(recv)) : null;
            if (rSym && rSym === sym) {
              assigns.push({
                kind: 'prop',
                prop: left.name.text,
                expr: node.right,
                inBranch: isInsideConditionalBranch(node, scopeNode),
                sf: node.getSourceFile(),
                pos: node.getStart(),
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(scopeNode);
    return assigns;
  };

  /**
   * Evaluate an AST expression to:
   *  - `{ kind: 'string', value: string }`
   *  - `{ kind: 'param', paramIndex: number, paramName: string, prefix: string, suffix: string }`
   *  - `null` (dynamic/unresolvable)
   */
  const evalExpr = (rawNode, pos, depth = 0, visited = new Set(), paramMap = null) => {
    if (!rawNode || depth > MAX_PROP_DEPTH) return null;
    const node = unwrapExpr(rawNode);
    if (!node) return null;

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return { kind: 'string', value: node.text };
    }
    if (isSameOriginExpr(node)) {
      return { kind: 'string', value: SAME_ORIGIN_TOKEN };
    }
    if (isDynamicEnvExpr(node)) {
      return null;
    }

    if (ts.isTemplateExpression(node)) {
      let prefix = node.head.text;
      let suffix = '';
      let paramMatch = null;
      let hasUnknown = false;

      for (const span of node.templateSpans) {
        const val = evalExpr(span.expression, pos, depth + 1, visited, paramMap);
        if (val?.kind === 'string') {
          if (paramMatch) suffix += val.value;
          else prefix += val.value;
        } else if (val?.kind === 'param' && !paramMatch && !hasUnknown) {
          paramMatch = val;
        } else {
          hasUnknown = true;
          if (paramMatch) suffix += '${}';
          else prefix += '${}';
        }
        const lit = span.literal.text;
        if (paramMatch) suffix += lit;
        else prefix += lit;
      }

      if (paramMatch && !hasUnknown) {
        return {
          kind: 'param',
          paramIndex: paramMatch.paramIndex,
          paramName: paramMatch.paramName,
          prefix: `${paramMatch.prefix ?? ''}${prefix}`,
          suffix: `${suffix}${paramMatch.suffix ?? ''}`,
        };
      }
      if (paramMatch && hasUnknown) {
        return { kind: 'string', value: `${prefix}${'${}'}${suffix}` };
      }
      return { kind: 'string', value: prefix };
    }

    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) {
        const left = evalExpr(node.left, pos, depth + 1, visited, paramMap);
        const right = evalExpr(node.right, pos, depth + 1, visited, paramMap);
        if (!left && !right) return null;
        if (left?.kind === 'param' && right?.kind === 'string') {
          return { ...left, suffix: concatTemplateParts(left.suffix, right.value) };
        }
        if (left?.kind === 'string' && right?.kind === 'param') {
          return { ...right, prefix: concatTemplateParts(left.value, right.prefix) };
        }
        if (left?.kind === 'string' && right?.kind === 'string') {
          return { kind: 'string', value: left.value + right.value };
        }
        if (left?.kind === 'string' && !right) {
          return { kind: 'string', value: left.value + '${}' };
        }
        if (!left && right?.kind === 'string') {
          return { kind: 'string', value: '${}' + right.value };
        }
        return null;
      }

      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        const left = evalExpr(node.left, pos, depth + 1, visited, paramMap);
        if (left?.kind === 'string') {
          if (op === ts.SyntaxKind.QuestionQuestionToken || left.value.length > 0) return left;
        }
        if (left?.kind === 'param') return left;
        return evalExpr(node.right, pos, depth + 1, visited, paramMap);
      }
      return null;
    }

    if (ts.isConditionalExpression(node)) {
      const tVal = evalExpr(node.whenTrue, pos, depth + 1, visited, paramMap);
      const fVal = evalExpr(node.whenFalse, pos, depth + 1, visited, paramMap);
      if (tVal?.kind === 'string' && fVal?.kind === 'string') {
        if (tVal.value === fVal.value) return tVal;
        if ((tVal.value === SAME_ORIGIN_TOKEN && fVal.value === '') ||
            (fVal.value === SAME_ORIGIN_TOKEN && tVal.value === '')) {
          return { kind: 'string', value: SAME_ORIGIN_TOKEN };
        }
        return null;
      }
      const isIgnorable = (n) => {
        const u = unwrapExpr(n);
        return isDynamicEnvExpr(u) ||
          u.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(u) && u.text === 'undefined');
      };
      if (tVal && !fVal && isIgnorable(node.whenFalse)) return tVal;
      if (fVal && !tVal && isIgnorable(node.whenTrue)) return fVal;
      return null;
    }

    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.length) {
      const arg0 = evalExpr(node.arguments[0], pos, depth + 1, visited, paramMap);
      if (!arg0 || arg0.kind !== 'string') return null;
      if (node.arguments.length === 1) return arg0;
      const arg1 = evalExpr(node.arguments[1], pos, depth + 1, visited, paramMap);
      if (!arg1 || arg1.kind !== 'string') return null;
      if (arg1.value === SAME_ORIGIN_TOKEN) {
        return { kind: 'string', value: `${SAME_ORIGIN_TOKEN}${normalizeRoutePath(arg0.value)}` };
      }
      if (/^https?:\/\//i.test(arg1.value)) {
        try {
          const u = new URL(arg0.value.replace(/\$\{\}/g, 'weavex_param'), arg1.value.replace(/\$\{\}/g, 'weavex_param'));
          return { kind: 'string', value: u.href.replaceAll('weavex_param', '${}') };
        } catch {
          return null;
        }
      }
      return null;
    }

    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'String' && node.arguments.length >= 1) {
        return evalExpr(node.arguments[0], pos, depth + 1, visited, paramMap);
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === 'encodeURIComponent') {
        return null;
      }
      if (ts.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text;
        if (methodName === 'toString' || methodName === 'trim') {
          return evalExpr(node.expression.expression, pos, depth + 1, visited, paramMap);
        }
      }
      return null;
    }

    if (ts.isPropertyAccessExpression(node)) {
      const sym = checker ? resolveAlias(checker.getSymbolAtLocation(node)) : null;
      if (sym && !visited.has(sym)) {
        const decl = getProjectDecl(sym);
        if (decl) {
          visited.add(sym);
          try {
            if ((ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl) || ts.isEnumMember(decl)) && decl.initializer) {
              return evalExpr(decl.initializer, decl.getEnd(), depth + 1, visited, paramMap);
            }
            if (ts.isParameter(decl) && decl.initializer) {
              return evalExpr(decl.initializer, decl.getEnd(), depth + 1, visited, paramMap);
            }
          } finally {
            visited.delete(sym);
          }
        }
      }
      return null;
    }

    if (ts.isIdentifier(node)) {
      if (node.text === 'undefined' || !checker) return null;
      const sym = resolveAlias(checker.getSymbolAtLocation(node));
      if (!sym) return null;
      if (paramMap && paramMap.has(sym)) {
        const p = paramMap.get(sym);
        return { kind: 'param', paramIndex: p.index, paramName: p.name, prefix: '', suffix: '' };
      }
      if (visited.has(sym)) return null;
      const decl = getProjectDecl(sym);
      if (!decl) return null;

      visited.add(sym);
      try {
        if (ts.isVariableDeclaration(decl)) {
          const declSf = decl.getSourceFile();
          const curSf = node.getSourceFile();
          const scope = enclosingScopeFor(decl);
          let resolved = decl.initializer
            ? evalExpr(decl.initializer, decl.getEnd(), depth + 1, visited, paramMap)
            : null;
          if (declSf === curSf) {
            const assigns = collectAssignmentsBefore(sym, scope, pos);
            let branchRes = null;
            let branchUniform = true;
            for (const a of assigns) {
              if (a.kind !== 'assign') continue;
              const v = evalExpr(a.expr, a.pos, depth + 1, visited, paramMap);
              if (!a.inBranch) {
                resolved = v;
                branchRes = null;
                branchUniform = true;
              } else if (v?.kind === 'string') {
                if (branchRes === null) branchRes = v;
                else if (branchRes.kind !== 'string' || branchRes.value !== v.value) branchUniform = false;
              }
            }
            if (!resolved && branchRes && branchUniform) resolved = branchRes;
          }
          return resolved;
        }
        if ((ts.isPropertyAssignment(decl) || ts.isEnumMember(decl)) && decl.initializer) {
          return evalExpr(decl.initializer, decl.getEnd(), depth + 1, visited, paramMap);
        }
      } finally {
        visited.delete(sym);
      }
    }

    return null;
  };

  /**
   * Evaluate an options/init/config object expression into:
   *  `{ method?: string, methodSource?: 'literal' | 'param', methodParamIndex?: number, url?: EvalResult, baseURL?: string, spreadParamIndex?: number }`
   */
  const evalInitObject = (rawNode, pos, depth = 0, visited = new Set(), paramMap = null) => {
    if (!rawNode || depth > MAX_PROP_DEPTH) return {};
    const node = unwrapExpr(rawNode);
    if (!node) return {};

    if (ts.isObjectLiteralExpression(node)) {
      const sf = node.getSourceFile();
      const result = {};
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key = propKeyName(prop.name, sf);
          if (key === 'method') {
            const v = evalExpr(prop.initializer, pos, depth + 1, visited, paramMap);
            if (v?.kind === 'string' && v.value) {
              result.method = v.value.toUpperCase();
              result.methodOverride = true;
              delete result.methodParamIndex;
            } else if (v?.kind === 'param') {
              result.methodParamIndex = v.paramIndex;
              delete result.method;
              delete result.methodOverride;
            }
          } else if (key === 'url') {
            const v = evalExpr(prop.initializer, pos, depth + 1, visited, paramMap);
            if (v) result.url = v;
          } else if (key === 'baseURL') {
            const v = evalExpr(prop.initializer, pos, depth + 1, visited, paramMap);
            if (v?.kind === 'string') result.baseURL = v.value;
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text === 'method') {
            const valSym = checker ? resolveAlias(checker.getShorthandAssignmentValueSymbol(prop)) : null;
            if (valSym && paramMap?.has(valSym)) {
              result.methodParamIndex = paramMap.get(valSym).index;
              delete result.method;
              delete result.methodOverride;
            } else {
              const v = evalExpr(prop.name, pos, depth + 1, visited, paramMap);
              if (v?.kind === 'string' && v.value) {
                result.method = v.value.toUpperCase();
                result.methodOverride = true;
              }
            }
          } else if (prop.name.text === 'url') {
            const v = evalExpr(prop.name, pos, depth + 1, visited, paramMap);
            if (v) result.url = v;
          }
        } else if (ts.isSpreadAssignment(prop)) {
          const spreadExpr = unwrapExpr(prop.expression);
          if (ts.isIdentifier(spreadExpr) && paramMap && checker) {
            const sSym = resolveAlias(checker.getSymbolAtLocation(spreadExpr));
            if (sSym && paramMap.has(sSym)) {
              result.spreadParamIndex = paramMap.get(sSym).index;
              // Later properties override spread; spread overrides earlier default method
              if (result.method) result.methodOverride = false;
              continue;
            }
          }
          const sub = evalInitObject(spreadExpr, pos, depth + 1, visited, paramMap);
          if (sub.method) {
            result.method = sub.method;
            result.methodOverride = false;
          }
          if (sub.url) result.url = sub.url;
          if (sub.baseURL) result.baseURL = sub.baseURL;
          if (sub.spreadParamIndex !== undefined) result.spreadParamIndex = sub.spreadParamIndex;
        }
      }
      return result;
    }

    if (ts.isIdentifier(node)) {
      if (!checker) return {};
      const sym = resolveAlias(checker.getSymbolAtLocation(node));
      if (!sym) return {};
      if (paramMap && paramMap.has(sym)) {
        return { spreadParamIndex: paramMap.get(sym).index };
      }
      if (visited.has(sym)) return {};
      const decl = getProjectDecl(sym);
      if (!decl || !ts.isVariableDeclaration(decl)) return {};

      visited.add(sym);
      try {
        let state = decl.initializer
          ? evalInitObject(decl.initializer, decl.getEnd(), depth + 1, visited, paramMap)
          : {};
        if (decl.getSourceFile() === node.getSourceFile()) {
          const scope = enclosingScopeFor(decl);
          const assigns = collectAssignmentsBefore(sym, scope, pos);
          const branchMethods = new Set();
          let sawBranchAssign = false;
          for (const a of assigns) {
            if (a.kind === 'assign') {
              const obj = evalInitObject(a.expr, a.pos, depth + 1, visited, paramMap);
              if (!a.inBranch) {
                state = obj;
                branchMethods.clear();
                sawBranchAssign = false;
              } else {
                sawBranchAssign = true;
                if (obj.method) branchMethods.add(obj.method);
                if (!state.url && obj.url) state.url = obj.url;
                if (!state.baseURL && obj.baseURL) state.baseURL = obj.baseURL;
              }
            } else if (a.kind === 'prop') {
              if (a.prop === 'method') {
                const v = evalExpr(a.expr, a.pos, depth + 1, visited, paramMap);
                if (v?.kind === 'string' && v.value) {
                  if (!a.inBranch) state.method = v.value.toUpperCase();
                  else {
                    sawBranchAssign = true;
                    branchMethods.add(v.value.toUpperCase());
                  }
                }
              } else if (a.prop === 'url' && !a.inBranch) {
                const v = evalExpr(a.expr, a.pos, depth + 1, visited, paramMap);
                if (v) state.url = v;
              }
            }
          }
          if (sawBranchAssign && !state.method && branchMethods.size === 1) {
            state.method = [...branchMethods][0];
          }
        }
        return state;
      } finally {
        visited.delete(sym);
      }
    }

    return {};
  };

  return {
    resolveAlias,
    getProjectDecl,
    getImplementationFn,
    resolveCalleeFn,
    evalExpr,
    evalInitObject,
  };
}

// ---------------------------------------------------------------------------
// Main Detector
// ---------------------------------------------------------------------------

/**
 * Cross-file frontend-to-backend request tracing.
 * Detects `fetch()`, `axios.*()`, configured axios instances across files,
 * multi-hop HTTP wrapper functions, bounded TS AST/checker constant & object
 * propagation, Next.js rewrite rules, monorepo service scoping, and Python
 * `requests.*` / `httpx.*` calls.
 */
export function detectHttpTraces(files, graph, builder) {
  const counts = { matched: 0, external: 0, ambiguous: 0, unmatched: 0 };
  const input = Object.create(null);
  for (const [f, src] of Object.entries(files ?? {})) input[clean(f)] = String(src);

  // 1. Collect backend route nodes (including Express mounted fullPaths)
  const routeEntries = [];
  for (const node of builder.nodes.values()) {
    if (node.type !== 'route' || !node.path) continue;
    const method = (node.method ?? 'ALL').toUpperCase();
    const paths = [recoverRoutePattern(node, node.path), ...(node.metadata?.fullPaths ?? []).map(fp => normalizeServerPattern(fp))];
    for (const p of paths) {
      routeEntries.push({ node, method, path: p });
    }
  }

  // 2. Collect Next.js rewrite rules and Express proxy rules
  const rewrites = [];
  for (const node of builder.nodes.values()) {
    if (node.type === 'rewrite_rule' &&
        node.metadata?.kind !== 'redirects' &&
        node.metadata?.source &&
        node.metadata?.destination) {
      rewrites.push({
        source: normalizeServerPattern(node.metadata.source),
        destination: node.metadata.destination,
        node,
      });
    }
  }

  const proxies = [];
  for (const node of builder.nodes.values()) {
    if (node.type === 'proxy' && node.metadata?.prefix && node.metadata?.target) {
      proxies.push({
        prefix: normalizeServerPattern(node.metadata.prefix),
        target: node.metadata.target,
        pathRewrite: node.metadata.pathRewrite ?? null,
        node,
      });
    }
  }

  // 3. Monorepo application & workspace scoping maps
  const appModel = applicationModel(input, graph);
  const portsByAppId = new Map(); // appId -> Set<port> (host-visible or container ports)
  const publishedPortsByAppId = new Map(); // appId -> Set<port>
  const internalPortsByAppId = new Map(); // appId -> Set<port>
  const protocolsByAppId = new Map(); // appId -> Set<protocol>
  const appsByHostSlug = new Map(); // normalized host/service name -> Set<appId>

  const addToMapSet = (map, key, value) => {
    if (!key || !value) return;
    let set = map.get(key);
    if (!set) map.set(key, set = new Set());
    set.add(value);
  };

  for (const app of appModel?.applications ?? []) {
    if (Array.isArray(app.metadata?.ports) && app.metadata.ports.length) {
      for (const p of app.metadata.ports) {
        addToMapSet(portsByAppId, app.id, p);
        addToMapSet(internalPortsByAppId, app.id, p);
      }
    }
    // FW-03: container-only ports are internal; they must never become host-visible
    // (portsByAppId) or they collide with another service's published/listen port.
    if (Array.isArray(app.metadata?.internalPorts)) {
      for (const p of app.metadata.internalPorts) addToMapSet(internalPortsByAppId, app.id, p);
    }
    if (app.name && /^[a-z0-9][a-z0-9._-]*$/i.test(app.name)) {
      addToMapSet(appsByHostSlug, app.name.toLowerCase(), app.id);
    }
    if (app.metadata?.root && app.metadata.root !== '.') {
      const baseSlug = path.posix.basename(app.metadata.root).toLowerCase();
      if (/^[a-z0-9][a-z0-9._-]*$/i.test(baseSlug)) {
        addToMapSet(appsByHostSlug, baseSlug, app.id);
      }
    }
    for (const dep of app.metadata?.deployments ?? []) {
      if (dep.kind === 'compose' && dep.name) {
        addToMapSet(appsByHostSlug, dep.name.toLowerCase(), app.id);
      }
    }
    for (const rawOrigin of [app.metadata?.origin, app.metadata?.url]) {
      const parts = typeof rawOrigin === 'string' ? parseSafeUrlParts(rawOrigin) : null;
      if (parts?.protocol) addToMapSet(protocolsByAppId, app.id, parts.protocol);
      if (parts?.hostname && !isLoopbackHost(parts.hostname)) addToMapSet(appsByHostSlug, parts.hostname, app.id);
      if (parts?.port) addToMapSet(portsByAppId, app.id, parts.port);
    }
  }

  // Augment Compose service hostnames, published host ports, and container internal ports
  for (const [file, content] of Object.entries(input)) {
    const base = path.posix.basename(file).toLowerCase();
    if (!/^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/.test(base)) continue;
    for (const svc of parseComposeLaunch(content)) {
      const svcName = String(svc.name ?? '').toLowerCase();
      if (!svcName) continue;
      for (const app of appModel?.applications ?? []) {
        const matched = (app.metadata?.deployments ?? []).some(
          (d) => d.kind === 'compose' && d.file === file && String(d.name ?? '').toLowerCase() === svcName
        );
        if (!matched) continue;
        addToMapSet(appsByHostSlug, svcName, app.id);
        for (const binding of svc.portBindings ?? []) {
          if (binding.published != null) {
            addToMapSet(portsByAppId, app.id, binding.published);
            addToMapSet(publishedPortsByAppId, app.id, binding.published);
          }
          if (binding.container != null) {
            addToMapSet(internalPortsByAppId, app.id, binding.container);
          }
        }
      }
    }
  }

  // Extract dev-server / package.json proxies (Vite server.proxy & CRA "proxy") as rewrites
  for (const [file, content] of Object.entries(input)) {
    const base = path.posix.basename(file).toLowerCase();
    if (base === 'package.json') {
      const pkg = parseJsonLenient(content);
      if (typeof pkg?.proxy === 'string' && /^https?:\/\//i.test(pkg.proxy)) {
        const id = `proxy:${file}:*`;
        builder.addNode({ id, name: `* -> ${sanitizeUrl(pkg.proxy)}`, type: 'proxy', file, metadata: { prefix: '/api', target: sanitizeUrl(pkg.proxy) } });
        rewrites.push({ source: normalizeServerPattern('/api/:path*'), destination: `${pkg.proxy.replace(/\/+$/, '')}/api/:path*`, node: builder.getNode(id), baseFile: file });
      }
    } else if (/^vite\.config\.[cm]?[jt]s$/i.test(base)) {
      for (const entry of parseViteProxyEntries(content)) {
        const prefix = normalizeServerPattern(entry.prefix);
        const target = entry.target;
        const id = `proxy:${file}:${prefix}`;
        const destBase = target.replace(/\/+$/, '');
        builder.addNode({ id, name: `${prefix} -> ${sanitizeUrl(target)}`, type: 'proxy', file, metadata: { prefix, target: sanitizeUrl(target) } });
        // A rewrite that strips the matched prefix forwards the bare remainder.
        let stripsPrefix = false;
        if (entry.rewrite && entry.rewrite.to === '') {
          try { stripsPrefix = new RegExp(entry.rewrite.from).test(prefix); } catch { /* ignore */ }
        }
        const destPath = stripsPrefix || prefix === '/' ? '/:path*' : `${prefix}/:path*`;
        rewrites.push({
          source: prefix === '/' ? '/:path*' : `${prefix}/:path*`,
          destination: `${destBase}${destPath}`,
          node: builder.getNode(id),
          baseFile: file,
        });
      }
    }
  }

  const crossServiceTraffic = new Map(); // `${fromApp}\0${toApp}` -> count

  const serviceByFile = new Map();
  const workspaceByFile = new Map();
  for (const edge of builder.edges.values()) {
    if (edge.label !== 'belongs_to' || !edge.target.startsWith('file:')) continue;
    const f = edge.target.slice(5);
    if (edge.source.startsWith('app:') || edge.source.startsWith('service:')) serviceByFile.set(f, edge.source);
    else if (edge.source.startsWith('workspace:')) workspaceByFile.set(f, edge.source);
  }

  const serviceDirs = [];
  const workspaceDirs = [];
  const internalServiceOrigins = new Set();
  const internalServiceHosts = parseComposeServiceNames(input);

  for (const node of builder.nodes.values()) {
    if (node.type === 'service' || node.type === 'application') {
      if (node.metadata?.path != null || node.metadata?.root != null) {
        const rootPath = node.metadata.path ?? node.metadata.root;
        if (rootPath && rootPath !== '.') serviceDirs.push({ id: node.id, path: rootPath });
      }
      if (node.name && /^[a-z0-9][a-z0-9-]*$/i.test(node.name)) {
        internalServiceHosts.add(node.name.toLowerCase());
      }
      for (const rawOrigin of [node.metadata?.origin, node.metadata?.url]) {
        const o = typeof rawOrigin === 'string' ? parseSafeOrigin(rawOrigin) : null;
        if (o) internalServiceOrigins.add(o);
      }
    } else if (node.type === 'workspace' && node.metadata?.path) {
      workspaceDirs.push({ id: node.id, path: node.metadata.path });
    }
  }
  serviceDirs.sort((a, b) => b.path.length - a.path.length);
  workspaceDirs.sort((a, b) => b.path.length - a.path.length);

  const scopeForFile = (file) => {
    if (!file) return { service: null, workspace: null };
    let svc = ownerOf(appModel, file) ?? serviceByFile.get(file) ?? null;
    if (!svc) {
      const hit = serviceDirs.find(s => file === s.path || file.startsWith(`${s.path}/`));
      svc = hit ? hit.id : null;
    }
    let ws = workspaceByFile.get(file) ?? null;
    if (!ws) {
      const hit = workspaceDirs.find(w => file === w.path || file.startsWith(`${w.path}/`));
      ws = hit ? hit.id : null;
    }
    return { service: svc, workspace: ws };
  };

  const isInternalServiceOrigin = (origin, hostname) => {
    if (!origin) return false;
    if (isLoopbackHost(hostname)) return true;
    if (internalServiceOrigins.has(origin)) return true;
    if (hostname && !hostname.includes('.') && internalServiceHosts.has(hostname)) return true;
    return false;
  };

  const appIds = new Set((appModel?.applications ?? []).map(a => a.id));

  // Stage 1: Determine compatible destination applications from destination metadata.
  // Never let an exact route in an incompatible application beat a valid target app.
  const resolveDestination = (urlInfo, callerFile) => {
    const callerScope = scopeForFile(callerFile);
    const kind = urlInfo.originKind;

    const protocolCompatible = (appId) => {
      if (!urlInfo.protocol) return true;
      const protos = protocolsByAppId.get(appId);
      return !protos || protos.size === 0 || protos.has(urlInfo.protocol);
    };

    if (kind === 'localhost') {
      if (urlInfo.port != null) {
        const matched = [...appIds].filter(appId =>
          (portsByAppId.get(appId)?.has(urlInfo.port) || publishedPortsByAppId.get(appId)?.has(urlInfo.port)) &&
          protocolCompatible(appId)
        );
        if (!matched.length) {
          return { status: 'unresolved', reason: 'unknown-destination-port', allowedApps: new Set(), reasonDetail: `port:${urlInfo.port}` };
        }
        return { status: 'restricted', reason: 'explicit-port', allowedApps: new Set(matched), explicit: true };
      }
      const compatible = [...appIds].filter(protocolCompatible);
      return {
        status: compatible.length ? 'preferred' : 'unresolved',
        reason: compatible.length ? 'loopback-default-port' : 'protocol-mismatch',
        allowedApps: compatible.length ? new Set(compatible) : new Set(),
        explicit: false,
      };
    }

    if (kind === 'internal-service') {
      const host = String(urlInfo.hostname ?? '').toLowerCase();
      const hostApps = [...(appsByHostSlug.get(host) ?? [])];
      if (!hostApps.length) {
        return { status: 'unresolved', reason: 'unknown-service-host', allowedApps: new Set(), reasonDetail: `host:${host}` };
      }
      const protoApps = hostApps.filter(protocolCompatible);
      if (!protoApps.length) {
        return { status: 'unresolved', reason: 'protocol-mismatch', allowedApps: new Set(), reasonDetail: `protocol:${urlInfo.protocol}` };
      }
      if (urlInfo.port != null) {
        const portFiltered = protoApps.filter(appId =>
          portsByAppId.get(appId)?.has(urlInfo.port) || internalPortsByAppId.get(appId)?.has(urlInfo.port)
        );
        if (!portFiltered.length) {
          return { status: 'unresolved', reason: 'destination-port-host-conflict', allowedApps: new Set(), reasonDetail: `${host}:${urlInfo.port}` };
        }
        return { status: 'restricted', reason: 'service-host-and-port', allowedApps: new Set(portFiltered), explicit: true };
      }
      return { status: 'restricted', reason: 'service-host', allowedApps: new Set(protoApps), explicit: true };
    }

    // Relative / same-origin
    return {
      status: 'relative',
      reason: callerScope.service ? 'same-origin-or-relative' : 'relative-path',
      allowedApps: null,
      explicit: false,
    };
  };

  // Stage 2: Score matching routes strictly within Stage-1-compatible destinations.
  const findMatchingRoutes = (method, urlInfo, callerFile) => {
    const reqMethod = (method || 'GET').toUpperCase();
    const norm = normalizeRoutePath(urlInfo.urlPath);
    const callerScope = scopeForFile(callerFile);
    const dest = resolveDestination(urlInfo, callerFile);

    const pathMatches = [];
    for (const entry of routeEntries) {
      if (entry.method !== 'ALL' && entry.method !== reqMethod) continue;
      const m = matchRoutePath(norm, entry.path);
      if (!m) continue;
      const routeScope = scopeForFile(entry.node.file);
      pathMatches.push({ node: entry.node, ...m, routeScope });
    }

    if (dest.status === 'unresolved') {
      return { status: 'unresolved', reason: dest.reason, matches: [], candidates: pathMatches.map(x => x.node), dest };
    }

    const filtered = dest.allowedApps
      ? pathMatches.filter(x => x.routeScope.service && dest.allowedApps.has(x.routeScope.service))
      : pathMatches;

    if (!filtered.length) {
      return {
        status: 'unresolved',
        reason: dest.status === 'restricted' && pathMatches.length ? `${dest.reason}-no-route` : 'no-matching-route',
        matches: [],
        candidates: pathMatches.map(x => x.node),
        dest,
      };
    }

    const scored = filtered.map(x => ({
      ...x,
      sameService: Boolean(callerScope.service && x.routeScope.service === callerScope.service),
      sameWorkspace: Boolean(callerScope.workspace && x.routeScope.workspace === callerScope.workspace),
      commonDir: callerFile && x.node.file ? commonDirPrefixLen(callerFile, x.node.file) : 0,
    }));

    // For relative/same-origin requests when sameService has a match, Stage 1 prefers
    // sameService over cross-service fallback unless rewrite rules reroute it.
    if (dest.status === 'relative') {
      const sameSvc = scored.filter(s => s.sameService);
      if (sameSvc.length) scored.splice(0, scored.length, ...sameSvc);
    }

    scored.sort((a, b) =>
      (b.sameService ? 1 : 0) - (a.sameService ? 1 : 0) ||
      (b.exact ? 1 : 0) - (a.exact ? 1 : 0) ||
      (a.isCatchAll ? 1 : 0) - (b.isCatchAll ? 1 : 0) ||
      b.score - a.score ||
      b.fixedLiterals - a.fixedLiterals ||
      (b.sameWorkspace ? 1 : 0) - (a.sameWorkspace ? 1 : 0) ||
      b.commonDir - a.commonDir
    );

    // Wait: when ranking inside restricted destination apps, path specificity (exact/score)
    // comes before sameWorkspace/commonDir; when sameService wasn't filtered, exact beats sameService?
    // Inside same restricted app, exact > non-catchall > score > fixedLiterals already holds!
    const top = scored[0];
    const tied = scored.filter(s =>
      s.sameService === top.sameService &&
      s.exact === top.exact &&
      s.isCatchAll === top.isCatchAll &&
      s.score === top.score &&
      s.fixedLiterals === top.fixedLiterals &&
      s.sameWorkspace === top.sameWorkspace &&
      s.commonDir === top.commonDir
    );
    const uniqueByNode = [...new Map(tied.map(t => [t.node.id, t])).values()];
    if (uniqueByNode.length === 1) {
      return {
        status: 'matched',
        reason: dest.reason,
        matches: [uniqueByNode[0].node],
        captures: uniqueByNode[0].captures ?? {},
        explicitDest: Boolean(dest.explicit),
        sameService: uniqueByNode[0].sameService,
        dest,
      };
    }
    return {
      status: 'ambiguous',
      reason: 'ambiguous-route-match',
      matches: uniqueByNode.map(t => t.node),
      candidates: uniqueByNode.map(t => t.node),
      dest,
    };
  };

  const classifyUrl = (rawUrl) => {
    const queryKeys = extractQueryParamNames(rawUrl);
    const withoutQuery = rawUrl.split(/[?#]/)[0];
    const isSameOrigin = withoutQuery.startsWith(SAME_ORIGIN_TOKEN);
    const displayRaw = isSameOrigin
      ? (withoutQuery.slice(SAME_ORIGIN_TOKEN.length) || '/') + (rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '')
      : rawUrl;
    const cleanUrl = sanitizeUrl(displayRaw);

    if (isSameOrigin) {
      const pathPart = withoutQuery.slice(SAME_ORIGIN_TOKEN.length) || '/';
      return {
        originKind: 'same-origin',
        urlPath: pathPart.startsWith('/') ? pathPart : `/${pathPart}`,
        origin: null,
        cleanUrl,
        queryKeys,
        sameOrigin: true,
      };
    }

    if (withoutQuery.startsWith('//')) {
      const synthetic = `https:${rawUrl}`;
      const parts = parseSafeUrlParts(synthetic);
      const origin = parts?.origin ?? null;
      const local = isInternalServiceOrigin(origin, parts?.hostname);
      return {
        originKind: local ? 'internal-service' : 'external',
        urlPath: parts?.pathname ?? '/',
        origin,
        cleanUrl: sanitizeUrl(synthetic),
        queryKeys,
        sameOrigin: false,
      };
    }

    if (/^https?:\/\//i.test(withoutQuery)) {
      const parts = parseSafeUrlParts(rawUrl);
      if (!parts) {
        return { originKind: 'external', urlPath: '/', origin: null, cleanUrl, queryKeys, sameOrigin: false };
      }
      if (isLoopbackHost(parts.hostname)) {
        return {
          originKind: 'localhost',
          protocol: parts.protocol,
          urlPath: parts.pathname,
          origin: parts.origin,
          port: parts.port,
          hostname: parts.hostname,
          cleanUrl,
          queryKeys,
          sameOrigin: false,
        };
      }
      if (isInternalServiceOrigin(parts.origin, parts.hostname)) {
        return {
          originKind: 'internal-service',
          protocol: parts.protocol,
          urlPath: parts.pathname,
          origin: parts.origin,
          port: parts.port,
          hostname: parts.hostname,
          cleanUrl,
          queryKeys,
          sameOrigin: false,
        };
      }
      return {
        originKind: 'external',
        protocol: parts.protocol,
        urlPath: parts.pathname,
        origin: parts.origin,
        cleanUrl,
        queryKeys,
        sameOrigin: false,
      };
    }

    if (withoutQuery.startsWith('/') || withoutQuery.startsWith('${}/')) {
      const stripped = withoutQuery.startsWith('${}/') ? withoutQuery.slice(4) : withoutQuery;
      return {
        originKind: 'relative',
        urlPath: stripped.startsWith('/') ? stripped : `/${stripped}`,
        origin: null,
        cleanUrl,
        queryKeys,
        sameOrigin: false,
      };
    }

    return {
      originKind: 'unknown',
      urlPath: '',
      origin: null,
      cleanUrl,
      queryKeys,
      sameOrigin: false,
    };
  };

  const findOwner = (file, line, call) => {
    const fns = builder.nodesInFile(file).filter(n =>
      (n.type === 'function' || n.type === 'method') &&
      n.line <= line &&
      (n.endLine ?? n.line) >= line
    );
    if (!fns.length) return { id: `file:${file}`, node: null };
    // A single line can contain multiple declarations. Prefer the enclosing
    // compiler node over an arbitrary first line-range match.
    if (call) {
      for (let parent = call.parent; parent; parent = parent.parent) {
        if (!ts.isFunctionLike(parent)) continue;
        const binding = parent.parent;
        const name = ts.isVariableDeclaration(binding) || ts.isPropertyAssignment(binding)
          ? binding.name.getText()
          : ts.isBinaryExpression(binding) && ts.isPropertyAccessExpression(binding.left)
            ? binding.left.name.text : parent.name?.getText();
        if (!name) continue;
        const candidates = fns.filter(n => n.name === name);
        if (candidates.length === 1) return { id: candidates[0].id, node: candidates[0] };
      }
    }
    fns.sort((a, b) => ((a.endLine ?? a.line) - a.line) - ((b.endLine ?? b.line) - b.line));
    return { id: fns[0].id, node: fns[0] };
  };

  const resolveRewriteMatch = (method, urlInfo, callerFile) => {
    const norm = normalizeRoutePath(urlInfo.urlPath);
    const callerScope = scopeForFile(callerFile);

    const rwMatches = [];
    for (const rw of rewrites) {
      const m = matchRoutePath(norm, rw.source);
      if (!m) continue;
      const rwScope = scopeForFile(rw.node.file);
      const sameService = Boolean(callerScope.service && rwScope.service === callerScope.service);
      const sameWorkspace = Boolean(callerScope.workspace && rwScope.workspace === callerScope.workspace);
      const commonDir = callerFile && rw.node.file ? commonDirPrefixLen(callerFile, rw.node.file) : 0;
      rwMatches.push({ rw, ...m, sameService, sameWorkspace, commonDir });
    }
    if (rwMatches.length) {
      rwMatches.sort((a, b) =>
        (b.exact ? 1 : 0) - (a.exact ? 1 : 0) ||
        (a.isCatchAll ? 1 : 0) - (b.isCatchAll ? 1 : 0) ||
        b.score - a.score ||
        (b.sameService ? 1 : 0) - (a.sameService ? 1 : 0) ||
        (b.sameWorkspace ? 1 : 0) - (a.sameWorkspace ? 1 : 0) ||
        b.commonDir - a.commonDir
      );
      const best = rwMatches[0];
      const destRaw = applyRewriteCaptures(best.rw.destination, best.captures);
      const destInfo = classifyUrl(destRaw);
      if (destInfo.originKind === 'external') {
        return { kind: 'external', origin: destInfo.origin, rewrittenTo: destInfo.cleanUrl, ruleId: best.rw.node.id };
      }
      if (destInfo.originKind === 'relative' || destInfo.originKind === 'localhost' || destInfo.originKind === 'internal-service') {
        const destRes = findMatchingRoutes(method, destInfo, best.rw.node.file ?? callerFile);
        if (destRes.status === 'matched') {
          return {
            kind: 'route',
            route: destRes.matches[0],
            captures: destRes.captures,
            rewrittenTo: destInfo.cleanUrl,
            ruleId: best.rw.node.id,
          };
        }
        if (destRes.status === 'ambiguous') {
          return { kind: 'ambiguous', candidates: destRes.matches, rewrittenTo: destInfo.cleanUrl, ruleId: best.rw.node.id };
        }
      }
    }

    // Also check Express static proxies mounted at prefix
    for (const px of proxies) {
      if (norm === px.prefix || norm.startsWith(`${px.prefix}/`) || px.prefix === '/') {
        const targetInfo = classifyUrl(px.target);
        if (targetInfo.originKind === 'external' && targetInfo.origin) {
          return { kind: 'external', origin: targetInfo.origin, rewrittenTo: targetInfo.cleanUrl, ruleId: px.node.id };
        }
        // FW-09: a loopback / internal-service / relative proxy target is an internal
        // destination. Apply pathRewrite to the forwarded path, then trace it to a route.
        if (targetInfo.originKind === 'localhost' || targetInfo.originKind === 'internal-service' || targetInfo.originKind === 'relative') {
          let forwarded = norm;
          if (px.pathRewrite) {
            for (const [from, to] of Object.entries(px.pathRewrite)) {
              try { forwarded = forwarded.replace(new RegExp(from), to); } catch { /* ignore invalid pattern */ }
            }
          }
          const destInfo = classifyUrl(joinBaseAndUrl(px.target, forwarded));
          const destRes = findMatchingRoutes(method, destInfo, px.node.file ?? callerFile);
          if (destRes.status === 'matched') {
            return { kind: 'route', route: destRes.matches[0], captures: destRes.captures, rewrittenTo: destInfo.cleanUrl, ruleId: px.node.id };
          }
          if (destRes.status === 'ambiguous') {
            return { kind: 'ambiguous', candidates: destRes.matches, rewrittenTo: destInfo.cleanUrl, ruleId: px.node.id };
          }
        }
      }
    }

    return null;
  };

  const emitRequest = (file, line, method, rawUrl, clientKind, isFrontendHint, call) => {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    const owner = findOwner(file, line, call);
    const isFrontend = isFrontendHint ||
      owner.node?.metadata?.boundary === 'client' ||
      owner.node?.kind === 'component' ||
      owner.node?.kind === 'hook' ||
      owner.node?.kind === 'api_client';

    const urlInfo = classifyUrl(rawUrl);
    const baseMeta = {
      method,
      url: urlInfo.cleanUrl,
      ...(urlInfo.queryKeys.length ? { queryKeys: urlInfo.queryKeys } : {}),
      ...(urlInfo.sameOrigin ? { sameOrigin: true } : {}),
      client: clientKind,
    };

    // 1. External origin: NEVER match local backend routes!
    if (urlInfo.originKind === 'external') {
      if (urlInfo.origin) {
        const extId = `external_api:${urlInfo.origin}`;
        builder.addNode({
          id: extId,
          name: urlInfo.origin,
          type: 'external_api',
          metadata: { origin: urlInfo.origin },
        });
        builder.addEdge({
          source: owner.id,
          target: extId,
          label: 'requests',
          provenance: PROVENANCE.EXTRACTED,
          detector: 'http-trace',
          file,
          line,
          metadata: baseMeta,
        });
        counts.external++;
      }
      return;
    }

    // 2. Local-capable origins: relative, same-origin, localhost, or configured internal service
    if (urlInfo.originKind === 'relative' ||
        urlInfo.originKind === 'same-origin' ||
        urlInfo.originKind === 'localhost' ||
        urlInfo.originKind === 'internal-service') {
      const res = findMatchingRoutes(method, urlInfo, file);

      // For relative URLs calling outside caller's own app, prefer an explicit
      // rewrite/proxy rule over implicit cross-service guessing.
      if (urlInfo.originKind === 'relative' && (res.status !== 'matched' || !res.sameService)) {
        const rw = resolveRewriteMatch(method, urlInfo, file);
        if (rw?.kind === 'route') {
          const edgeLabel = isFrontend
            ? (method === 'POST' || method === 'PUT' || method === 'PATCH' ? 'submits_to' : 'fetches')
            : 'requests';
          const fromApp = ownerOf(appModel, file);
          const toApp = ownerOf(appModel, rw.route.file);
          const params = rw.captures && Object.keys(rw.captures).length ? rw.captures : null;
          builder.addEdge({
            source: owner.id,
            target: rw.route.id,
            label: edgeLabel,
            provenance: PROVENANCE.RESOLVED,
            detector: 'http-trace',
            file,
            line,
            metadata: {
              ...baseMeta,
              resolution: 'confirmed',
              classification: 'confirmed_internal',
              destinationReason: 'rewrite-rule',
              rewrittenTo: rw.rewrittenTo,
              rewriteRule: rw.ruleId,
              ...(toApp ? { destinationApp: toApp } : {}),
              ...(params ? { params } : {}),
            },
          });
          if (fromApp && toApp && fromApp !== toApp) {
            const key = `${fromApp}\0${toApp}`;
            crossServiceTraffic.set(key, (crossServiceTraffic.get(key) ?? 0) + 1);
          }
          counts.matched++;
          return;
        }
        if (rw?.kind === 'external' && rw.origin) {
          const extId = `external_api:${rw.origin}`;
          builder.addNode({ id: extId, name: rw.origin, type: 'external_api', metadata: { origin: rw.origin } });
          builder.addEdge({
            source: owner.id,
            target: extId,
            label: 'requests',
            provenance: PROVENANCE.INFERRED,
            detector: 'http-trace',
            file,
            line,
            metadata: { ...baseMeta, classification: 'external', rewrittenTo: rw.rewrittenTo, rewriteRule: rw.ruleId },
          });
          counts.external++;
          return;
        }
        if (rw?.kind === 'ambiguous') {
          builder.addUnresolved({
            kind: 'http-request',
            file,
            line,
            source: owner.id,
            method,
            url: urlInfo.cleanUrl,
            ...(urlInfo.queryKeys.length ? { queryKeys: urlInfo.queryKeys } : {}),
            reason: 'ambiguous-route-match',
            candidates: rw.candidates.map(c => c.id),
          });
          counts.ambiguous++;
          return;
        }
      }

      if (res.status === 'matched') {
        const target = res.matches[0];
        const edgeLabel = isFrontend
          ? (method === 'POST' || method === 'PUT' || method === 'PATCH' ? 'submits_to' : 'fetches')
          : 'requests';
        const fromApp = ownerOf(appModel, file);
        const toApp = ownerOf(appModel, target.file);
        const hasDynamicSeg = rawUrl.includes('${}');
        const confirmed = !hasDynamicSeg && (res.explicitDest || (fromApp && toApp && fromApp === toApp));
        const resolution = confirmed ? 'confirmed' : 'inferred';
        const params = res.captures && Object.keys(res.captures).length ? res.captures : null;
        builder.addEdge({
          source: owner.id,
          target: target.id,
          label: edgeLabel,
          provenance: hasDynamicSeg ? PROVENANCE.INFERRED : PROVENANCE.RESOLVED,
          detector: 'http-trace',
          file,
          line,
          metadata: {
            ...baseMeta,
            resolution,
            classification: confirmed ? 'confirmed_internal' : 'inferred_internal',
            destinationReason: res.reason,
            ...(toApp ? { destinationApp: toApp } : {}),
            ...(params ? { params } : {}),
          },
        });
        if (fromApp && toApp && fromApp !== toApp) {
          const key = `${fromApp}\0${toApp}`;
          crossServiceTraffic.set(key, (crossServiceTraffic.get(key) ?? 0) + 1);
        }
        counts.matched++;
        return;
      }

      if (res.status === 'ambiguous') {
        builder.addUnresolved({
          kind: 'http-request',
          file,
          line,
          source: owner.id,
          method,
          url: urlInfo.cleanUrl,
          ...(urlInfo.queryKeys.length ? { queryKeys: urlInfo.queryKeys } : {}),
          reason: 'ambiguous-route-match',
          candidates: res.matches.map(m => m.id),
        });
        counts.ambiguous++;
        return;
      }

      // 3. Fallback rewrite/proxy check for non-relative origins too
      if (urlInfo.originKind !== 'relative') {
        const rw = resolveRewriteMatch(method, urlInfo, file);
        if (rw?.kind === 'route') {
          const edgeLabel = isFrontend
            ? (method === 'POST' || method === 'PUT' || method === 'PATCH' ? 'submits_to' : 'fetches')
            : 'requests';
          const fromApp = ownerOf(appModel, file);
          const toApp = ownerOf(appModel, rw.route.file);
          const params = rw.captures && Object.keys(rw.captures).length ? rw.captures : null;
          builder.addEdge({
            source: owner.id,
            target: rw.route.id,
            label: edgeLabel,
            provenance: PROVENANCE.INFERRED,
            detector: 'http-trace',
            file,
            line,
            metadata: {
              ...baseMeta,
              resolution: 'inferred',
              classification: 'inferred_internal',
              destinationReason: 'rewrite-rule',
              rewrittenTo: rw.rewrittenTo,
              rewriteRule: rw.ruleId,
              ...(toApp ? { destinationApp: toApp } : {}),
              ...(params ? { params } : {}),
            },
          });
          if (fromApp && toApp && fromApp !== toApp) {
            const key = `${fromApp}\0${toApp}`;
            crossServiceTraffic.set(key, (crossServiceTraffic.get(key) ?? 0) + 1);
          }
          counts.matched++;
          return;
        }
        if (rw?.kind === 'external' && rw.origin) {
          const extId = `external_api:${rw.origin}`;
          builder.addNode({ id: extId, name: rw.origin, type: 'external_api', metadata: { origin: rw.origin } });
          builder.addEdge({
            source: owner.id,
            target: extId,
            label: 'requests',
            provenance: PROVENANCE.INFERRED,
            detector: 'http-trace',
            file,
            line,
            metadata: { ...baseMeta, classification: 'external', rewrittenTo: rw.rewrittenTo, rewriteRule: rw.ruleId },
          });
          counts.external++;
          return;
        }
      }

      const explicitOriginConflict = res.reason === 'unknown-destination-port' ||
        res.reason === 'unknown-service-host' ||
        res.reason === 'destination-port-host-conflict' ||
        res.reason === 'protocol-mismatch' ||
        res.reason?.endsWith('-no-route');
      if (explicitOriginConflict || urlInfo.urlPath.startsWith('/api/')) {
        builder.addUnresolved({
          kind: 'http-request',
          file,
          line,
          source: owner.id,
          method,
          url: urlInfo.cleanUrl,
          ...(urlInfo.queryKeys.length ? { queryKeys: urlInfo.queryKeys } : {}),
          reason: res.reason || 'no-matching-route',
          ...(res.candidates?.length ? { candidates: res.candidates.map(c => c.id) } : {}),
        });
        counts.unmatched++;
      }
    }
  };

  // 4. JS / TS analysis via shared TypeScript Program or lightweight syntax AST
  const cwd = process.cwd();
  const program = syntaxProgramFor(input, graph);
  if (program) {
    const checker = program.getTypeChecker?.() ?? null;
    const ev = createTsEvaluator(program, checker, cwd, input);

    const sourceFiles = [];
    for (const file of Object.keys(input)) {
      if (!JS_EXTS.has(path.posix.extname(file).toLowerCase())) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (sf) sourceFiles.push({ file, sf });
    }

    // Track HTTP client package bindings per file and axios.create() instances across files
    const fileFetchBindings = new Map(); // sf.fileName -> Set<string>
    const fileClientBindings = new Map(); // sf.fileName -> Map<identName, pkgName>
    const axiosInstanceBySymbol = new Map(); // ts.Symbol -> { baseUrl: string }
    const axiosInstanceByFileDefault = new Map(); // sf.fileName -> { baseUrl: string }

    for (const { sf } of sourceFiles) {
      const fetchNames = new Set(['fetch']);
      const clientNames = new Map();

      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const mod = stmt.moduleSpecifier.text;
          const clause = stmt.importClause;
          if (!clause) continue;
          if (HTTP_CLIENT_PACKAGES.has(mod)) {
            if (clause.name) clientNames.set(clause.name.text, mod);
            if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
              clientNames.set(clause.namedBindings.name.text, mod);
            }
          } else if (FETCH_PACKAGES.has(mod)) {
            if (clause.name) fetchNames.add(clause.name.text);
            if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                const orig = el.propertyName?.text ?? el.name.text;
                if (orig === 'default' || orig === 'fetch') fetchNames.add(el.name.text);
              }
            }
          }
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
            const init = unwrapExpr(decl.initializer);
            if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) &&
                init.expression.text === 'require' && init.arguments.length === 1 &&
                ts.isStringLiteral(init.arguments[0])) {
              const mod = init.arguments[0].text;
              if (HTTP_CLIENT_PACKAGES.has(mod)) clientNames.set(decl.name.text, mod);
              if (FETCH_PACKAGES.has(mod)) fetchNames.add(decl.name.text);
            }
          }
        }
      }

      fileFetchBindings.set(sf.fileName, fetchNames);
      fileClientBindings.set(sf.fileName, clientNames);

      // Scan for `axios.create({ baseURL })`
      const scanAxiosCreate = (node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'create') {
          const recv = unwrapExpr(node.expression.expression);
          const isAxios = ts.isIdentifier(recv) && (clientNames.get(recv.text) === 'axios' || recv.text === 'axios');
          if (isAxios) {
            let baseUrl = '';
            const arg0 = node.arguments[0];
            if (arg0) {
              const cfg = ev.evalInitObject(arg0, node.getStart());
              if (typeof cfg.baseURL === 'string') baseUrl = cfg.baseURL;
            }
            const parent = node.parent;
            if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
              const sym = checker ? ev.resolveAlias(checker.getSymbolAtLocation(parent.name)) : null;
              if (sym) axiosInstanceBySymbol.set(sym, { baseUrl });
            } else if (ts.isExportAssignment(parent)) {
              axiosInstanceByFileDefault.set(sf.fileName, { baseUrl });
            }
          }
        }
        ts.forEachChild(node, scanAxiosCreate);
      };
      scanAxiosCreate(sf);

      // Handle `export default api` where `api` is an axios instance
      for (const stmt of sf.statements) {
        if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
          const expr = unwrapExpr(stmt.expression);
          if (ts.isIdentifier(expr)) {
            const sym = checker ? ev.resolveAlias(checker.getSymbolAtLocation(expr)) : null;
            const inst = sym ? axiosInstanceBySymbol.get(sym) : null;
            if (inst) axiosInstanceByFileDefault.set(sf.fileName, inst);
          }
        }
      }
    }

    const resolveAxiosReceiver = (expr, sf) => {
      const u = unwrapExpr(expr);
      const clientNames = fileClientBindings.get(sf.fileName);
      if (ts.isIdentifier(u)) {
        if (clientNames?.get(u.text) === 'axios' || u.text === 'axios') {
          return { isAxios: true, baseUrl: '' };
        }
        const sym = checker ? ev.resolveAlias(checker.getSymbolAtLocation(u)) : null;
        if (sym && axiosInstanceBySymbol.has(sym)) {
          return { isAxios: true, baseUrl: axiosInstanceBySymbol.get(sym).baseUrl };
        }
        // Check default export of another file resolved via checker
        const decl = sym ? ev.getProjectDecl(sym) : null;
        if (decl) {
          const declSf = decl.getSourceFile();
          if (ts.isExportAssignment(decl) && axiosInstanceByFileDefault.has(declSf.fileName)) {
            return { isAxios: true, baseUrl: axiosInstanceByFileDefault.get(declSf.fileName).baseUrl };
          }
        }
      }
      return null;
    };

    const resolveWrapperCall = (callExpr, sf, wrappers, paramMap) => {
      const callee = unwrapExpr(callExpr.expression);
      const fetchNames = fileFetchBindings.get(sf.fileName);
      const pos = callExpr.getStart();

      // A. Direct fetch(url, init?)
      if (ts.isIdentifier(callee) && fetchNames?.has(callee.text) && callExpr.arguments.length >= 1) {
        // Ensure `fetch` isn't shadowed by an actual local lexical declaration (ignore globalThis.fetch monkey-patches!)
        const sym = checker ? ev.resolveAlias(checker.getSymbolAtLocation(callee)) : null;
        const isLexicallyShadowed = sym && !sym.declarations?.some(d =>
          /lib\..*\.d\.ts$/.test(d.getSourceFile?.()?.fileName ?? '')) &&
          Boolean(ev.getProjectDecl(sym));
        if (!isLexicallyShadowed) {
          const urlRes = ev.evalExpr(callExpr.arguments[0], pos, 0, new Set(), paramMap);
          const initInfo = callExpr.arguments[1]
            ? ev.evalInitObject(callExpr.arguments[1], pos, 0, new Set(), paramMap)
            : {};
          return {
            kind: 'direct',
            clientKind: 'fetch',
            urlRes,
            baseUrl: '',
            initInfo,
            fixedMethod: initInfo.methodOverride ? initInfo.method : null,
            defaultMethod: (!initInfo.methodOverride && initInfo.method) ? initInfo.method : 'GET',
          };
        }
      }

      // B. Direct axios(...) or axiosInstance(...)
      if (ts.isIdentifier(callee) && callExpr.arguments.length >= 1) {
        const ax = resolveAxiosReceiver(callee, sf);
        if (ax) {
          const arg0 = callExpr.arguments[0];
          const urlRes = ev.evalExpr(arg0, pos, 0, new Set(), paramMap);
          if (urlRes) {
            const initInfo = callExpr.arguments[1]
              ? ev.evalInitObject(callExpr.arguments[1], pos, 0, new Set(), paramMap)
              : {};
            return {
              kind: 'direct',
              clientKind: 'axios',
              urlRes,
              baseUrl: ax.baseUrl,
              initInfo,
              fixedMethod: initInfo.methodOverride ? initInfo.method : null,
              defaultMethod: (!initInfo.methodOverride && initInfo.method) ? initInfo.method : 'GET',
            };
          }
          const cfgInfo = ev.evalInitObject(arg0, pos, 0, new Set(), paramMap);
          if (cfgInfo.url || cfgInfo.spreadParamIndex !== undefined) {
            return {
              kind: 'direct-config',
              clientKind: 'axios',
              urlRes: cfgInfo.url ?? null,
              baseUrl: cfgInfo.baseURL ?? ax.baseUrl,
              configArgIndex: 0,
              initInfo: cfgInfo,
              fixedMethod: cfgInfo.methodOverride ? cfgInfo.method : null,
              defaultMethod: (!cfgInfo.methodOverride && cfgInfo.method) ? cfgInfo.method : 'GET',
            };
          }
        }
      }

      // C. axios.get/post/... or axiosInstance.get/post/... or axios.request(config)
      if (ts.isPropertyAccessExpression(callee) && callExpr.arguments.length >= 1) {
        const mName = callee.name.text.toLowerCase();
        const ax = resolveAxiosReceiver(callee.expression, sf);
        if (ax) {
          if (mName === 'request') {
            const cfgInfo = ev.evalInitObject(callExpr.arguments[0], pos, 0, new Set(), paramMap);
            return {
              kind: 'direct-config',
              clientKind: 'axios',
              urlRes: cfgInfo.url ?? null,
              baseUrl: cfgInfo.baseURL ?? ax.baseUrl,
              configArgIndex: 0,
              initInfo: cfgInfo,
              fixedMethod: cfgInfo.methodOverride ? cfgInfo.method : null,
              defaultMethod: (!cfgInfo.methodOverride && cfgInfo.method) ? cfgInfo.method : 'GET',
            };
          }
          const axMethod = AXIOS_METHODS.get(mName);
          if (axMethod) {
            const urlRes = ev.evalExpr(callExpr.arguments[0], pos, 0, new Set(), paramMap);
            const configArgIdx = AXIOS_BODY_METHODS.has(mName) ? 2 : 1;
            const initInfo = callExpr.arguments[configArgIdx]
              ? ev.evalInitObject(callExpr.arguments[configArgIdx], pos, 0, new Set(), paramMap)
              : {};
            return {
              kind: 'direct',
              clientKind: 'axios',
              urlRes,
              baseUrl: ax.baseUrl,
              initInfo,
              fixedMethod: axMethod,
              defaultMethod: axMethod,
            };
          }
        }
      }

      // D. Known project HTTP wrapper function/method (hops 1..3)
      if (wrappers.size > 0) {
        const targetFn = ev.resolveCalleeFn(callExpr);
        const w = targetFn ? wrappers.get(targetFn) : null;
        if (w) {
          if (w.configParamIndex != null && callExpr.arguments[w.configParamIndex]) {
            const cfgInfo = ev.evalInitObject(callExpr.arguments[w.configParamIndex], pos, 0, new Set(), paramMap);
            return {
              kind: 'wrapper-config',
              wrapper: w,
              clientKind: w.clientKind,
              urlRes: cfgInfo.url ?? null,
              baseUrl: w.urlPrefix,
              urlSuffix: w.urlSuffix,
              configArgIndex: w.configParamIndex,
              initInfo: cfgInfo,
              fixedMethod: w.fixedMethod ?? (cfgInfo.methodOverride ? cfgInfo.method : null),
              defaultMethod: (!w.fixedMethod && !cfgInfo.methodOverride && cfgInfo.method) ? cfgInfo.method : w.defaultMethod,
            };
          }

          if (w.urlParamIndex != null && callExpr.arguments[w.urlParamIndex]) {
            const urlRes = ev.evalExpr(callExpr.arguments[w.urlParamIndex], pos, 0, new Set(), paramMap);
            const initInfo = (w.initParamIndex != null && callExpr.arguments[w.initParamIndex])
              ? ev.evalInitObject(callExpr.arguments[w.initParamIndex], pos, 0, new Set(), paramMap)
              : {};
            let methodFromParam = null;
            let methodParamPassThrough = null;
            if (w.methodParamIndex != null && callExpr.arguments[w.methodParamIndex]) {
              const mRes = ev.evalExpr(callExpr.arguments[w.methodParamIndex], pos, 0, new Set(), paramMap);
              if (mRes?.kind === 'string' && mRes.value) methodFromParam = mRes.value.toUpperCase();
              else if (mRes?.kind === 'param') methodParamPassThrough = mRes.paramIndex;
            }
            const resolvedMethod = w.fixedMethod ?? methodFromParam ?? initInfo.method;
            return {
              kind: 'wrapper',
              wrapper: w,
              clientKind: w.clientKind,
              urlRes,
              baseUrl: w.urlPrefix,
              urlSuffix: w.urlSuffix,
              initInfo,
              methodParamPassThrough,
              fixedMethod: w.fixedMethod ?? (initInfo.methodOverride ? initInfo.method : null),
              defaultMethod: resolvedMethod ?? w.defaultMethod,
            };
          }
        }
      }

      return null;
    };

    // Collect all function-like AST nodes in project files for multi-hop wrapper discovery
    const allFunctions = [];
    for (const { sf } of sourceFiles) {
      const collectFns = (node) => {
        if (ts.isFunctionLike(node) && node.body && !ts.isConstructorDeclaration(node)) {
          allFunctions.push({ fn: node, sf });
        }
        ts.forEachChild(node, collectFns);
      };
      collectFns(sf);
    }

    // Build wrapper descriptor table up to MAX_WRAPPER_HOPS (3)
    const wrappers = new Map();
    const buildParamMap = (fn) => {
      const map = new Map();
      fn.parameters.forEach((p, index) => {
        if (ts.isIdentifier(p.name) && checker) {
          const sym = ev.resolveAlias(checker.getSymbolAtLocation(p.name));
          if (sym) map.set(sym, { index, name: p.name.text });
        }
      });
      return map;
    };

    const isGenericUrlParam = (urlRes, baseUrl) => {
      if (!urlRes || urlRes.kind !== 'param') return false;
      const combinedPrefix = joinBaseAndUrl(baseUrl, urlRes.prefix);
      if (!urlRes.prefix && !urlRes.suffix) return true;
      if (isUrlPathParamName(urlRes.paramName)) return true;
      // e.g. `${API_BASE}${path}` where API_BASE resolved to `/api` (no trailing slash before param, or param is entire suffix)
      if (combinedPrefix && !combinedPrefix.endsWith('/')) return true;
      if (combinedPrefix === '/' || combinedPrefix === SAME_ORIGIN_TOKEN || combinedPrefix === `${SAME_ORIGIN_TOKEN}/`) return true;
      return false;
    };

    for (let hop = 1; hop <= MAX_WRAPPER_HOPS; hop++) {
      let added = false;
      for (const { fn, sf } of allFunctions) {
        if (wrappers.has(fn)) continue;
        const paramMap = buildParamMap(fn);
        if (paramMap.size === 0) continue;

        let candidate = null;
        const scanBody = (node) => {
          if (candidate) return;
          if (node !== fn && ts.isFunctionLike(node)) return;
          if (ts.isCallExpression(node)) {
            const info = resolveWrapperCall(node, sf, wrappers, paramMap);
            if (info) {
              const hopsUsed = info.wrapper ? info.wrapper.hops + 1 : 1;
              if (hopsUsed <= MAX_WRAPPER_HOPS) {
                if (isGenericUrlParam(info.urlRes, info.baseUrl)) {
                  const fullPrefix = joinBaseAndUrl(info.baseUrl, info.urlRes.prefix);
                  const fullSuffix = concatTemplateParts(info.urlRes.suffix, info.urlSuffix ?? '');
                  candidate = {
                    fnNode: fn,
                    urlParamIndex: info.urlRes.paramIndex,
                    urlPrefix: fullPrefix,
                    urlSuffix: fullSuffix,
                    configParamIndex: null,
                    initParamIndex: info.initInfo?.spreadParamIndex ?? null,
                    methodParamIndex: info.methodParamPassThrough ?? info.initInfo?.methodParamIndex ?? null,
                    fixedMethod: info.fixedMethod ?? null,
                    defaultMethod: info.defaultMethod ?? 'GET',
                    clientKind: info.clientKind,
                    hops: hopsUsed,
                  };
                  return;
                }
                if (info.initInfo?.spreadParamIndex !== undefined &&
                    (info.kind === 'direct-config' || info.kind === 'wrapper-config') &&
                    !info.urlRes) {
                  candidate = {
                    fnNode: fn,
                    urlParamIndex: null,
                    urlPrefix: info.baseUrl ?? '',
                    urlSuffix: info.urlSuffix ?? '',
                    configParamIndex: info.initInfo.spreadParamIndex,
                    initParamIndex: info.initInfo.spreadParamIndex,
                    methodParamIndex: null,
                    fixedMethod: info.fixedMethod ?? null,
                    defaultMethod: info.defaultMethod ?? 'GET',
                    clientKind: info.clientKind,
                    hops: hopsUsed,
                  };
                  return;
                }
              }
            }
          }
          ts.forEachChild(node, scanBody);
        };
        scanBody(fn.body);

        if (candidate) {
          wrappers.set(fn, candidate);
          added = true;
        }
      }
      if (!added) break;
    }

    // 5. Trace all concrete HTTP call sites across JS/TS files
    for (const { file, sf } of sourceFiles) {
      const isFrontendFile = (
        /\.(tsx|jsx)$/i.test(file) ||
        /(?:^|\/)(app|pages|components|hooks|client|frontend|views|stores|src\/app|src\/components)\//i.test(file)
      ) && !/(?:^|\/)(?:src\/)?(?:app|pages)\/api\/.*\.(?:[cm]?[jt]sx?)$/i.test(file);

      const fnStack = [];
      const visit = (node) => {
        const pushedFn = ts.isFunctionLike(node) && node.body && !ts.isConstructorDeclaration(node);
        if (pushedFn) fnStack.push(buildParamMap(node));

        if (ts.isCallExpression(node)) {
          const curParamMap = fnStack.at(-1) ?? null;
          const info = resolveWrapperCall(node, sf, wrappers, curParamMap);
          if (info) {
            // Skip wrapper pass-through calls inside wrapper definitions
            const isWrapperPassThrough = info.urlRes?.kind === 'param' &&
              fnStack.length > 0 &&
              wrappers.has(
                (() => {
                  let cur = node.parent;
                  while (cur && !ts.isFunctionLike(cur)) cur = cur.parent;
                  return cur;
                })(),
              );
            const isConfigPassThrough = !info.urlRes && info.initInfo?.spreadParamIndex !== undefined;

            if (!isWrapperPassThrough && !isConfigPassThrough) {
              let rawPath = null;
              if (info.urlRes?.kind === 'string') {
                rawPath = info.urlRes.value;
              } else if (info.urlRes?.kind === 'param') {
                // Concrete route with embedded param inside non-wrapper (e.g. `fetchUser(id)`)
                rawPath = `${info.urlRes.prefix}${'${}'}${info.urlRes.suffix}`;
              }

              if (rawPath !== null) {
                let combined = info.baseUrl ? joinBaseAndUrl(info.baseUrl, rawPath) : rawPath;
                if (info.urlSuffix) combined = concatTemplateParts(combined, info.urlSuffix);
                const method = (info.fixedMethod ?? info.initInfo?.method ?? info.defaultMethod ?? 'GET').toUpperCase();
                emitRequest(file, lineOf(sf, node), method, combined, info.clientKind, isFrontendFile, node);
              }
            }
          }
        }

        ts.forEachChild(node, visit);
        if (pushedFn) fnStack.pop();
      };
      visit(sf);
    }
  }

  // 6. Python `requests.*` / `httpx.*` calls (AST memberCalls + regex fallback)
  const pyMeta = graph._pythonMeta ?? {};
  const seenPyCalls = new Set();
  for (const [file, meta] of Object.entries(pyMeta)) {
    const importsHttp = (meta.imports ?? []).some((i) => /^(?:requests|httpx)(?:\.|$)/.test(String(i.module ?? '')));
    if (!importsHttp) continue;
    // FW-08: bind each httpx Client/AsyncClient variable to its configured base_url so a
    // relative request path resolves against that destination, not the caller's own service.
    // base_url is a URL literal, which the Python signal shrink drops from kwargs, so read
    // it from the source text as well as from any captured assignment kwargs.
    const baseUrlByVar = new Map();
    const pySource = input[file] ?? '';
    for (const am of pySource.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(?:httpx\.)?(?:Async)?Client\s*\(([^)]*)\)/g)) {
      const bm = am[2].match(/\bbase_url\s*=\s*(['"])([^'"]+)\1/);
      if (bm) baseUrlByVar.set(am[1].toLowerCase(), bm[2]);
    }
    for (const assign of meta.assignments ?? []) {
      const cn = String(assign.callName ?? '');
      if (!/(?:^|\.)(?:Client|AsyncClient)$/.test(cn)) continue;
      const base = assign.kwargs?.base_url;
      if (assign.target && typeof base === 'string' && base) baseUrlByVar.set(String(assign.target).toLowerCase(), base);
    }
    // N-HT-01: map import-aliased HTTP modules (import httpx as hx / import requests as r)
    // back to their canonical receiver so the member-call gate recognizes hx.get / r.get.
    const httpModuleAlias = new Map();
    for (const imp of meta.imports ?? []) {
      if (imp.kind !== 'import') continue;
      const mod = String(imp.module ?? '');
      if (mod !== 'requests' && mod !== 'httpx') continue;
      for (const n of imp.names ?? []) httpModuleAlias.set(String(n.asname ?? n.name).toLowerCase(), mod);
    }
    for (const mc of meta.memberCalls ?? []) {
      const op = String(mc.chain?.at(-1) ?? '').toLowerCase();
      // `requests.request(method, url)` / `session.request(method, url)` take
      // the HTTP method as the FIRST argument and the url as the SECOND.
      const genericRequest = op === 'request';
      if (!genericRequest && !['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(op)) continue;
      const recv = String(mc.chain?.[0] ?? '').toLowerCase();
      const canonicalRecv = httpModuleAlias.get(recv) ?? recv;
      const clientBase = baseUrlByVar.get(recv);
      if (!['requests', 'httpx', 'client', 'session', 'http'].includes(canonicalRecv) && !recv.includes('client') && !clientBase) continue;
      let method = op.toUpperCase();
      let rawUrl;
      if (genericRequest) {
        const methodArg = typeof mc.args?.[0] === 'string'
          ? mc.args[0]
          : (typeof mc.kwargs?.method === 'string' ? mc.kwargs.method : null);
        if (!methodArg || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(methodArg.toUpperCase())) continue;
        method = methodArg.toUpperCase();
        rawUrl = typeof mc.args?.[1] === 'string'
          ? mc.args[1]
          : (typeof mc.kwargs?.url === 'string' ? mc.kwargs.url : null);
      } else {
        rawUrl = typeof mc.args?.[0] === 'string'
          ? mc.args[0]
          : (typeof mc.kwargs?.url === 'string' ? mc.kwargs.url : null);
      }
      if (!rawUrl) continue;
      if (clientBase) rawUrl = joinBaseAndUrl(clientBase, rawUrl);
      if (!(/^https?:\/\//i.test(rawUrl) || rawUrl.startsWith('/'))) continue;
      seenPyCalls.add(`${file}:${mc.line}`);
      emitRequest(file, mc.line, method, rawUrl.replace(/\{[^}]+\}/g, '${}'), 'python-http', false);
    }
  }
  for (const [file, source] of Object.entries(input)) {
    if (!file.endsWith('.py')) continue;
    if (!/\b(requests|httpx)\b/.test(source)) continue;
    // N-HT-01: consult the import bindings so an import-aliased HTTP module (hx.get /
    // r.get) and a BARE from-imported HTTP verb (from requests import get -> get(...))
    // are recognized, not silently dropped. Only names actually bound to requests/httpx
    // are treated as HTTP, so a non-HTTP bare verb never fabricates an edge.
    const fmeta = pyMeta[file] ?? {};
    const recvSet = new Set(['requests', 'httpx']);
    const bareVerbMethod = new Map(); // local name -> HTTP method
    const bareGeneric = new Set(); // local name bound to requests/httpx.request
    for (const imp of fmeta.imports ?? []) {
      const mod = String(imp.module ?? '');
      if (mod !== 'requests' && mod !== 'httpx') continue;
      for (const n of imp.names ?? []) {
        const local = String(n.asname ?? n.name);
        if (imp.kind === 'import') {
          recvSet.add(local);
        } else if (imp.kind === 'from') {
          const canonical = String(n.name);
          if (['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(canonical)) bareVerbMethod.set(local, canonical.toUpperCase());
          else if (canonical === 'request') bareGeneric.add(local);
        }
      }
    }
    const recvAlt = [...recvSet].join('|');
    const verbRe = new RegExp(`\\b(?:${recvAlt})\\.(get|post|put|patch|delete|head|options)\\s*\\(\\s*f?['"]([^'"]+)['"]`, 'g');
    for (const m of source.matchAll(verbRe)) {
      const method = m[1].toUpperCase();
      const rawUrl = m[2].replace(/\{[^}]+\}/g, '${}');
      const line = source.slice(0, m.index).split('\n').length;
      if (seenPyCalls.has(`${file}:${line}`)) continue;
      emitRequest(file, line, method, rawUrl, 'python-http', false);
    }
    // Generic client API fallback: requests.request('GET', '/users').
    const genericRe = new RegExp(`\\b(?:${recvAlt})\\.request\\s*\\(\\s*f?['"]([A-Za-z]+)['"]\\s*,\\s*f?['"]([^'"]+)['"]`, 'g');
    for (const m of source.matchAll(genericRe)) {
      const method = m[1].toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method)) continue;
      const rawUrl = m[2].replace(/\{[^}]+\}/g, '${}');
      const line = source.slice(0, m.index).split('\n').length;
      if (seenPyCalls.has(`${file}:${line}`)) continue;
      emitRequest(file, line, method, rawUrl, 'python-http', false);
    }
    // Bare from-imported HTTP verb: get("http://...") — the lookbehind excludes a dotted
    // receiver (requests.get / session.get) and a longer identifier (myget).
    for (const [local, method] of bareVerbMethod) {
      const bareRe = new RegExp(`(?<![\\w.])${local}\\s*\\(\\s*f?['"]([^'"]+)['"]`, 'g');
      for (const m of source.matchAll(bareRe)) {
        const rawUrl = m[1].replace(/\{[^}]+\}/g, '${}');
        if (!(/^https?:\/\//i.test(rawUrl) || rawUrl.startsWith('/'))) continue;
        const line = source.slice(0, m.index).split('\n').length;
        if (seenPyCalls.has(`${file}:${line}`)) continue;
        emitRequest(file, line, method, rawUrl, 'python-http', false);
      }
    }
    // Bare from-imported generic request: request('GET', '/users').
    for (const local of bareGeneric) {
      const bareGenRe = new RegExp(`(?<![\\w.])${local}\\s*\\(\\s*f?['"]([A-Za-z]+)['"]\\s*,\\s*f?['"]([^'"]+)['"]`, 'g');
      for (const m of source.matchAll(bareGenRe)) {
        const method = m[1].toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method)) continue;
        const rawUrl = m[2].replace(/\{[^}]+\}/g, '${}');
        if (!(/^https?:\/\//i.test(rawUrl) || rawUrl.startsWith('/'))) continue;
        const line = source.slice(0, m.index).split('\n').length;
        if (seenPyCalls.has(`${file}:${line}`)) continue;
        emitRequest(file, line, method, rawUrl, 'python-http', false);
      }
    }
  }

  // Emit aggregated cross-application calls_service edges
  for (const [key, count] of crossServiceTraffic) {
    const [fromApp, toApp] = key.split('\0');
    if (!builder.hasNode(fromApp) || !builder.hasNode(toApp)) continue;
    builder.addEdge({
      source: fromApp,
      target: toApp,
      label: 'calls_service',
      provenance: PROVENANCE.RESOLVED,
      detector: 'http-trace',
      metadata: { count },
    });
  }

  return counts;
}
