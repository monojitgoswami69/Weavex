import { mergeEdge } from './schema.mjs';
import { pythonImportModel } from './python.mjs';

// Call edges are deduped at the exact call site (source+target+label+file+line) so
// repeated calls to the same target on different lines keep their own site; this is
// what lets unresolved suppression (source+line) clear every resolved site instead of
// leaving phantom unresolved entries at the collapsed lines. Other labels keep one
// edge per logical source/target pair.
const pythonEdgeKey = (edge) => edge.label === 'calls'
  ? `${edge.source}\0${edge.target}\0${edge.label}\0${edge.file ?? ''}\0${edge.line ?? ''}`
  : `${edge.source}\0${edge.target}\0${edge.label}`;

const FRAMEWORK_CALL_NAMES = new Set([
  'include_router', 'register_blueprint', 'add_url_rule', 'add_api_route',
  'before_request', 'after_request', 'errorhandler', 'exception_handler',
  'middleware', 'on_event', 'add_middleware',
  'register', 'path', 're_path', 'url', 'include',
  'as_view', 'Depends', 'Security', 'task', 'shared_task', 'scheduled_job',
]);
const ROUTE_CALL_NAMES = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace', 'route', 'api_route', 'websocket']);
const WRAPPER_UNWRAP_NAMES = new Set([
  'login_required', 'permission_required', 'cache_page', 'csrf_exempt',
  'staff_member_required', 'require_http_methods', 'require_GET', 'require_POST', 'partial',
]);
const PARTIAL_WRAPPERS = new Set([
  'functools.partial', 'functools.update_wrapper',
  'django.contrib.auth.decorators.permission_required',
  'django.contrib.auth.decorators.login_required',
]);

const MAX_META_CALLS_PER_FILE = 250;
const MAX_META_ASSIGNMENTS_PER_FILE = 100;
const MAX_MEMBER_CALLS_PER_FILE = 600;
const MAX_ATTRIBUTE_ASSIGNMENTS_PER_FILE = 300;

const IDENT_LIKE = /^[\w./:\-[\]{}<>|*+$^%]{1,64}$/;
const SENSITIVE_KEY = /^(?:.*(?:secret|password|passwd|token|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|dsn|connection[_-]?string).*|key|keys|auth|headers?|body|session|code|state|jwt|pwd|sig|signature|url|uri|host|hostname|server|broker)$/i;

function keepText(v) {
  if (typeof v !== 'string') return false;
  if (v.length > 64 || v.includes('://') || !IDENT_LIKE.test(v)) return false;
  const underscoreCount = (v.match(/_/g) ?? []).length;
  return v.length < 20 || v.includes('/') || v.includes('.') || underscoreCount > 1;
}

function shrink(v) {
  if (typeof v === 'string') return keepText(v) ? v : null;
  if (Array.isArray(v)) {
    const out = v.map(shrink).filter((x) => x !== null && x !== undefined);
    return out.length ? out : null;
  }
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SENSITIVE_KEY.test(k)) continue;
      const s = shrink(x);
      if (s !== null && s !== undefined) out[k] = s;
    }
    return Object.keys(out).length ? out : null;
  }
  return v;
}

function nodeHasType(node, typeName) {
  if (!node) return false;
  if (node.type === typeName) return true;
  for (let i = 0; i < node.namedChildCount; i++) {
    if (nodeHasType(node.namedChild(i), typeName)) return true;
  }
  return false;
}

function unwrapStringNode(node) {
  if (!node) return null;
  if (node.type === 'concatenated_string') {
    const parts = [];
    for (let i = 0; i < node.namedChildCount; i++) {
      const part = unwrapStringNode(node.namedChild(i));
      if (part === null) return null;
      parts.push(part);
    }
    return parts.join('');
  }
  if (node.type !== 'string') return null;
  if (nodeHasType(node, 'interpolation')) return null;
  // Extract inner content without quotes cleanly across '', "", '''''', """"""
  let raw = '';
  for (let i = 0; i < node.childCount; i++) {
    const ch = node.child(i);
    if (ch.type === 'string_content' || ch.type === 'escape_sequence') raw += ch.text;
  }
  if (raw) return raw;
  const txt = node.text;
  const m = /^[rRuUbBfF]{0,2}(?:"""([\s\S]*)"""|'''([\s\S]*)'''|"([^"]*)"|'([^']*)')$/.exec(txt);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
}

function dottedPath(node, depth = 0) {
  if (!node || depth > 12) return null;
  if (node.type === 'identifier') return node.text;
  if (node.type === 'attribute') {
    const obj = node.childForFieldName('object');
    const attr = node.childForFieldName('attribute');
    if (!obj || !attr) return null;
    const base = dottedPath(obj, depth + 1);
    return base ? `${base}.${attr.text}` : null;
  }
  return null;
}

function exprPath(node, depth = 0) {
  if (!node || depth > 12) return null;
  if (node.type === 'identifier') return [node.text];
  if (node.type === 'attribute') {
    const obj = node.childForFieldName('object');
    const attr = node.childForFieldName('attribute');
    if (!obj || !attr) return null;
    const base = exprPath(obj, depth + 1);
    return base ? [...base, attr.text] : null;
  }
  return null;
}

function valueChain(node, depth = 0, literalKeys = true) {
  if (!node || depth > 12) return null;
  if (node.type === 'identifier') return [node.text];
  if (node.type === 'attribute') {
    const obj = node.childForFieldName('object');
    const attr = node.childForFieldName('attribute');
    if (!obj || !attr) return null;
    const base = valueChain(obj, depth + 1, literalKeys);
    return base ? [...base, attr.text] : null;
  }
  if (node.type === 'subscript') {
    const val = node.childForFieldName('value');
    const sub = node.childForFieldName('subscript');
    if (!val || !sub) return null;
    const base = valueChain(val, depth + 1, literalKeys);
    if (!base) return null;
    const text = unwrapStringNode(sub) ?? (literalKeys ? null : dottedPath(sub));
    return [...base, text && keepText(text) ? `[${text.slice(0, 64)}]` : '[?]'];
  }
  return null;
}

function typeExpr(node, depth = 0) {
  if (!node || depth > 6) return null;
  if (node.type === 'type') return node.namedChildCount ? typeExpr(node.namedChild(0), depth) : null;
  const dp = dottedPath(node);
  if (dp) return dp;
  if (node.type === 'none') return 'None';
  if (node.type === 'string' || node.type === 'concatenated_string') {
    const s = unwrapStringNode(node);
    return s !== null ? s.slice(0, 128) : null;
  }
  if (node.type === 'generic_type') {
    const baseNode = node.namedChild(0);
    const paramNode = node.namedChild(1);
    const base = typeExpr(baseNode, depth + 1);
    if (!paramNode) return base;
    const args = [];
    for (let i = 0; i < paramNode.namedChildCount && i < 8; i++) {
      const te = typeExpr(paramNode.namedChild(i), depth + 1);
      if (te) args.push(te);
    }
    return base && args.length ? `${base}[${args.join(', ')}]` : base;
  }
  if (node.type === 'subscript') {
    const base = typeExpr(node.childForFieldName('value'), depth + 1);
    const sl = typeExpr(node.childForFieldName('subscript'), depth + 1);
    return base && sl ? `${base}[${sl}]` : base;
  }
  if (node.type === 'union_type' || (node.type === 'binary_operator' && node.childForFieldName('operator')?.text === '|')) {
    const left = typeExpr(node.namedChild(0), depth + 1);
    const right = typeExpr(node.namedChild(1), depth + 1);
    if (left && right) return `${left} | ${right}`;
    return left || right;
  }
  if (node.type === 'list') {
    const parts = [];
    for (let i = 0; i < node.namedChildCount && i < 8; i++) {
      const te = typeExpr(node.namedChild(i), depth + 1);
      if (te) parts.push(te);
    }
    return parts.length ? `[${parts.join(', ')}]` : '[]';
  }
  if (node.type === 'tuple') {
    const parts = [];
    for (let i = 0; i < node.namedChildCount && i < 8; i++) {
      const te = typeExpr(node.namedChild(i), depth + 1);
      if (te) parts.push(te);
    }
    return parts.length ? parts.join(', ') : null;
  }
  return null;
}

function collectTypeNames(node, out = [], depth = 0) {
  if (!node || depth > 8) return out;
  if (node.type === 'call') return out;
  if (node.type === 'type') {
    for (let i = 0; i < node.namedChildCount; i++) collectTypeNames(node.namedChild(i), out, depth);
    return out;
  }
  if (node.type === 'identifier' || node.type === 'attribute') {
    const name = dottedPath(node);
    if (name && name !== 'Annotated' && !out.includes(name)) out.push(name);
    return out;
  }
  if (node.type === 'string') {
    const s = unwrapStringNode(node);
    if (s && /^[A-Za-z_][\w.]{0,127}$/.test(s) && !out.includes(s)) out.push(s);
    return out;
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    collectTypeNames(node.namedChild(i), out, depth + 1);
  }
  return out;
}

function splitCallArgs(argListNode) {
  const pos = [];
  const kw = [];
  if (!argListNode) return { pos, kw };
  for (let i = 0; i < argListNode.namedChildCount; i++) {
    const ch = argListNode.namedChild(i);
    if (ch.type === 'keyword_argument') {
      const nameNode = ch.childForFieldName('name');
      const valNode = ch.childForFieldName('value');
      if (nameNode && valNode) kw.push({ arg: nameNode.text, value: valNode });
    } else {
      pos.push(ch);
    }
  }
  return { pos, kw };
}

function extractValue(node, depth = 0) {
  if (!node || depth > 3) return null;
  if (node.type === 'true') return true;
  if (node.type === 'false') return false;
  if (node.type === 'none') return null;
  if (node.type === 'integer' || node.type === 'float') {
    const n = Number(node.text.replace(/_/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  if (node.type === 'unary_operator') {
    const op = node.firstChild?.text;
    const operand = node.namedChild(0);
    if (op === '-' && operand && (operand.type === 'integer' || operand.type === 'float')) {
      const n = Number(operand.text.replace(/_/g, ''));
      return Number.isFinite(n) ? -n : null;
    }
    return null;
  }
  if (node.type === 'string' || node.type === 'concatenated_string') {
    const s = unwrapStringNode(node);
    return s !== null ? s.slice(0, 512) : null;
  }
  if (node.type === 'identifier' || node.type === 'attribute') {
    return dottedPath(node);
  }
  if (node.type === 'list' || node.type === 'tuple' || node.type === 'set') {
    if (node.namedChildCount === 0) return [];
    const items = [];
    for (let i = 0; i < node.namedChildCount && i < 24; i++) {
      const v = extractValue(node.namedChild(i), depth + 1);
      if (v !== null && v !== undefined) items.push(v);
    }
    return items.length ? items : null;
  }
  if (node.type === 'dictionary') {
    if (node.namedChildCount === 0) return {};
    const out = {};
    let pairs = 0;
    for (let i = 0; i < node.namedChildCount && pairs < 12; i++) {
      const pair = node.namedChild(i);
      if (pair.type !== 'pair') continue;
      const k = unwrapStringNode(pair.childForFieldName('key'));
      if (k !== null) {
        const v = extractValue(pair.childForFieldName('value'), depth + 1);
        if (v !== null && v !== undefined) out[k] = v;
      }
      pairs++;
    }
    return Object.keys(out).length ? out : null;
  }
  if (node.type === 'call') {
    return dottedPath(node.childForFieldName('function'));
  }
  return null;
}

function callArgs(callNode) {
  const { pos } = splitCallArgs(callNode.childForFieldName('arguments'));
  return pos.slice(0, 12).map((a) => shrink(extractValue(a))).filter((v) => v !== null && v !== undefined);
}

function callKwargs(kwList) {
  const out = {};
  for (const { arg, value } of kwList.slice(0, 20)) {
    const v = extractValue(value);
    if (v !== null && v !== undefined) out[arg] = v;
  }
  return shrink(out) ?? {};
}

function lambdaSummary(lamNode) {
  const text = lamNode.text.replace(/\s+/g, ' ').trim();
  if (!text || text.length > 120 || text.includes('://')) return '<lambda>';
  // Avoid leaking long literal strings inside lambdas
  if (/["'][^"']{20,}["']/.test(text)) return '<lambda>';
  return text;
}

function lambdaCalls(lamNode) {
  const out = [];
  const body = lamNode.childForFieldName('body');
  if (!body) return out;
  const walk = (n) => {
    if (!n || out.length >= 20) return;
    if (n.type === 'call') {
      const fnNode = n.childForFieldName('function');
      const fn = dottedPath(fnNode);
      const chain = valueChain(fnNode);
      let depArg = null;
      let depLambda = null;
      const leaf = fn?.split('.').at(-1);
      if (leaf === 'Depends' || leaf === 'Security') {
        const { pos, kw } = splitCallArgs(n.childForFieldName('arguments'));
        const argNode = pos[0] ?? kw.find((k) => k.arg === 'dependency' || k.arg === 'func')?.value ?? null;
        if (argNode?.type === 'lambda') {
          depLambda = {
            location: [argNode.startPosition.row + 1, argNode.startPosition.column, argNode.endPosition.row + 1],
            name: lambdaSummary(argNode),
          };
        } else if (argNode) {
          depArg = dottedPath(argNode);
        }
      }
      if (fn || chain) {
        const item = { line: n.startPosition.row + 1 };
        if (fn) item.callee = fn;
        if (chain) item.chain = chain;
        if (depArg) item.depArg = depArg;
        if (depLambda) item.depLambda = depLambda;
        out.push(item);
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  };
  walk(body);
  return out;
}

function dependencyExpressions(node, depth = 0) {
  const out = [];
  if (!node || depth > 8) return out;
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (ch.type === 'call') {
      const name = dottedPath(ch.childForFieldName('function')) ?? '';
      const { pos, kw } = splitCallArgs(ch.childForFieldName('arguments'));
      const arg = pos[0] ?? kw.find((k) => k.arg === 'dependency' || k.arg === 'func')?.value ?? null;
      const expr = arg ? dottedPath(arg) : null;
      const leaf = name.split('.').at(-1);
      if ((leaf === 'Depends' || leaf === 'Security') && expr) out.push(expr);
      else out.push(...dependencyExpressions(ch, depth + 1));
    } else {
      out.push(...dependencyExpressions(ch, depth + 1));
    }
    if (out.length >= 40) break;
  }
  return out.slice(0, 40);
}

function middlewareClasses(callNode) {
  const out = [];
  const { kw } = splitCallArgs(callNode.childForFieldName('arguments'));
  for (const k of kw) {
    if (k.arg !== 'middleware') continue;
    if (k.value.type !== 'list' && k.value.type !== 'tuple') continue;
    for (let i = 0; i < k.value.namedChildCount && i < 40; i++) {
      const elt = k.value.namedChild(i);
      const expr = elt.type === 'call'
        ? dottedPath(splitCallArgs(elt.childForFieldName('arguments')).pos[0])
        : dottedPath(elt);
      if (expr) out.push(expr);
    }
  }
  return out;
}

function callAssignment(target, callName, line, callNode) {
  const entry = { target, callName, line };
  const args = callArgs(callNode);
  if (args.length) entry.args = args;
  const { kw } = splitCallArgs(callNode.childForFieldName('arguments'));
  const kwargs = callKwargs(kw);
  if (Object.keys(kwargs).length) entry.kwargs = kwargs;
  const deps = dependencyExpressions(callNode);
  if (deps.length) entry.dependencies = deps;
  const mw = middlewareClasses(callNode);
  if (mw.length) entry.middleware = mw;
  return entry;
}

function extractDecorator(decNode) {
  const expr = decNode.namedChild(0);
  if (!expr) return null;
  if (expr.type === 'call') {
    const fnNode = expr.childForFieldName('function');
    const name = dottedPath(fnNode) ?? typeExpr(fnNode);
    if (!name) return null;
    const out = { name };
    const { pos, kw } = splitCallArgs(expr.childForFieldName('arguments'));
    const args = pos.slice(0, 12).map((a) => extractValue(a)).filter((v) => v !== null && v !== undefined);
    if (args.length) out.args = args;
    const kwargs = callKwargs(kw);
    if (Object.keys(kwargs).length) out.kwargs = kwargs;
    return out;
  }
  const name = dottedPath(expr) ?? typeExpr(expr);
  return name ? { name } : null;
}

function extractParams(paramsNode) {
  const params = [];
  const paramTypes = {};
  const defaults = []; // { param, node }
  const kwDefaults = []; // { param, node }
  const annotations = []; // { param, node }
  if (!paramsNode) return { params, paramTypes, defaults, kwDefaults, annotations };

  for (let i = 0; i < paramsNode.namedChildCount; i++) {
    const p = paramsNode.namedChild(i);
    if (p.type === 'positional_separator' || p.type === 'keyword_separator') continue;
    let name = null;
    let typeNode = null;
    let defaultNode = null;
    if (p.type === 'identifier') {
      name = p.text;
    } else if (p.type === 'typed_parameter') {
      const n0 = p.namedChild(0);
      if (n0?.type === 'list_splat_pattern' || n0?.type === 'dictionary_splat_pattern') {
        const inner = n0.namedChild(0);
        name = (n0.type === 'list_splat_pattern' ? '*' : '**') + (inner?.text ?? '');
      } else if (n0) {
        name = n0.text;
      }
      typeNode = p.childForFieldName('type');
    } else if (p.type === 'default_parameter') {
      name = p.childForFieldName('name')?.text ?? null;
      defaultNode = p.childForFieldName('value');
    } else if (p.type === 'typed_default_parameter') {
      name = p.childForFieldName('name')?.text ?? null;
      typeNode = p.childForFieldName('type');
      defaultNode = p.childForFieldName('value');
    } else if (p.type === 'list_splat_pattern') {
      name = `*${p.namedChild(0)?.text ?? p.text.replace(/^\*/, '')}`;
    } else if (p.type === 'dictionary_splat_pattern') {
      name = `**${p.namedChild(0)?.text ?? p.text.replace(/^\*\*/, '')}`;
    }
    if (!name) continue;
    params.push(name);
    const bare = name.replace(/^\*+/, '');
    if (typeNode) {
      annotations.push({ param: bare, node: typeNode });
      const names = collectTypeNames(typeNode);
      if (names.length) paramTypes[bare] = names;
    }
    if (defaultNode) {
      defaults.push({ param: bare, node: defaultNode });
    }
  }
  return { params, paramTypes, defaults, kwDefaults, annotations };
}

function collectBindingTargetNames(node, out = new Set()) {
  if (!node) return out;
  if (node.type === 'identifier') {
    out.add(node.text);
    return out;
  }
  if (
    node.type === 'tuple' || node.type === 'list' ||
    node.type === 'tuple_pattern' || node.type === 'list_pattern' ||
    node.type === 'pattern_list' || node.type === 'list_splat_pattern' ||
    node.type === 'dictionary_splat_pattern' || node.type === 'as_pattern_target'
  ) {
    for (let i = 0; i < node.namedChildCount; i++) collectBindingTargetNames(node.namedChild(i), out);
  }
  return out;
}

function extractUrlPattern(callNode, method) {
  const out = { method, line: callNode.startPosition.row + 1 };
  const { pos, kw } = splitCallArgs(callNode.childForFieldName('arguments'));
  const kwMap = Object.fromEntries(kw.map((k) => [k.arg, k.value]));
  const routeNode = pos[0] ?? kwMap.route ?? kwMap.regex ?? null;

  const routeLiteral = (n) => {
    if (!n) return null;
    const s = unwrapStringNode(n);
    if (s !== null) return s;
    if (n.type === 'call') {
      const fn = dottedPath(n.childForFieldName('function')) ?? '';
      const leaf = fn.split('.').at(-1);
      if (['_', 'gettext', 'gettext_lazy', 'pgettext', 'pgettext_lazy'].includes(leaf)) {
        const inner = splitCallArgs(n.childForFieldName('arguments')).pos;
        if (inner.length) {
          const arg = leaf.startsWith('p') && inner.length > 1 ? inner[1] : inner[0];
          return unwrapStringNode(arg);
        }
      }
    }
    return null;
  };

  const routeValue = routeLiteral(routeNode);
  if (routeValue !== null) out.route = routeValue.slice(0, 512);

  const viewNode = pos[1] ?? kwMap.view ?? null;
  if (viewNode) {
    if (viewNode.type === 'call') {
      const vp = dottedPath(viewNode.childForFieldName('function'));
      if (vp && (vp === 'include' || vp.endsWith('.include'))) {
        const inc = splitCallArgs(viewNode.childForFieldName('arguments'));
        const incKw = Object.fromEntries(inc.kw.map((k) => [k.arg, k.value]));
        const incArg = inc.pos[0] ?? incKw.arg ?? null;
        let incTarget = null;
        const incStr = unwrapStringNode(incArg);
        if (incStr !== null) {
          incTarget = incStr.slice(0, 512);
        } else if (incArg && (incArg.type === 'tuple' || incArg.type === 'list') && incArg.namedChildCount) {
          const first = incArg.namedChild(0);
          const firstStr = unwrapStringNode(first);
          incTarget = firstStr !== null ? firstStr.slice(0, 512) : dottedPath(first);
          const srcList = (first?.type === 'tuple' || first?.type === 'list') ? first : incArg;
          const children = [];
          for (let i = 0; i < srcList.namedChildCount && i < 200; i++) {
            const child = srcList.namedChild(i);
            if (child.type === 'call') {
              const cn = dottedPath(child.childForFieldName('function')) ?? '';
              const cm = cn.split('.').at(-1);
              if (cm === 'path' || cm === 're_path' || cm === 'url') {
                children.push(extractUrlPattern(child, cm));
              }
            }
          }
          if (children.length) out.includePatterns = children;
        } else if (incArg?.type === 'list_splat') {
          incTarget = dottedPath(incArg.namedChild(0));
        } else if (incArg) {
          incTarget = dottedPath(incArg);
        }
        if (incTarget !== null) out.include = incTarget;
        else if (incArg && (incArg.type === 'tuple' || incArg.type === 'list')) out.includeInline = true;
        const nsStr = unwrapStringNode(incKw.namespace);
        if (nsStr !== null) out.namespace = nsStr.slice(0, 256);
      } else {
        const findViewExpr = (n) => {
          if (!n) return null;
          if (n.type === 'lambda') {
            return { viewLambda: [n.startPosition.row + 1, n.startPosition.column, n.endPosition.row + 1] };
          }
          if (n.type === 'call') {
            const fnNode = n.childForFieldName('function');
            const cp = dottedPath(fnNode);
            if (cp && cp.endsWith('.as_view')) {
              return { view: cp, viewClass: cp.slice(0, -'.as_view'.length) };
            }
            const outer = fnNode?.type === 'call' ? fnNode.childForFieldName('function') : fnNode;
            const wrapper = dottedPath(outer);
            const { pos: args } = splitCallArgs(n.childForFieldName('arguments'));
            if (wrapper && args.length) {
              const inner = findViewExpr(args[0]);
              if (inner) {
                if (WRAPPER_UNWRAP_NAMES.has(wrapper.split('.').at(-1))) return inner;
                return { ...inner, wrapper };
              }
            }
            if (cp) return { view: cp, constructed: true };
            return null;
          }
          const cp = dottedPath(n);
          return cp ? { view: cp } : null;
        };
        const resolvedView = findViewExpr(viewNode);
        if (resolvedView) Object.assign(out, resolvedView);
      }
    } else if (viewNode.type === 'lambda') {
      out.viewLambda = [viewNode.startPosition.row + 1, viewNode.startPosition.column, viewNode.endPosition.row + 1];
    } else if ((viewNode.type === 'tuple' || viewNode.type === 'list') && viewNode.namedChildCount) {
      const first = viewNode.namedChild(0);
      const mountPath = first.type === 'call'
        ? dottedPath(first.childForFieldName('function'))
        : dottedPath(first);
      if (mountPath && mountPath.endsWith('.get_urls')) out.mount = mountPath;
    } else {
      const vp = dottedPath(viewNode);
      if (vp) out.view = vp;
    }
  }
  const nameStr = unwrapStringNode(kwMap.name);
  if (nameStr !== null) out.name = nameStr.slice(0, 256);
  return out;
}

function collectUrlpatternsAssignment(stmtLine, valueNode, isAug = false) {
  const entry = { target: 'urlpatterns', line: stmtLine };
  if (isAug) entry.op = '+=';
  if (valueNode?.type === 'call') {
    const cn = dottedPath(valueNode.childForFieldName('function'));
    if (cn) entry.callName = cn;
  }
  const patterns = [];
  const extraArgs = [];
  const visitUrlExpr = (n) => {
    if (!n) return;
    if (n.type === 'call') {
      const cp = dottedPath(n.childForFieldName('function')) ?? '';
      const leaf = cp.split('.').at(-1);
      if (leaf === 'path' || leaf === 're_path' || leaf === 'url') {
        patterns.push(extractUrlPattern(n, leaf));
        return;
      }
      if (leaf === 'include') return;
      for (let i = 0; i < n.namedChildCount; i++) visitUrlExpr(n.namedChild(i));
      return;
    }
    if (n.type === 'list' || n.type === 'tuple' || n.type === 'parenthesized_expression') {
      for (let i = 0; i < n.namedChildCount; i++) visitUrlExpr(n.namedChild(i));
      return;
    }
    if (n.type === 'binary_operator' && n.childForFieldName('operator')?.text === '+') {
      visitUrlExpr(n.childForFieldName('left'));
      visitUrlExpr(n.childForFieldName('right'));
      return;
    }
    const dp = dottedPath(n);
    if (dp) extraArgs.push(dp);
  };
  visitUrlExpr(valueNode);
  if (extraArgs.length) entry.args = extraArgs.slice(0, 24);
  if (patterns.length) entry.patterns = patterns.slice(0, 200);
  return entry;
}

function parseImportStatement(node, scope) {
  const line = node.startPosition.row + 1;
  const names = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (ch.type === 'aliased_import') {
      const modName = ch.childForFieldName('name')?.text;
      const alias = ch.childForFieldName('alias')?.text;
      if (modName) names.push({ name: modName, ...(alias ? { asname: alias } : {}) });
    } else if (ch.type === 'dotted_name' || ch.type === 'identifier') {
      names.push({ name: ch.text });
    }
  }
  return names.map((n) => ({
    kind: 'import',
    module: n.name,
    level: 0,
    names: [n],
    line,
    scope,
  }));
}

function parseImportFromStatement(node, scope) {
  const line = node.startPosition.row + 1;
  const modNode = node.childForFieldName('module_name');
  let level = 0;
  let mod = '';
  if (modNode?.type === 'relative_import') {
    for (let i = 0; i < modNode.namedChildCount; i++) {
      const ch = modNode.namedChild(i);
      if (ch.type === 'import_prefix') level = ch.text.length;
      else if (ch.type === 'dotted_name' || ch.type === 'identifier') mod = ch.text;
    }
  } else if (modNode) {
    mod = modNode.text;
  }

  const names = [];
  const nameFields = node.childrenForFieldName('name');
  for (const ch of nameFields) {
    if (ch.type === 'aliased_import') {
      const sym = ch.childForFieldName('name')?.text;
      const alias = ch.childForFieldName('alias')?.text;
      if (sym) names.push({ name: sym, ...(alias ? { asname: alias } : {}) });
    } else if (ch.type === 'dotted_name' || ch.type === 'identifier') {
      names.push({ name: ch.text });
    }
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    if (node.namedChild(i).type === 'wildcard_import') {
      names.push({ name: '*' });
    }
  }
  return {
    kind: 'from',
    module: mod,
    level,
    names,
    line,
    scope,
  };
}

function collectModuleAssignments(blockOrModule, out, sourceText) {
  if (!blockOrModule) return;
  for (let i = 0; i < blockOrModule.namedChildCount; i++) {
    if (out.length >= MAX_META_ASSIGNMENTS_PER_FILE) return;
    let stmt = blockOrModule.namedChild(i);
    if (stmt.type === 'expression_statement' && stmt.namedChildCount) stmt = stmt.namedChild(0);

    if (stmt.type === 'assignment') {
      const left = stmt.childForFieldName('left');
      const right = stmt.childForFieldName('right');
      const line = stmt.startPosition.row + 1;
      if (left?.type === 'identifier' && right) {
        if (left.text === 'urlpatterns') {
          out.push(collectUrlpatternsAssignment(line, right, false));
        } else if (right.type === 'call') {
          const cn = dottedPath(right.childForFieldName('function'));
          if (cn) out.push(callAssignment(left.text, cn, line, right));
        } else {
          const deps = dependencyExpressions(right);
          if (deps.length) out.push({ target: left.text, line, dependencies: deps });
        }
      }
    } else if (stmt.type === 'augmented_assignment') {
      const left = stmt.childForFieldName('left');
      const op = stmt.childForFieldName('operator')?.text;
      const right = stmt.childForFieldName('right');
      if (left?.type === 'identifier' && left.text === 'urlpatterns' && op === '+=' && right) {
        out.push(collectUrlpatternsAssignment(stmt.startPosition.row + 1, right, true));
      }
    } else if (stmt.type === 'if_statement' || stmt.type === 'try_statement' || stmt.type === 'with_statement') {
      for (let j = 0; j < stmt.namedChildCount; j++) {
        const sub = stmt.namedChild(j);
        if (sub.type === 'block') collectModuleAssignments(sub, out, sourceText);
        else if (sub.type === 'else_clause' || sub.type === 'finally_clause' || sub.type === 'elif_clause' || sub.type === 'except_clause') {
          const blk = sub.childForFieldName('body') ?? sub.namedChildren?.find((c) => c.type === 'block');
          if (blk) collectModuleAssignments(blk, out, sourceText);
        }
      }
    }
  }
}

function collectCallableAliases(rootNode) {
  const imports = new Map();
  for (let i = 0; i < rootNode.namedChildCount; i++) {
    const stmt = rootNode.namedChild(i);
    if (stmt.type === 'import_from_statement') {
      const parsed = parseImportFromStatement(stmt, '');
      if (parsed.module && !parsed.level) {
        for (const n of parsed.names) imports.set(n.asname ?? n.name, `${parsed.module}.${n.name}`);
      }
    } else if (stmt.type === 'import_statement') {
      for (const parsed of parseImportStatement(stmt, '')) {
        for (const n of parsed.names) imports.set(n.asname ?? n.name, n.name);
      }
    }
  }

  const unwrap = (val, depth = 0) => {
    if (!val || depth > 8) return null;
    if (val.type !== 'call') return dottedPath(val);
    const { pos } = splitCallArgs(val.childForFieldName('arguments'));
    if (!pos.length) return null;
    const fn = val.childForFieldName('function');
    const callee = fn?.type === 'call' ? fn.childForFieldName('function') : fn;
    const name = dottedPath(callee);
    if (!name) return null;
    const dot = name.indexOf('.');
    const head = dot >= 0 ? name.slice(0, dot) : name;
    const tail = dot >= 0 ? name.slice(dot + 1) : '';
    const source = (imports.get(head) ?? '') + (tail ? `.${tail}` : '');
    if (PARTIAL_WRAPPERS.has(source)) return unwrap(pos[0], depth + 1);
    return null;
  };

  const bindings = {};
  for (let i = 0; i < rootNode.namedChildCount; i++) {
    let stmt = rootNode.namedChild(i);
    if (stmt.type === 'expression_statement' && stmt.namedChildCount) stmt = stmt.namedChild(0);
    if (stmt.type !== 'assignment') continue;
    const left = stmt.childForFieldName('left');
    const right = stmt.childForFieldName('right');
    if (left?.type !== 'identifier' || !right) continue;
    const alias = unwrap(right);
    if (alias) bindings[left.text] = alias;
    else delete bindings[left.text];
  }
  return bindings;
}

/**
 * Single-pass Tree-sitter Python structural fact & `_pythonMeta`-compatible extractor.
 * Requires zero Python runtime execution.
 */
export function extractPythonStructural(file, source, rootNode) {
  const idCounts = new Map();
  const declId = (kind, qualified) => {
    const base = `${kind}:${file}:${qualified}`;
    const count = idCounts.get(base) ?? 0;
    idCounts.set(base, count + 1);
    return count === 0 ? base : `${base}#${count + 1}`;
  };

  const fileId = `file:${file}`;
  const functions = [];
  const classes = [];
  const imports = [];
  const calls = [];
  const metaCalls = [];
  const memberCalls = [];
  const attributeAssignments = [];
  const varAssignments = [];
  const scopedAssignments = [];
  const flaskAliases = [];
  const flaskLiterals = new Map();
  const decoratorRoutes = [];

  const scope = [];
  const classStack = [];
  const ownerStack = [fileId];
  const classMetaStack = [];
  const reboundStack = [new Set()];
  const fnMetaById = new Map();

  const currentRebound = () => reboundStack[reboundStack.length - 1];

  const isUrlpatternsTarget = (assignNode) => {
    const left = assignNode.childForFieldName('left');
    return left?.type === 'identifier' && left.text === 'urlpatterns';
  };

  const handlerInfo = (node) => {
    if (!node) return {};
    if (node.type === 'lambda') {
      return { viewLambda: [node.startPosition.row + 1, node.startPosition.column, node.endPosition.row + 1] };
    }
    if (node.type === 'call') {
      const fn = dottedPath(node.childForFieldName('function'));
      return fn ? { handlerExpr: fn, constructed: true } : {};
    }
    const expr = dottedPath(node);
    return expr ? { handlerExpr: expr } : {};
  };

  const apiRouteEntry = (inner, outer, handler, ownerId, synthesized = false) => {
    const { pos, kw } = splitCallArgs(inner.childForFieldName('arguments'));
    const kwMap = Object.fromEntries(kw.map((k) => [k.arg, k.value]));
    const routeNode = pos[0] ?? kwMap.route ?? kwMap.path ?? null;
    const method = (dottedPath(inner.childForFieldName('function')) ?? '').split('.').at(-1)?.toLowerCase() ?? '';
    const entry = {
      scopeId: ownerId,
      line: outer.startPosition.row + 1,
      method: method.startsWith('websocket') ? 'websocket' : 'add_api_route',
    };
    if (synthesized) entry.routeMethod = method;
    if (scope.length) entry.scope = scope.join('.');
    const receiver = exprPath(inner.childForFieldName('function'));
    if (receiver && receiver.length > 1) entry.receiver = receiver.slice(0, -1).join('.');
    const routeStr = unwrapStringNode(routeNode);
    if (routeStr !== null) entry.route = routeStr.slice(0, 512);
    Object.assign(entry, handlerInfo(handler));
    const kwargs = callKwargs(kw);
    if (Object.keys(kwargs).length) entry.kwargs = kwargs;
    return entry;
  };

  const recordMetaCall = (callNode, ownerId, callee, force = false, tag = null) => {
    if (metaCalls.length >= MAX_META_CALLS_PER_FILE || !callee?.length) return;
    const method = callee[callee.length - 1];
    if (!force && !FRAMEWORK_CALL_NAMES.has(method)) return;
    const { pos, kw } = splitCallArgs(callNode.childForFieldName('arguments'));
    const kwMap = Object.fromEntries(kw.map((k) => [k.arg, k.value]));

    if (method === 'add_api_route') {
      const handler = pos[1] ?? kwMap.endpoint ?? kwMap.handler ?? kwMap.route ?? null;
      const entry = apiRouteEntry(callNode, callNode, handler, ownerId);
      if (tag) Object.assign(entry, tag);
      metaCalls.push(entry);
      return;
    }

    const entry = { scopeId: ownerId, method, line: callNode.startPosition.row + 1 };
    if (scope.length) entry.scope = scope.join('.');
    if (callee.length > 1) entry.receiver = callee.slice(0, -1).join('.');
    let args = pos.slice(0, 12).map((a) => extractValue(a));
    if (method === 'add_url_rule') {
      const view = pos[2] ?? kwMap.view_func ?? null;
      if (view && view.type !== 'none') entry.hasView = true;
      if (view?.type === 'lambda') {
        entry.viewLambda = [view.startPosition.row + 1, view.startPosition.column, view.endPosition.row + 1];
      } else if (view?.type === 'call') {
        const vp = dottedPath(view.childForFieldName('function')) ?? '';
        if (vp.endsWith('.as_view')) entry.viewClass = vp.slice(0, -'.as_view'.length);
      }
      if (!args.length && kwMap.rule) args = [extractValue(kwMap.rule)];
      if (args.length && pos[0]?.type === 'identifier') {
        const key = `${ownerId}\0${pos[0].text}`;
        args[0] = flaskLiterals.get(key) ?? null;
      }
    } else {
      args = args.filter((v) => v !== null && v !== undefined);
    }
    if (args.length) entry.args = args;
    const kwargs = callKwargs(kw);
    if (Object.keys(kwargs).length) entry.kwargs = kwargs;

    if (method === 'path' || method === 're_path' || method === 'url') {
      const pat = extractUrlPattern(callNode, method);
      for (const k of ['route', 'view', 'viewClass', 'include', 'namespace', 'name']) {
        if (pat[k] !== undefined) entry[k] = pat[k];
      }
    }
    if (method === 'Depends' || method === 'Security') {
      const depArg = pos[0] ?? kwMap.dependency ?? kwMap.func ?? null;
      if (depArg?.type === 'lambda') {
        entry.viewLambda = [depArg.startPosition.row + 1, depArg.startPosition.column, depArg.endPosition.row + 1];
        entry.lambdaName = lambdaSummary(depArg);
        const lc = lambdaCalls(depArg);
        if (lc.length) entry.lambdaCalls = lc;
      } else if (depArg?.type === 'call') {
        const factory = dottedPath(depArg.childForFieldName('function'));
        if (factory) entry.factoryCall = factory;
        const innerArgs = splitCallArgs(depArg.childForFieldName('arguments')).pos;
        const innerLam = innerArgs.find((a) => a.type === 'lambda');
        if (innerLam) {
          entry.viewLambda = [innerLam.startPosition.row + 1, innerLam.startPosition.column, innerLam.endPosition.row + 1];
          entry.lambdaName = lambdaSummary(innerLam);
          const lc = lambdaCalls(innerLam);
          if (lc.length) entry.lambdaCalls = lc;
        }
      }
    }
    if (tag) Object.assign(entry, tag);
    metaCalls.push(entry);
  };

  const recordMemberCall = (callNode, ownerId) => {
    if (memberCalls.length >= MAX_MEMBER_CALLS_PER_FILE) return;
    const fnNode = callNode.childForFieldName('function');
    const chain = valueChain(fnNode);
    if (chain && chain.length >= 2) {
      const tail = chain[chain.length - 1];
      if (chain[0] === 'self' && (tail.startsWith('assert') || tail === 'subTest' || tail === 'skipTest' || tail === 'fail')) {
        return;
      }
      const entry = {
        scopeId: ownerId,
        scope: scope.join('.'),
        line: callNode.startPosition.row + 1,
        chain,
        args: callArgs(callNode),
      };
      const kwargs = callKwargs(splitCallArgs(callNode.childForFieldName('arguments')).kw);
      if (Object.keys(kwargs).length) entry.kwargs = kwargs;
      memberCalls.push(entry);
      return;
    }
    if (fnNode?.type === 'attribute') {
      let cur = fnNode.childForFieldName('object');
      const attr = fnNode.childForFieldName('attribute')?.text;
      if (!attr) return;
      const hops = [];
      while (cur && hops.length < 5) {
        if (cur.type === 'call' && cur.childForFieldName('function')?.type === 'attribute') {
          const cf = cur.childForFieldName('function');
          const hop = { attr: cf.childForFieldName('attribute')?.text, args: callArgs(cur) };
          const hkw = callKwargs(splitCallArgs(cur.childForFieldName('arguments')).kw);
          if (Object.keys(hkw).length) hop.kwargs = hkw;
          hops.push(hop);
          cur = cf.childForFieldName('object');
          continue;
        }
        if (hops.length && cur.type === 'attribute') {
          hops.push({ prop: cur.childForFieldName('attribute')?.text });
          cur = cur.childForFieldName('object');
          continue;
        }
        if (hops.length && cur.type === 'subscript') {
          const k = unwrapStringNode(cur.childForFieldName('subscript'));
          hops.push({ subscript: k && keepText(k) ? k : '?' });
          cur = cur.childForFieldName('value');
          continue;
        }
        break;
      }
      const baseChain = hops.length ? valueChain(cur) : null;
      if (hops.length && baseChain) {
        hops.reverse();
        const entry = {
          scopeId: ownerId,
          scope: scope.join('.'),
          line: callNode.startPosition.row + 1,
          chain: [...baseChain, attr],
          baseChain,
          receiverCalls: hops,
          attr,
          args: callArgs(callNode),
        };
        const kwargs = callKwargs(splitCallArgs(callNode.childForFieldName('arguments')).kw);
        if (Object.keys(kwargs).length) entry.kwargs = kwargs;
        memberCalls.push(entry);
      }
    }
  };

  const assignedValue = (valNode) => {
    if (!valNode) return { kind: 'other', chain: null };
    let awaited = false;
    let node = valNode;
    if (node.type === 'await') {
      awaited = true;
      node = node.namedChild(0);
    }
    if (!node) return { kind: 'await', chain: null };
    if (node.type === 'lambda') {
      return { kind: 'other', chain: null, lambda: [node.startPosition.row + 1, node.startPosition.column, node.endPosition.row + 1] };
    }
    if (node.type === 'call') {
      const info = { kind: awaited ? 'await' : 'call', chain: valueChain(node.childForFieldName('function')) };
      const args = callArgs(node);
      if (args.length) info.args = args;
      const kwargs = callKwargs(splitCallArgs(node.childForFieldName('arguments')).kw);
      if (Object.keys(kwargs).length) info.kwargs = kwargs;
      return info;
    }
    const chain = valueChain(node);
    if (!chain) return { kind: awaited ? 'await' : 'other', chain: null };
    const kind = chain.some((x) => x.startsWith('['))
      ? 'subscript'
      : chain.length > 1
        ? 'attribute'
        : 'name';
    return { kind: awaited ? 'await' : kind, chain };
  };

  const recordAttributeAssignments = (line, targetNode, valNode, curScopeStr, ownerId) => {
    if (!targetNode) return;
    if (targetNode.type === 'identifier') {
      if (varAssignments.length < MAX_ATTRIBUTE_ASSIGNMENTS_PER_FILE) {
        const assigned = assignedValue(valNode);
        if (['subscript', 'call', 'await', 'attribute', 'name'].includes(assigned.kind)) {
          varAssignments.push({
            scope: curScopeStr,
            scopeId: ownerId,
            line,
            target: targetNode.text,
            value: assigned,
          });
        }
      }
      return;
    }
    const chain = valueChain(targetNode, 0, false);
    if (!chain || chain.length < 2 || attributeAssignments.length >= MAX_ATTRIBUTE_ASSIGNMENTS_PER_FILE) return;
    const parts = [];
    for (const part of chain) {
      if (part.startsWith('[') && parts.length) parts[parts.length - 1] += part;
      else parts.push(part);
    }
    const assigned = assignedValue(valNode);
    attributeAssignments.push({
      scope: curScopeStr,
      scopeId: ownerId,
      line,
      target: parts.join('.'),
      targetChain: chain,
      value: assigned,
    });
  };

  const scanMetaExpr = (expr, ownerId, tag = null) => {
    if (!expr || metaCalls.length >= MAX_META_CALLS_PER_FILE) return;
    if (expr.type === 'call') {
      const callee = exprPath(expr.childForFieldName('function'));
      recordMetaCall(expr, ownerId, callee, false, tag);
      recordMemberCall(expr, ownerId);
    }
    for (let i = 0; i < expr.namedChildCount; i++) {
      scanMetaExpr(expr.namedChild(i), ownerId, tag);
    }
  };

  const visit = (node, decorators = [], inUrlpatterns = false) => {
    if (!node) return;

    if (node.type === 'decorated_definition') {
      const decNodes = [];
      let defNode = null;
      for (let i = 0; i < node.namedChildCount; i++) {
        const ch = node.namedChild(i);
        if (ch.type === 'decorator') decNodes.push(ch);
        else if (ch.type === 'function_definition' || ch.type === 'class_definition') defNode = ch;
      }
      if (defNode) visit(defNode, decNodes, inUrlpatterns);
      return;
    }

    if (node.type === 'import_statement') {
      const parsed = parseImportStatement(node, scope.join('.'));
      imports.push(...parsed);
      return;
    }
    if (node.type === 'import_from_statement') {
      imports.push(parseImportFromStatement(node, scope.join('.')));
      return;
    }

    if (node.type === 'function_definition') {
      const nameNode = node.childForFieldName('name');
      const name = nameNode?.text;
      if (!name) return;
      const curScope = scope.join('.');
      const q = [...scope, name].join('.');
      const fnId = declId('function', q);
      const line = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const isAsync = node.text.startsWith('async');
      const decs = decorators.map(extractDecorator).filter(Boolean);
      const { params, paramTypes, defaults, annotations } = extractParams(node.childForFieldName('parameters'));
      const retNode = node.childForFieldName('return_type');
      const returnType = retNode ? typeExpr(retNode) : null;
      const returnTypes = retNode ? collectTypeNames(retNode) : [];
      const className = classStack.length ? classStack[classStack.length - 1] : null;
      const isStatic = decs.some((d) => d.name === 'staticmethod' || d.name.endsWith('.staticmethod'));
      const receiver = className && !scope.slice(classStack.length > 0 ? 1 : 0).length && !isStatic
        ? params[0]?.replace(/^\*+/, '') ?? null
        : (classMetaStack.length && !isStatic && params[0] ? params[0].replace(/^\*+/, '') : null);

      const fnEntry = { id: fnId, name, line, endLine };
      if (curScope) fnEntry.scope = curScope;
      if (isAsync) fnEntry.isAsync = true;
      if (decs.length) fnEntry.decorators = decs;
      if (params.length) fnEntry.params = params;
      if (Object.keys(paramTypes).length) fnEntry.paramTypes = paramTypes;
      if (returnType) fnEntry.returnType = returnType;
      if (returnTypes.length) fnEntry.returnTypes = returnTypes;
      // Qualified enclosing class path: same-named classes in different scopes
      // must not share a method table (curScope is the class's qualified name).
      if (className && scope[scope.length - 1] === className) fnEntry.className = curScope;
      if (receiver) fnEntry.receiver = receiver;
      fnEntry.localBindings = new Map();
      fnEntry.reboundNames = new Set();
      functions.push(fnEntry);
      fnMetaById.set(fnId, fnEntry);

      if (classMetaStack.length && scope[scope.length - 1] === classStack[classStack.length - 1]) {
        const mEntry = { id: fnId, name, line };
        if (decs.length) mEntry.decorators = decs;
        classMetaStack[classMetaStack.length - 1].methods.push(mEntry);
      }

      // Mark enclosing scope rebound with function name
      currentRebound().add(name);

      scope.push(name);
      ownerStack.push(fnId);
      const fnRebound = new Set();
      for (const p of params) {
        const bare = p.replace(/^\*+/, '');
        if (bare !== receiver) fnRebound.add(bare);
      }
      reboundStack.push(fnRebound);

      for (const dec of decorators) {
        const expr = dec.namedChild(0);
        const fnExpr = expr?.type === 'call' ? expr.childForFieldName('function') : expr;
        const dpath = exprPath(fnExpr);
        if (dpath && ['get', 'post', 'put', 'delete', 'patch', 'route', 'api_route'].includes(dpath[dpath.length - 1])) {
          decoratorRoutes.push({ fnId, line, decorator: dpath[dpath.length - 1] });
        }
        scanMetaExpr(dec, fnId, { slot: 'decorator', decorator: dpath?.at(-1) ?? null });
      }
      for (const d of defaults) {
        scanMetaExpr(d.node, fnId, { slot: 'default', param: d.param });
      }
      for (const a of annotations) {
        scanMetaExpr(a.node, fnId, { slot: 'annotated', param: a.param });
      }
      if (retNode) scanMetaExpr(retNode, fnId, { slot: 'return' });

      const body = node.childForFieldName('body');
      if (body) visit(body, [], false);

      reboundStack.pop();
      ownerStack.pop();
      scope.pop();
      return;
    }

    if (node.type === 'class_definition') {
      const nameNode = node.childForFieldName('name');
      const name = nameNode?.text;
      if (!name) return;
      const curScope = scope.join('.');
      const q = [...scope, name].join('.');
      const clsId = declId('class', q);
      const line = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const decs = decorators.map(extractDecorator).filter(Boolean);
      const bases = [];
      const supNode = node.childForFieldName('superclasses');
      if (supNode) {
        for (let i = 0; i < supNode.namedChildCount; i++) {
          const b = supNode.namedChild(i);
          if (b.type === 'keyword_argument') continue;
          const te = typeExpr(b);
          if (te) bases.push(te);
        }
      }
      const clsEntry = { id: clsId, name, line, endLine };
      if (curScope) clsEntry.scope = curScope;
      if (bases.length) clsEntry.bases = bases;
      if (decs.length) clsEntry.decorators = decs;
      clsEntry.methods = [];
      classes.push(clsEntry);

      currentRebound().add(name);
      for (const dec of decorators) scanMetaExpr(dec, clsId);

      classStack.push(name);
      scope.push(name);
      ownerStack.push(clsId);
      classMetaStack.push(clsEntry);
      const clsRebound = new Set();
      reboundStack.push(clsRebound);

      const body = node.childForFieldName('body');
      if (body) visit(body, [], false);

      reboundStack.pop();
      classMetaStack.pop();
      ownerStack.pop();
      scope.pop();
      classStack.pop();
      return;
    }

    if (node.type === 'call') {
      const fnNode = node.childForFieldName('function');
      const callee = exprPath(fnNode);
      const owner = ownerStack[ownerStack.length - 1];
      const curScope = scope.join('.');
      if (callee) {
        calls.push({
          file,
          from: owner,
          callee,
          line: node.startPosition.row + 1,
          name: callee[callee.length - 1],
          className: classStack.length ? classStack[classStack.length - 1] : null,
          scope: curScope,
        });
        recordMetaCall(node, owner, callee, inUrlpatterns);
      } else if (fnNode?.type === 'call') {
        const innerCallee = exprPath(fnNode.childForFieldName('function'));
        const { pos: innerArgs } = splitCallArgs(fnNode.childForFieldName('arguments'));
        const { pos: outerArgs } = splitCallArgs(node.childForFieldName('arguments'));
        const routeStr = unwrapStringNode(innerArgs[0]);
        if (
          innerCallee &&
          ROUTE_CALL_NAMES.has(innerCallee[innerCallee.length - 1].toLowerCase()) &&
          outerArgs.length &&
          routeStr !== null &&
          routeStr.startsWith('/') &&
          metaCalls.length < MAX_META_CALLS_PER_FILE
        ) {
          metaCalls.push(apiRouteEntry(fnNode, node, outerArgs[0], owner, true));
        }
      }
      recordMemberCall(node, owner);
    }

    if (node.type === 'assignment') {
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      const owner = ownerStack[ownerStack.length - 1];
      const curScope = scope.join('.');
      const line = node.startPosition.row + 1;
      // Track local rebinding & constructor bindings
      collectBindingTargetNames(left, currentRebound());
      if (left && right) {
        const targetList = left.type === 'pattern_list' ? left.namedChildren : [left];
        for (const t of targetList) {
          recordAttributeAssignments(line, t, right, curScope, owner);
          if (t.type === 'identifier') {
            const key = `${owner}\0${t.text}`;
            const strVal = unwrapStringNode(right);
            if (strVal !== null) flaskLiterals.set(key, strVal.slice(0, 512));
            else flaskLiterals.delete(key);

            if (right.type === 'call') {
              const cn = dottedPath(right.childForFieldName('function'));
              if (cn && cn.endsWith('.as_view')) {
                flaskAliases.push({ target: t.text, expr: cn.slice(0, -'.as_view'.length), scope: curScope, line });
              } else if (curScope && cn && /^[A-Z]/.test(cn.split('.').at(-1) ?? '') && scopedAssignments.length < MAX_META_ASSIGNMENTS_PER_FILE) {
                scopedAssignments.push({ ...callAssignment(t.text, cn, line, right), scope: curScope, scopeId: owner });
              }
              const ownerFn = fnMetaById.get(owner);
              if (ownerFn && cn) {
                ownerFn.localBindings.set(t.text, cn);
              }
            }
          } else if (t.type === 'attribute') {
            const attrName = t.childForFieldName('attribute')?.text;
            const targetName = dottedPath(t);
            if (attrName === 'view_class' && targetName && right) {
              const valueName = dottedPath(right);
              if (valueName) flaskAliases.push({ target: targetName, expr: valueName, scope: curScope, line });
            }
          }
        }
      }
    }

    if (node.type === 'augmented_assignment' || node.type === 'for_statement' || node.type === 'for_in_clause') {
      const left = node.childForFieldName('left');
      if (left) collectBindingTargetNames(left, currentRebound());
    }
    if (node.type === 'as_pattern') {
      collectBindingTargetNames(node.childForFieldName('alias'), currentRebound());
    }
    if (node.type === 'named_expression') {
      const nm = node.childForFieldName('name');
      if (nm?.type === 'identifier') currentRebound().add(nm.text);
    }

    const childUrlpatterns = inUrlpatterns || (node.type === 'assignment' && isUrlpatternsTarget(node)) ||
      (node.type === 'augmented_assignment' && isUrlpatternsTarget(node));
    for (let i = 0; i < node.namedChildCount; i++) {
      visit(node.namedChild(i), [], childUrlpatterns);
    }
  };

  visit(rootNode, [], false);

  const assignments = [];
  collectModuleAssignments(rootNode, assignments, source);
  const callableAliases = collectCallableAliases(rootNode);

  // Serialize Maps/Sets to plain objects/arrays for cache safety
  const serializedFunctions = functions.map((fn) => {
    const out = { ...fn };
    if (fn.localBindings?.size) out.localBindings = Object.fromEntries(fn.localBindings);
    else delete out.localBindings;
    if (fn.reboundNames?.size) out.reboundNames = [...fn.reboundNames];
    else delete out.reboundNames;
    return out;
  });

  return {
    functions: serializedFunctions,
    classes,
    imports,
    callableAliases,
    assignments,
    scopedAssignments,
    attributeAssignments,
    varAssignments,
    flaskAliases,
    metaCalls,
    memberCalls,
    calls,
    decoratorRoutes,
  };
}

/**
 * Pure-JS Tree-sitter Python resolver using Weavex's application-scoped `pythonImportModel`.
 * Replaces naive root-only structural `.py` imports and adds structural Python calls, routes,
 * constructor/inheritance method resolution, and compatible `graph._pythonMeta`.
 */
export function resolveStructuralPython(pyFiles, graph, appModel) {
  const paths = Object.keys(pyFiles ?? {}).filter((f) => f.endsWith('.py')).sort();
  if (!paths.length) return;

  const model = pythonImportModel(pyFiles, appModel);
  const rootsByFile = model.roots ?? {};
  const allows = model.allows ?? (() => true);
  const selfPackages = model.selfPackages ?? {};
  const sources = new Set(paths);
  const moduleDirSet = new Set();
  for (const p of paths) {
    let cur = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    while (cur) {
      moduleDirSet.add(cur);
      cur = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '';
    }
  }
  const moduleDirs = [...moduleDirSet].sort();

  const moduleFile = (base) => {
    // A package's __init__.py wins over a same-named module beside it (CPython FileFinder order).
    if (sources.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
    if (sources.has(`${base}.py`)) return `${base}.py`;
    return null;
  };
  const namespaceDir = (base) => {
    if (!base || sources.has(`${base}/__init__.py`)) return null;
    if (moduleDirSet.has(base)) return base;
    const prefix = `${base}/`;
    return moduleDirs.some((d) => d.startsWith(prefix)) ? base : null;
  };
  const memberModule = (pkgDir, name) => {
    if (!name || !/^[A-Za-z_]\w*$/.test(name)) return null;
    return moduleFile(pkgDir ? `${pkgDir}/${name}` : name);
  };
  const moduleTargets = (sourceFile, mod, base = null) => {
    let roots = base !== null ? [base] : (rootsByFile[sourceFile] ?? ['']);
    // src-layout self-package: an absolute import of the project's own package name
    // searches the declared source root first (mirrors the semantic helper plan).
    if (base === null && mod) {
      const sp = selfPackages[mod.split('.')[0]];
      if (sp) roots = [...new Set([...sp, ...roots])];
    }
    const out = [];
    for (const root of roots) {
      const joined = (root ? `${root}/` : '') + (mod ? mod.replace(/\./g, '/') : '');
      const target = mod
        ? (moduleFile(joined) ?? namespaceDir(joined))
        : (moduleFile(root) ?? namespaceDir(root));
      if (target && !out.includes(target)) out.push(target);
    }
    return out;
  };
  const relativeDir = (sourceFile, level) => {
    const slash = sourceFile.lastIndexOf('/');
    const parts = slash >= 0 ? sourceFile.slice(0, slash).split('/') : [];
    const keep = parts.length - level + 1;
    if (keep < 0) return null;
    return parts.slice(0, keep).join('/');
  };
  const resolveStatement = (sourceFile, mod, level) => {
    let targets;
    if (level) {
      const base = relativeDir(sourceFile, level);
      if (base === null) return { target: null, status: 'beyond-top-level', candidates: [] };
      targets = moduleTargets(sourceFile, mod, base);
    } else {
      targets = moduleTargets(sourceFile, mod);
    }
    const allowed = [];
    const blocked = [];
    for (const t of targets) {
      if (t.endsWith('.py') && !allows(sourceFile, t)) blocked.push(t);
      else allowed.push(t);
    }
    if (allowed.length === 1) return { target: allowed[0], status: 'ok', candidates: [] };
    if (!targets.length) return { target: null, status: 'not-found', candidates: [] };
    return {
      target: null,
      status: allowed.length ? 'ambiguous' : 'application-scope',
      candidates: allowed.length ? allowed : blocked,
    };
  };

  // Strip naive root-only .py import edges produced by standalone structural(), then emit scoped ones
  const edgeMap = new Map();
  for (const edge of graph.edges) {
    if (edge.label === 'imports' && edge.source.endsWith('.py')) continue;
    const key = pythonEdgeKey(edge);
    const existing = edgeMap.get(key);
    edgeMap.set(key, existing ? mergeEdge(existing, edge) : edge);
  }
  const addEdge = (edge) => {
    if (edge.label === 'imports' && edge.source === edge.target) return;
    const key = pythonEdgeKey(edge);
    const existing = edgeMap.get(key);
    edgeMap.set(key, existing ? mergeEdge(existing, edge) : edge);
  };

  graph.unresolved ??= [];
  const meta = Object.create(null);
  const facts = graph._fileFacts ?? {};

  // Build declaration lookup tables across all Python files
  const moduleSymbols = new Map(); // file -> Map<name, nodeId> (top-level funcs & classes)
  const scopedSymbols = new Map(); // `${file}\0${scope}` -> Map<name, nodeId>
  const classMethods = new Map(); // `${file}\0${qualifiedClassName}` -> Map<methodName, nodeId>
  const classInfoByFile = new Map(); // file -> Map<clsName, clsMeta>
  const importsByFile = new Map(); // file -> Map<localName, { targetFile, symbol, scope }>
  const classScopesByFile = new Map(); // file -> Set<qualified class scope> (class bodies)
  const fnScopesByFile = new Map(); // file -> Set<function body scope>
  const ambiguousFiles = new Map();

  for (const file of paths) {
    const py = facts[file]?.py;
    if (!py) continue;
    const modSyms = new Map();
    const clsMap = new Map();
    const classScopes = new Set();
    const fnScopes = new Set();

    for (const cls of py.classes ?? []) {
      if (!cls.scope && !modSyms.has(cls.name)) modSyms.set(cls.name, cls.id);
      if (!cls.scope) clsMap.set(cls.name, cls);
      const sKey = `${file}\0${cls.scope ?? ''}`;
      let sm = scopedSymbols.get(sKey);
      if (!sm) scopedSymbols.set(sKey, sm = new Map());
      if (!sm.has(cls.name)) sm.set(cls.name, cls.id);
      classScopes.add(cls.scope ? `${cls.scope}.${cls.name}` : cls.name);

      const mMap = new Map();
      for (const m of cls.methods ?? []) {
        if (!mMap.has(m.name)) mMap.set(m.name, m.id);
      }
      classMethods.set(`${file}\0${cls.scope ? `${cls.scope}.${cls.name}` : cls.name}`, mMap);
    }

    for (const fn of py.functions ?? []) {
      if (!fn.scope && !modSyms.has(fn.name)) modSyms.set(fn.name, fn.id);
      const sKey = `${file}\0${fn.scope ?? ''}`;
      let sm = scopedSymbols.get(sKey);
      if (!sm) scopedSymbols.set(sKey, sm = new Map());
      if (!sm.has(fn.name)) sm.set(fn.name, fn.id);
      fnScopes.add(fn.scope ? `${fn.scope}.${fn.name}` : fn.name);
    }

    moduleSymbols.set(file, modSyms);
    classInfoByFile.set(file, clsMap);
    classScopesByFile.set(file, classScopes);
    fnScopesByFile.set(file, fnScopes);
  }

  // Lexical scope prefixes to search from a call site. Python skips class scopes
  // when resolving names from inside a function body (methods see enclosing
  // FUNCTION scopes then module, never the class body); a class body itself keeps
  // its own scope and enclosing class scopes.
  const scopeChainPrefixes = (file, scopeStr) => {
    const parts = scopeStr ? scopeStr.split('.') : [];
    const classScopes = classScopesByFile.get(file);
    const inFunction = fnScopesByFile.get(file)?.has(scopeStr) ?? false;
    const prefixes = [];
    for (let i = parts.length; i >= 0; i--) {
      const prefix = parts.slice(0, i).join('.');
      if (inFunction && classScopes?.has(prefix)) continue;
      prefixes.push(prefix);
    }
    return prefixes;
  };

  // Pass 1: Resolve imports per file & construct compatible `_pythonMeta`
  for (const file of paths) {
    const py = facts[file]?.py;
    if (!py) continue;
    const fileImports = [];
    const bindings = []; // { scope, local, targetFile, symbol }

    for (const imp of py.imports ?? []) {
      if (imp.kind === 'import') {
        for (const item of imp.names ?? []) {
          const { target, status, candidates } = resolveStatement(file, item.name, 0);
          const entry = {
            kind: 'import',
            module: item.name,
            level: 0,
            names: [{ ...item }],
            line: imp.line,
          };
          if (target) {
            if (target !== file) {
              addEdge({ source: `file:${file}`, target: `file:${target}`, label: 'imports', provenance: 'EXTRACTED', file, line: imp.line });
            }
            const binding = { scope: imp.scope ?? '', local: item.asname ?? item.name.split('.')[0], targetFile: target, symbol: '*' };
            // `import pkg.mod` (no alias) binds the head package `pkg`, not the leaf;
            // `pkg.mod.fn` still resolves through the leaf via the dotted tail.
            if (!item.asname && item.name.includes('.')) {
              const headRes = resolveStatement(file, item.name.split('.')[0], 0);
              if (headRes.target) {
                binding.targetFile = headRes.target;
                binding.dottedModule = item.name;
                binding.leafTarget = target;
              }
            }
            bindings.push(binding);
            entry.resolvedFile = target;
          } else {
            const u = { file, line: imp.line, kind: 'import', name: item.name };
            if (status !== 'not-found') {
              u.reason = status;
              u.candidates = candidates;
            }
            if (status === 'ambiguous') {
              let set = ambiguousFiles.get(file);
              if (!set) ambiguousFiles.set(file, set = new Set());
              for (const c of candidates) set.add(c);
            }
            graph.unresolved.push(u);
          }
          fileImports.push(entry);
        }
      } else if (imp.kind === 'from') {
        let { target, status, candidates } = resolveStatement(file, imp.module ?? '', imp.level ?? 0);
        let packageDir = null;
        if (target && !target.endsWith('.py')) {
          packageDir = target;
          target = null;
        }
        const namesList = [];
        const resolvedMembers = [];
        if (target || packageDir) {
          const importedModules = [];
          for (const item of imp.names ?? []) {
            const nameObj = { name: item.name, ...(item.asname ? { asname: item.asname } : {}) };
            let member = null;
            if (item.name !== '*' && (packageDir || target?.endsWith('/__init__.py'))) {
              member = memberModule(packageDir ?? target.slice(0, -'/__init__.py'.length), item.name);
              if (member && !allows(file, member)) member = null;
            }
            if (member) {
              importedModules.push(member);
              bindings.push({ scope: imp.scope ?? '', local: item.asname ?? item.name, targetFile: member, symbol: '*' });
              nameObj.resolvedFile = member;
              resolvedMembers.push(member);
            } else if (target && item.name !== '*') {
              bindings.push({ scope: imp.scope ?? '', local: item.asname ?? item.name, targetFile: target, symbol: item.name });
            } else if (target && item.name === '*') {
              // Record wildcard import symbols conservatively only when defined in target module
              const targetSyms = moduleSymbols.get(target);
              if (targetSyms) {
                for (const [symName] of targetSyms) {
                  if (!symName.startsWith('_')) {
                    bindings.push({ scope: imp.scope ?? '', local: symName, targetFile: target, symbol: symName });
                  }
                }
              }
            }
            namesList.push(nameObj);
          }
          const targets = [...new Set(importedModules.length ? importedModules : [target].filter(Boolean))];
          for (const it of targets) {
            if (it && it !== file) {
              addEdge({ source: `file:${file}`, target: `file:${it}`, label: 'imports', provenance: 'EXTRACTED', file, line: imp.line });
            }
          }
          if (packageDir && !resolvedMembers.length) {
            graph.unresolved.push({
              file,
              line: imp.line,
              kind: 'import',
              name: '.'.repeat(imp.level ?? 0) + (imp.module ?? ''),
              reason: 'namespace-package',
              candidates: [],
            });
          }
        } else {
          const u = { file, line: imp.line, kind: 'import', name: '.'.repeat(imp.level ?? 0) + (imp.module ?? '') };
          if (status !== 'not-found') {
            u.reason = status;
            u.candidates = candidates;
          }
          if (status === 'ambiguous') {
            let set = ambiguousFiles.get(file);
            if (!set) ambiguousFiles.set(file, set = new Set());
            for (const c of candidates) set.add(c);
          }
          graph.unresolved.push(u);
          for (const item of imp.names ?? []) {
            namesList.push({ name: item.name, ...(item.asname ? { asname: item.asname } : {}) });
          }
        }
        const entry = { kind: 'from', module: imp.module ?? '', level: imp.level ?? 0, names: namesList, line: imp.line };
        if (resolvedMembers.length === 1 && namesList.length === 1) entry.resolvedFile = resolvedMembers[0];
        else if (target) entry.resolvedFile = target;
        fileImports.push(entry);
      }
    }
    importsByFile.set(file, bindings);

    // Strip internal-only structural helper fields before placing into `_pythonMeta`
    const metaFunctions = (py.functions ?? []).map(({ localBindings, reboundNames, ...rest }) => rest);
    const fileMeta = {};
    if (fileImports.length) fileMeta.imports = fileImports.sort((a, b) => a.line - b.line);
    if (py.callableAliases && Object.keys(py.callableAliases).length) fileMeta.callableAliases = py.callableAliases;
    if (py.classes?.length) fileMeta.classes = py.classes;
    if (metaFunctions.length) fileMeta.functions = metaFunctions;
    if (py.assignments?.length) fileMeta.assignments = py.assignments;
    if (py.metaCalls?.length) fileMeta.calls = py.metaCalls;
    if (py.memberCalls?.length) fileMeta.memberCalls = py.memberCalls;
    if (py.attributeAssignments?.length) fileMeta.attributeAssignments = py.attributeAssignments;
    if (py.varAssignments?.length) fileMeta.varAssignments = py.varAssignments;
    if (py.scopedAssignments?.length) fileMeta.scopedAssignments = py.scopedAssignments;
    if (py.flaskAliases?.length) fileMeta.flaskAliases = py.flaskAliases;
    if (Object.keys(fileMeta).length) meta[file] = fileMeta;

    // Emit structural `@app.get`/`@router.post` route edges immediately
    for (const r of py.decoratorRoutes ?? []) {
      addEdge({ source: `file:${file}`, target: r.fnId, label: 'routes', provenance: 'EXTRACTED', file, line: r.line });
    }
  }

  // Helper to resolve imports active at a given lexical scope (merging enclosing scopes up to module, fixing shadowing)
  const importBindingFor = (file, scopeStr, localName) => {
    const list = importsByFile.get(file);
    if (!list?.length) return null;
    for (const prefix of scopeChainPrefixes(file, scopeStr)) {
      for (let j = list.length - 1; j >= 0; j--) {
        if ((list[j].scope ?? '') === prefix && list[j].local === localName) return list[j];
      }
    }
    return null;
  };

  // Resolve a symbol or class through local defs + module imports + package __init__.py re-exports
  // allowImports=false keeps local declaration lookup but skips import bindings
  // (a parameter of the calling function shadows any import of the same name).
  const resolveSymbolRef = (file, parts, scopeStr = '', visited = new Set(), allowImports = true) => {
    if (!parts?.length || visited.size > 16) return null;
    const visitKey = `${file}\0${scopeStr}\0${parts.join('.')}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);

    const head = parts[0];
    if (parts.length === 1) {
      // 1. Check enclosing function scopes then module (class scopes are skipped
      //    from inside a function body, mirroring Python name resolution).
      for (const prefix of scopeChainPrefixes(file, scopeStr)) {
        const sKey = `${file}\0${prefix}`;
        const hit = scopedSymbols.get(sKey)?.get(head);
        if (hit) return { nodeId: hit, file, kind: hit.startsWith('class:') ? 'class' : 'function', name: prefix ? `${prefix}.${head}` : head, provenance: 'INFERRED' };
      }
    }

    // 2. Check active imports (direct or module-qualified)
    const imp = allowImports ? importBindingFor(file, scopeStr, head) : null;
    if (imp?.targetFile) {
      if (imp.symbol === '*') {
        if (parts.length === 1) {
          // Constructor/function imported as module itself? Usually attribute is next part
          return { file: imp.targetFile, kind: 'module' };
        }
        let rest = parts.slice(1);
        let baseFile = imp.targetFile;
        // `import pkg.mod` binds `pkg`; an attribute path beginning with the dotted
        // tail (`pkg.mod.fn`) resolves through the imported leaf module.
        if (imp.dottedModule) {
          const tail = imp.dottedModule.split('.').slice(1);
          if (rest.length >= tail.length && tail.every((t, k) => rest[k] === t)) {
            baseFile = imp.leafTarget;
            rest = rest.slice(tail.length);
            if (!rest.length) return { file: baseFile, kind: 'module' };
          }
        }
        const modRes = resolveSymbolRef(baseFile, rest, '', visited);
        if (modRes) return { ...modRes, provenance: 'EXTRACTED' };
        // Fallback for `from pkg import sub` where `sub` wasn't caught on __init__.py
        // or nested attribute `pkg.sub.fn`; also covers PEP 420 namespace packages.
        const pkgDir = baseFile.endsWith('/__init__.py')
          ? baseFile.slice(0, -'/__init__.py'.length)
          : (!baseFile.endsWith('.py') ? baseFile : null);
        if (pkgDir !== null && rest.length >= 2) {
          const child = memberModule(pkgDir, rest[0]);
          if (child && allows(file, child)) {
            const subRes = resolveSymbolRef(child, rest.slice(1), '', visited);
            if (subRes) return { ...subRes, provenance: 'EXTRACTED' };
          }
        }
      } else {
        const forwarded = [imp.symbol, ...parts.slice(1)];
        const modRes = resolveSymbolRef(imp.targetFile, forwarded, '', visited);
        if (modRes) return { ...modRes, provenance: 'EXTRACTED' };
      }
    }

    // 3. Same-file Class.method direct call fallback
    if (parts.length === 2) {
      // Walk the scope chain so a nested class reference binds to the class
      // visible at the call site, never a same-named class in another scope.
      const scopeParts = scopeStr ? scopeStr.split('.') : [];
      for (let i = scopeParts.length; i >= 0; i--) {
        const qName = [...scopeParts.slice(0, i), parts[0]].join('.');
        const mId = classMethods.get(`${file}\0${qName}`)?.get(parts[1]);
        if (mId) return { nodeId: mId, file, kind: 'function', name: parts[1], provenance: 'INFERRED' };
      }
    }

    return null;
  };

  // Single-inheritance class method lookup (follows base classes cleanly without loops)
  const resolveClassMethod = (clsFile, clsName, methodName, seen = new Set()) => {
    const key = `${clsFile}\0${clsName}`;
    if (seen.has(key) || seen.size > 12) return null;
    seen.add(key);

    const direct = classMethods.get(key)?.get(methodName);
    if (direct) return direct;

    const clsMeta = classInfoByFile.get(clsFile)?.get(clsName);
    if (!clsMeta?.bases?.length) return null;
    for (const baseExpr of clsMeta.bases) {
      const cleanBase = baseExpr.split('[')[0].trim();
      if (!cleanBase) continue;
      const resolvedBase = resolveSymbolRef(clsFile, cleanBase.split('.'), clsMeta.scope ?? '');
      if (resolvedBase?.kind === 'class' && resolvedBase.nodeId) {
        const baseClsName = resolvedBase.name;
        const found = resolveClassMethod(resolvedBase.file, baseClsName, methodName, seen);
        if (found) return found;
      }
    }
    return null;
  };

  // Pass 2: Index module-level assignments & function bindings per file for constructor inference
  const moduleVarConstructors = new Map(); // `${file}\0${varName}` -> expr
  const fnMetaById = new Map();
  for (const file of paths) {
    const py = facts[file]?.py;
    if (!py) continue;
    for (const fn of py.functions ?? []) fnMetaById.set(fn.id, fn);
    for (const assign of py.assignments ?? []) {
      if (assign.target && assign.callName) moduleVarConstructors.set(`${file}\0${assign.target}`, assign.callName);
    }
  }

  for (const file of paths) {
    const py = facts[file]?.py;
    if (!py) continue;
    for (const c of py.calls ?? []) {
      const callee = c.callee;
      if (!callee?.length) continue;
      const callerFn = fnMetaById.get(c.from);
      const rebound = new Set(callerFn?.reboundNames ?? []);
      const paramNames = new Set((callerFn?.params ?? []).map((p) => p.replace(/^\*+/, '')));
      const scopeStr = c.scope ?? '';

      let targetId = null;
      let provenance = 'EXTRACTED';

      if (callee.length === 1) {
        const name = callee[0];
        if (!rebound.has(name)) {
          const hit = resolveSymbolRef(file, [name], scopeStr, new Set(), !paramNames.has(name));
          if (hit?.nodeId) {
            targetId = hit.nodeId;
            provenance = hit.provenance ?? 'INFERRED';
          }
        }
      } else if (callee.length === 2 && callerFn?.receiver && callee[0] === callerFn.receiver && callerFn.className) {
        // self.method() or cls.method() including single-inheritance
        targetId = resolveClassMethod(file, callerFn.className, callee[1]);
        provenance = 'INFERRED';
      } else {
        // Try explicit import / module-qualified / Class.method first
        const headRebound = rebound.has(callee[0]) || paramNames.has(callee[0]);
        if (!headRebound) {
          const hit = resolveSymbolRef(file, callee, scopeStr);
          if (hit?.nodeId) {
            targetId = hit.nodeId;
            provenance = hit.provenance ?? 'EXTRACTED';
          }
        }
        // Unambiguous constructor instance `svc = Service(); svc.run()` or param annotation `svc: Service`
        if (!targetId && callee.length === 2 && !rebound.has(callee[0])) {
          // A parameter shadows any module-level constructor binding of the same name;
          // only an explicit type annotation may resolve it (never the module variable).
          const headIsParam = (callerFn?.params ?? []).some((p) => p.replace(/^\*+/, '') === callee[0]);
          const ctorExpr = callerFn?.localBindings?.[callee[0]]
            ?? (callerFn?.paramTypes?.[callee[0]]?.length === 1 ? callerFn.paramTypes[callee[0]][0] : null)
            ?? (headIsParam ? null : moduleVarConstructors.get(`${file}\0${callee[0]}`));
          if (ctorExpr) {
            const clsHit = resolveSymbolRef(file, ctorExpr.split('.'), scopeStr);
            if (clsHit?.kind === 'class' && clsHit.nodeId) {
              const mId = resolveClassMethod(clsHit.file, clsHit.name, callee[1]);
              if (mId) {
                targetId = mId;
                provenance = 'INFERRED';
              }
            }
          }
        }
      }

      if (targetId && targetId !== c.from) {
        addEdge({
          source: c.from,
          target: targetId,
          label: 'calls',
          provenance,
          file,
          line: c.line,
        });
      }
    }

    // FastAPI Depends(fn) calls structurally resolved
    for (const mc of py.metaCalls ?? []) {
      if ((mc.method === 'Depends' || mc.method === 'Security') && Array.isArray(mc.args) && typeof mc.args[0] === 'string') {
        const hit = resolveSymbolRef(file, mc.args[0].split('.'), mc.scope ?? '');
        if (hit?.nodeId && hit.nodeId !== mc.scopeId) {
          addEdge({
            source: mc.scopeId,
            target: hit.nodeId,
            label: 'calls',
            provenance: hit.provenance ?? 'INFERRED',
            file,
            line: mc.line,
          });
        }
      }
    }
  }

  graph.edges = [...edgeMap.values()];
  // L-6: `_pythonMeta` is the analyzer's RESOLVED Python import ground truth (resolvedFile on
  // entries AND on names-as-modules, e.g. `from pkg import mod`). The Python change detectors
  // (K-4 deleted-module importers, L-2/L-3 from-import-of-module) read it specifically, so it
  // MUST survive persistence to fire on loaded snapshots, not just fresh graphs. Enumerable =>
  // JSON.stringify persists it (it is fully JSON-serializable: plain objects/strings/numbers);
  // sanitizeGraph redacts imports[].module at save/load (J-1/L-4 specifier contract).
  Object.defineProperty(graph, '_pythonMeta', { value: meta, configurable: true, writable: true, enumerable: true });
}

/**
 * Reconcile semantic Python AST + Pyright results onto an already-populated Tree-sitter structural graph.
 * Never destroys valid structural `.py` edges when Python is unavailable or errors on partial files.
 */
export function reconcilePythonSemantic(graph, pyFiles, semantic, structuralMeta = null) {
  if (!semantic || semantic.unavailable || semantic.pythonStatus === 'failed') {
    if (semantic?.diagnostics?.length) {
      graph.diagnostics = (graph.diagnostics ?? []).concat(structuredClone(semantic.diagnostics));
    }
    return graph;
  }

  // Track files where semantic AST hit syntax/parse errors so their Tree-sitter facts remain protected
  const brokenPyFiles = new Set(
    (semantic.diagnostics ?? [])
      .map((d) => d?.file)
      .filter((f) => typeof f === 'string' && f.endsWith('.py')),
  );

  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const node of semantic.nodes ?? []) {
    const existing = nodes.get(node.id);
    nodes.set(node.id, existing ? { ...existing, ...structuredClone(node) } : structuredClone(node));
  }
  graph.nodes = [...nodes.values()];

  const edgeMap = new Map();
  // Preserve structural edges, while allowing semantic Python imports to replace ambiguous/root guesses
  // ONLY for files where Python AST cleanly parsed and produced imports.
  const semanticImportedFiles = new Set(
    (semantic.edges ?? [])
      .filter((e) => e.label === 'imports' && e.source.endsWith('.py'))
      .map((e) => e.source),
  );

  for (const edge of graph.edges) {
    if (
      edge.label === 'imports' &&
      edge.source.endsWith('.py') &&
      semanticImportedFiles.has(edge.source) &&
      !brokenPyFiles.has(edge.source.slice('file:'.length))
    ) {
      continue;
    }
    const key = pythonEdgeKey(edge);
    edgeMap.set(key, edge);
  }
  for (const edge of semantic.edges ?? []) {
    const cloned = structuredClone(edge);
    const key = pythonEdgeKey(cloned);
    const existing = edgeMap.get(key);
    edgeMap.set(key, existing ? mergeEdge(existing, cloned) : cloned);
  }
  graph.edges = [...edgeMap.values()];

  // Merge unresolved: keep non-Python entries and drop structural Python entries superseded by semantic resolution
  // Suppress an unresolved call only at the exact call site (source + line) covered by a
  // resolved edge — never by last-segment name, which would hide a different receiver's
  // unresolved call (e.g. other.save() vs self.save()).
  const pyResCallSites = new Set(
    graph.edges
      .filter((e) => e.label === 'calls' && e.source.startsWith('function:') && e.source.includes('.py:'))
      .map((e) => `${e.source}\0${e.line ?? ''}`),
  );
  // Keep structural import-unresolved for files the semantic pass did not cleanly process
  // (syntax-error files produce no semantic imports, so their evidence must survive).
  const nonPyUnresolved = (graph.unresolved ?? []).filter((u) => {
    if (!(u.file?.endsWith('.py') && u.kind === 'import')) return true;
    return brokenPyFiles.has(u.file) || !semanticImportedFiles.has(`file:${u.file}`);
  });
  const mergedUnresolved = [];
  const unresolvedSeen = new Set();
  const pushUnresolved = (u) => {
    const k = `${u.kind}\0${u.file ?? ''}\0${u.line ?? ''}\0${u.name ?? ''}\0${u.from ?? ''}`;
    if (unresolvedSeen.has(k)) return;
    unresolvedSeen.add(k);
    mergedUnresolved.push(u);
  };
  for (const u of nonPyUnresolved) pushUnresolved(u);
  for (const u of semantic.unresolved ?? []) {
    if (u.kind === 'call' && pyResCallSites.has(`${u.from}\0${u.line ?? ''}`)) continue;
    pushUnresolved(structuredClone(u));
  }
  graph.unresolved = mergedUnresolved;

  if (semantic.diagnostics?.length) {
    graph.diagnostics = (graph.diagnostics ?? []).concat(structuredClone(semantic.diagnostics));
  }

  // Merge _pythonMeta cleanly: semantic Python AST enriches/fills parsed files while broken files retain Tree-sitter meta
  const baseMeta = structuralMeta ?? graph._pythonMeta ?? {};
  const mergedMeta = Object.create(null);
  const allPyFiles = new Set([...Object.keys(baseMeta), ...Object.keys(semantic.meta ?? {}), ...Object.keys(pyFiles ?? {})]);
  for (const f of allPyFiles) {
    const sMeta = baseMeta[f];
    const pMeta = semantic.meta?.[f];
    if (brokenPyFiles.has(f) || !pMeta) {
      if (sMeta) mergedMeta[f] = sMeta;
    } else if (!sMeta) {
      mergedMeta[f] = pMeta;
    } else {
      mergedMeta[f] = { ...sMeta, ...pMeta };
    }
  }
  // L-6: enumerable so the merged resolved meta persists with the snapshot (see resolveStructuralPython).
  Object.defineProperty(graph, '_pythonMeta', { value: mergedMeta, configurable: true, writable: true, enumerable: true });
  return graph;
}
