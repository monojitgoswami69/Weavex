import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { detectRuntimeCapabilities } from './analysis-mode.mjs';
import { mergeEdge } from './schema.mjs';

const require = createRequire(import.meta.url);
const PYRIGHT_LANGSERVER = (() => { try { return require.resolve('pyright/langserver.index.js'); } catch { return null; } })();

const PYTHON_HELPER = String.raw`
import ast, bisect, json, math, os, re, symtable, sys

FRAMEWORK_CALL_NAMES = frozenset((
    'include_router', 'register_blueprint', 'add_url_rule', 'add_api_route',
    'before_request', 'after_request', 'errorhandler', 'exception_handler',
    'middleware', 'on_event', 'add_middleware',
    'register', 'path', 're_path', 'url', 'include',
    'as_view', 'Depends', 'Security', 'task', 'shared_task', 'scheduled_job',
))
# Decorators that register an endpoint when called directly: router.get('/x')(handler).
ROUTE_CALL_NAMES = frozenset(('get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace', 'route', 'api_route', 'websocket'))
MAX_META_CALLS_PER_FILE = 250
MAX_META_ASSIGNMENTS_PER_FILE = 100
MAX_MEMBER_CALLS_PER_FILE = 600
MAX_ATTRIBUTE_ASSIGNMENTS_PER_FILE = 300

# Generic call metadata keeps short identifier-like literals only: never connection
# strings, credentials, prompt text or any other long free-form value.
IDENT_LIKE = re.compile(r'\A[\w./:\-\[\]{}<>|*+$^%]{1,64}\Z')
SENSITIVE_KEY = re.compile(
    r'(?i)^(?:.*(?:secret|password|passwd|token|credential|api[_-]?key|access[_-]?key|private[_-]?key|'
    r'authorization|cookie|dsn|connection[_-]?string).*|key|keys|auth|headers?|body|session|code|state|'
    r'jwt|pwd|sig|signature|url|uri|host|hostname|server|broker|dsn)$')

def keep_text(v):
    if len(v) > 64 or '://' in v or not IDENT_LIKE.match(v): return False
    # A long unseparated alphanumeric run is an opaque token, not a name.
    return len(v) < 20 or '/' in v or '.' in v or v.count('_') > 1

def shrink(v):
    if isinstance(v, str): return v if keep_text(v) else None
    if isinstance(v, list):
        out = [x for x in (shrink(i) for i in v) if x is not None]
        return out or None
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            if SENSITIVE_KEY.match(k): continue
            s = shrink(x)
            if s is not None: out[k] = s
        return out or None
    return v

def dotted_path(n, depth=0):
    if n is None or depth > 12: return None
    if isinstance(n, ast.Name): return n.id
    if isinstance(n, ast.Attribute):
        base = dotted_path(n.value, depth + 1)
        return f'{base}.{n.attr}' if base else None
    return None

def value_chain(n, depth=0, literal_keys=True):
    # Path of an expression: names and attributes, with a "[name]" element for a
    # string subscript (the key expression when literal_keys is unset) and "[?]"
    # for anything dynamic.
    if n is None or depth > 12: return None
    if isinstance(n, ast.Name): return [n.id]
    if isinstance(n, ast.Attribute):
        base = value_chain(n.value, depth + 1, literal_keys)
        return base + [n.attr] if base else None
    if isinstance(n, ast.Subscript):
        base = value_chain(n.value, depth + 1, literal_keys)
        if not base: return None
        key = n.slice
        text = key.value if isinstance(key, ast.Constant) and isinstance(key.value, str) else (
            None if literal_keys else dotted_path(key))
        return base + (['[' + text[:64] + ']'] if text and keep_text(text) else ['[?]'])
    return None

def type_expr(n, depth=0):
    if n is None or depth > 6: return None
    dp = dotted_path(n)
    if dp: return dp
    if isinstance(n, ast.Constant):
        if n.value is None: return 'None'
        if isinstance(n.value, str): return n.value[:128]
        return None
    if isinstance(n, ast.Subscript):
        base = type_expr(n.value, depth + 1)
        sl = type_expr(n.slice, depth + 1)
        if base and sl: return f'{base}[{sl}]'
        return base
    if isinstance(n, ast.Tuple):
        parts = [x for x in (type_expr(e, depth + 1) for e in n.elts[:8]) if x]
        return ', '.join(parts) if parts else None
    if isinstance(n, ast.BinOp) and isinstance(n.op, ast.BitOr):
        left = type_expr(n.left, depth + 1)
        right = type_expr(n.right, depth + 1)
        if left and right: return f'{left} | {right}'
        return left or right
    if isinstance(n, ast.List):
        parts = [x for x in (type_expr(e, depth + 1) for e in n.elts[:8]) if x]
        return '[' + ', '.join(parts) + ']' if parts else '[]'
    return None

def extract_value(n, depth=0):
    if n is None or depth > 3: return None
    if isinstance(n, ast.Constant):
        v = n.value
        if v is None: return None
        if isinstance(v, bool): return v
        if isinstance(v, int): return v
        if isinstance(v, float): return v if math.isfinite(v) else None
        if isinstance(v, str): return v[:512]
        return None
    if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub) and isinstance(n.operand, ast.Constant):
        v = n.operand.value
        if isinstance(v, bool): return None
        if isinstance(v, int): return -v
        if isinstance(v, float) and math.isfinite(v): return -v
        return None
    if isinstance(n, (ast.Name, ast.Attribute)):
        return dotted_path(n)
    if isinstance(n, (ast.List, ast.Tuple, ast.Set)):
        if not n.elts: return []
        items = [v for v in (extract_value(e, depth + 1) for e in n.elts[:24]) if v is not None]
        return items if items else None
    if isinstance(n, ast.Dict):
        if not n.keys: return {}
        out = {}
        for k, v in zip(n.keys[:12], n.values[:12]):
            if isinstance(k, ast.Constant) and isinstance(k.value, str):
                ev = extract_value(v, depth + 1)
                if ev is not None: out[k.value] = ev
        return out if out else None
    if isinstance(n, ast.Call):
        return dotted_path(n.func)
    return None

def extract_kwargs(keywords):
    out = {}
    for kw in keywords[:20]:
        if not kw.arg: continue
        val = extract_value(kw.value)
        if val is not None: out[kw.arg] = val
    return out

def call_args(n):
    return [v for v in (shrink(extract_value(a)) for a in n.args[:12]) if v is not None]

def call_kwargs(keywords):
    return shrink(extract_kwargs(keywords)) or {}

def lambda_summary(lam):
    try:
        for child in ast.walk(lam):
            if isinstance(child, ast.Constant) and isinstance(child.value, str) and not keep_text(child.value):
                return '<lambda>'
        text = ast.unparse(lam).strip()
        if not text or len(text) > 120 or '://' in text:
            return '<lambda>'
        return text
    except Exception:
        return '<lambda>'

def lambda_calls(lam):
    out = []
    for child in ast.walk(lam.body):
        if isinstance(child, ast.Call):
            fn = dotted_path(child.func)
            chain = value_chain(child.func)
            dep_arg = None
            dep_lam = None
            if fn and fn.rsplit('.', 1)[-1] in ('Depends', 'Security'):
                arg = child.args[0] if child.args else next((k.value for k in child.keywords if k.arg in ('dependency', 'func')), None)
                if isinstance(arg, ast.Lambda):
                    dep_lam = {'location': [arg.lineno, arg.col_offset, getattr(arg, 'end_lineno', arg.lineno)], 'name': lambda_summary(arg)}
                else:
                    dep_arg = dotted_path(arg) if arg is not None else None
            if fn or chain:
                item = {'line': child.lineno}
                if fn: item['callee'] = fn
                if chain: item['chain'] = chain
                if dep_arg: item['depArg'] = dep_arg
                if dep_lam: item['depLambda'] = dep_lam
                out.append(item)
    return out[:20]

def dependency_expressions(node, depth=0):
    # Callable named by Depends(...) / Security(...) anywhere inside a call.
    out = []
    if depth > 8: return out
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.Call):
            name = dotted_path(child.func) or ''
            arg = child.args[0] if child.args else next((k.value for k in child.keywords if k.arg in ('dependency', 'func')), None)
            expr = dotted_path(arg) if arg is not None else None
            if name.rsplit('.', 1)[-1] in ('Depends', 'Security') and expr: out.append(expr)
            else: out.extend(dependency_expressions(child, depth + 1))
        else: out.extend(dependency_expressions(child, depth + 1))
    return out[:40]

def middleware_classes(call):
    out = []
    for kw in call.keywords:
        if kw.arg != 'middleware' or not isinstance(kw.value, (ast.List, ast.Tuple)): continue
        for elt in kw.value.elts[:40]:
            expr = dotted_path(elt.args[0]) if isinstance(elt, ast.Call) and elt.args else dotted_path(elt)
            if expr: out.append(expr)
    return out

def call_assignment(target, call_name, stmt, value):
    entry = {'target': target, 'callName': call_name, 'line': stmt.lineno}
    args = call_args(value)
    if args: entry['args'] = args
    kwargs = call_kwargs(value.keywords)
    if kwargs: entry['kwargs'] = kwargs
    # Wiring handed to a constructed router or application.
    deps = dependency_expressions(value)
    if deps: entry['dependencies'] = deps
    middleware = middleware_classes(value)
    if middleware: entry['middleware'] = middleware
    return entry

def type_names(n, out=None, depth=0):
    # Class names used by an annotation. Call metadata such as Depends(...) or
    # Query(...) is not a type.
    if n is None or depth > 8: return out
    if out is None: out = []
    if isinstance(n, ast.Call): return out
    if isinstance(n, (ast.Name, ast.Attribute)):
        name = dotted_path(n)
        if name and name != 'Annotated' and name not in out: out.append(name)
    elif isinstance(n, ast.Constant) and isinstance(n.value, str) and re.fullmatch(r'[A-Za-z_][\w.]{0,127}', n.value):
        if n.value not in out: out.append(n.value)
    for ch in ast.iter_child_nodes(n): type_names(ch, out, depth + 1)
    return out

def extract_decorator(dec):
    if isinstance(dec, ast.Call):
        name = dotted_path(dec.func) or type_expr(dec.func)
        if not name: return None
        out = {'name': name}
        args = [v for v in (extract_value(a) for a in dec.args[:12]) if v is not None]
        if args: out['args'] = args
        kwargs = call_kwargs(dec.keywords)
        if kwargs: out['kwargs'] = kwargs
        return out
    name = dotted_path(dec) or type_expr(dec)
    return {'name': name} if name else None

def extract_params(args):
    out = []
    for a in getattr(args, 'posonlyargs', ()): out.append(a.arg)
    for a in args.args: out.append(a.arg)
    if args.vararg: out.append('*' + args.vararg.arg)
    for a in args.kwonlyargs: out.append(a.arg)
    if args.kwarg: out.append('**' + args.kwarg.arg)
    return out

def extract_url_pattern(n, method):
    out = {'method': method, 'line': n.lineno}
    kw_map = {kw.arg: kw.value for kw in n.keywords if kw.arg}
    route_node = n.args[0] if len(n.args) >= 1 else kw_map.get('route') or kw_map.get('regex')
    def route_literal(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value
        if isinstance(node, ast.Call):
            fn = dotted_path(node.func) or ''
            leaf = fn.rsplit('.', 1)[-1]
            if leaf in ('_', 'gettext', 'gettext_lazy', 'pgettext', 'pgettext_lazy') and node.args:
                arg = node.args[-1] if leaf.startswith('p') and len(node.args) > 1 else node.args[0]
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str): return arg.value
        return None
    route_value = route_literal(route_node)
    if route_value is not None:
        out['route'] = route_value[:512]
    view_node = n.args[1] if len(n.args) >= 2 else kw_map.get('view')
    if view_node is not None:
        if isinstance(view_node, ast.Call):
            vp = dotted_path(view_node.func)
            if vp and (vp == 'include' or vp.endswith('.include')):
                inc_kw = {kw.arg: kw.value for kw in view_node.keywords if kw.arg}
                inc_arg = view_node.args[0] if view_node.args else inc_kw.get('arg')
                inc_target = None
                if isinstance(inc_arg, ast.Constant) and isinstance(inc_arg.value, str):
                    inc_target = inc_arg.value[:512]
                elif isinstance(inc_arg, (ast.Tuple, ast.List)) and inc_arg.elts:
                    first = inc_arg.elts[0]
                    if isinstance(first, ast.Constant) and isinstance(first.value, str):
                        inc_target = first.value[:512]
                    else:
                        inc_target = dotted_path(first)
                    children_source = first if isinstance(first, (ast.Tuple, ast.List)) else inc_arg
                    if children_source is not None:
                        children = []
                        for child in children_source.elts[:200]:
                            if isinstance(child, ast.Call):
                                child_name = dotted_path(child.func) or ''
                                child_method = child_name.rsplit('.', 1)[-1]
                                if child_method in ('path', 're_path', 'url'):
                                    children.append(extract_url_pattern(child, child_method))
                        if children: out['includePatterns'] = children
                elif isinstance(inc_arg, ast.Starred):
                    inc_target = dotted_path(inc_arg.value)
                elif inc_arg is not None:
                    inc_target = dotted_path(inc_arg)
                if inc_target is not None: out['include'] = inc_target
                elif isinstance(inc_arg, (ast.Tuple, ast.List)): out['includeInline'] = True
                ns_node = inc_kw.get('namespace')
                if isinstance(ns_node, ast.Constant) and isinstance(ns_node.value, str):
                    out['namespace'] = ns_node.value[:256]
            else:
                def find_view_expr(node):
                    if isinstance(node, ast.Lambda):
                        return {'viewLambda': [node.lineno, node.col_offset, node.end_lineno]}
                    if isinstance(node, ast.Call):
                        call_path = dotted_path(node.func)
                        if call_path and call_path.endswith('.as_view'):
                            return {'view': call_path, 'viewClass': call_path[:-len('.as_view')]}
                        # Only unwrap known decorators or an explicitly verified
                        # decorator factory. An arbitrary argument isn't a handler.
                        outer = node.func.func if isinstance(node.func, ast.Call) else node.func
                        wrapper = dotted_path(outer)
                        if wrapper and node.args:
                            inner = find_view_expr(node.args[0])
                            if inner:
                                if wrapper.split('.')[-1] in ('login_required', 'permission_required',
                                        'cache_page', 'csrf_exempt', 'staff_member_required',
                                        'require_http_methods', 'require_GET', 'require_POST', 'partial'):
                                    return inner
                                return {**inner, 'wrapper': wrapper}
                        if call_path: return {'view': call_path, 'constructed': True}
                        return None
                    callable_path = dotted_path(node)
                    return {'view': callable_path} if callable_path else None
                resolved_view = find_view_expr(view_node)
                if resolved_view: out.update(resolved_view)
        elif isinstance(view_node, ast.Lambda):
            out['viewLambda'] = [view_node.lineno, view_node.col_offset, view_node.end_lineno]
        elif isinstance(view_node, (ast.Tuple, ast.List)) and view_node.elts:
            # Django admin supports URL mounts as (get_urls(), app_name, namespace).
            first = view_node.elts[0]
            mount_path = dotted_path(first.func) if isinstance(first, ast.Call) else dotted_path(first)
            if mount_path and mount_path.endswith('.get_urls'):
                out['mount'] = mount_path
        else:
            vp = dotted_path(view_node)
            if vp: out['view'] = vp
    name_node = kw_map.get('name')
    if isinstance(name_node, ast.Constant) and isinstance(name_node.value, str):
        out['name'] = name_node.value[:256]
    return out

def collect_urlpatterns_assignment(stmt, value, is_aug=False):
    entry = {'target': 'urlpatterns', 'line': stmt.lineno}
    if is_aug: entry['op'] = '+='
    if isinstance(value, ast.Call):
        cn = dotted_path(value.func)
        if cn: entry['callName'] = cn
    patterns = []
    extra_args = []
    def visit_url_expr(node):
        if isinstance(node, ast.Call):
            cp = dotted_path(node.func)
            leaf = cp.rsplit('.', 1)[-1] if cp else None
            if leaf in ('path', 're_path', 'url'):
                patterns.append(extract_url_pattern(node, leaf))
                return
            if leaf == 'include':
                return
            for ch in ast.iter_child_nodes(node):
                visit_url_expr(ch)
            return
        if isinstance(node, (ast.List, ast.Tuple)):
            for elt in node.elts:
                visit_url_expr(elt)
            return
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            visit_url_expr(node.left)
            visit_url_expr(node.right)
            return
        dp = dotted_path(node)
        if dp: extra_args.append(dp)
    visit_url_expr(value)
    if extra_args: entry['args'] = extra_args[:24]
    if patterns: entry['patterns'] = patterns[:200]
    return entry

def callable_bindings(stmts):
    # Record only statically recognizable aliases and wrappers. In particular,
    # a call to an arbitrary factory does not imply its first argument handles a URL.
    imports = {}
    for stmt in stmts:
        if isinstance(stmt, ast.ImportFrom) and stmt.module and not stmt.level:
            for n in stmt.names: imports[n.asname or n.name] = stmt.module + '.' + n.name
        elif isinstance(stmt, ast.Import):
            for n in stmt.names: imports[n.asname or n.name] = n.name
    def unwrap(value, depth=0):
        if depth > 8: return None
        if not isinstance(value, ast.Call): return dotted_path(value)
        if not value.args: return None
        callee = value.func.func if isinstance(value.func, ast.Call) else value.func
        name = dotted_path(callee)
        if not name: return None
        head, _, tail = name.partition('.')
        source = imports.get(head, '') + ('.' + tail if tail else '')
        if source in ('functools.partial', 'functools.update_wrapper',
                      'django.contrib.auth.decorators.permission_required',
                      'django.contrib.auth.decorators.login_required'):
            return unwrap(value.args[0], depth + 1)
    bindings = {}
    for stmt in stmts:
        if not isinstance(stmt, ast.Assign): continue
        for target in stmt.targets:
            if not isinstance(target, ast.Name): continue
            alias = unwrap(stmt.value)
            if alias: bindings[target.id] = alias
            else: bindings.pop(target.id, None)
    return bindings

def collect_module_assignments(stmts, out):
    for stmt in stmts:
        if len(out) >= MAX_META_ASSIGNMENTS_PER_FILE: return
        if isinstance(stmt, ast.Assign):
            for t in stmt.targets:
                if not isinstance(t, ast.Name): continue
                if t.id == 'urlpatterns':
                    out.append(collect_urlpatterns_assignment(stmt, stmt.value, False))
                elif isinstance(stmt.value, ast.Call):
                    cn = dotted_path(stmt.value.func)
                    if cn: out.append(call_assignment(t.id, cn, stmt, stmt.value))
                else:
                    # A module-level list of dependencies: AUTH = [Depends(verify)].
                    deps = dependency_expressions(stmt.value)
                    if deps: out.append({'target': t.id, 'line': stmt.lineno, 'dependencies': deps})
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            if stmt.target.id == 'urlpatterns':
                out.append(collect_urlpatterns_assignment(stmt, stmt.value, False))
            elif isinstance(stmt.value, ast.Call):
                cn = dotted_path(stmt.value.func)
                if cn: out.append(call_assignment(stmt.target.id, cn, stmt, stmt.value))
            else:
                deps = dependency_expressions(stmt.value)
                if deps: out.append({'target': stmt.target.id, 'line': stmt.lineno, 'dependencies': deps})
        elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id == 'urlpatterns' and isinstance(stmt.op, ast.Add):
            out.append(collect_urlpatterns_assignment(stmt, stmt.value, True))
        elif isinstance(stmt, ast.If):
            collect_module_assignments(stmt.body, out)
            collect_module_assignments(stmt.orelse, out)
        elif isinstance(stmt, ast.Try):
            collect_module_assignments(stmt.body, out)
            for h in stmt.handlers: collect_module_assignments(h.body, out)
            collect_module_assignments(stmt.orelse, out)
            collect_module_assignments(stmt.finalbody, out)
        elif isinstance(stmt, ast.With):
            collect_module_assignments(stmt.body, out)


payload = json.load(sys.stdin)
# Besides the sources, the input carries a plan of where each file may import from.
files = payload.get('files') if isinstance(payload, dict) and isinstance(payload.get('files'), dict) else payload
plan = (payload.get('plan') or {}) if files is not payload else {}
PLAN_ROOTS = plan.get('roots') or {}
PLAN_OWNERS = plan.get('owners') or {}
PLAN_RULES = plan.get('rules') or {}
PLAN_SELF_PACKAGES = plan.get('selfPackages') or {}
paths = sorted(p.replace('\\\\', '/').removeprefix('./') for p in files)
sources = {p: str(files[p]) for p in files}
nodes, edges, unresolved, diagnostics, calls = [], [], [], [], []
meta = {}
by_file = {}
root_tables = {}
module_dirs = sorted({p.rsplit('/', 1)[0] for p in paths if '/' in p})
module_dir_set = set(module_dirs)
for p in paths:
    fid = 'file:' + p
    lines = sources[p].splitlines()
    nodes.append({'id': fid, 'name': p.rsplit('/', 1)[-1], 'type': 'file', 'file': p, 'line': 1, 'endLine': max(1, len(lines))})
    try:
        tree = ast.parse(sources[p], filename=p)
        root_tables[p] = symtable.symtable(sources[p], p, 'exec')
        by_file[p] = tree
    except (SyntaxError, ValueError) as e:
        diagnostics.append({'file': p, 'line': getattr(e, 'lineno', None), 'message': str(e)})
        by_file[p] = None

# Collect declarations before resolving references.
for p in paths:
    tree = by_file[p]
    if tree is None: continue
    scope = []
    local = {}
    class_names = []
    class_methods = {}
    scoped_symbols = {}
    declaration_ids = {}
    declaration_counts = {}
    def declaration_id(kind, qualified):
        base = f'{kind}:{p}:{qualified}'
        count = declaration_counts.get(base, 0)
        declaration_counts[base] = count + 1
        return base if count == 0 else f'{base}#{count + 1}'
    scope_tables = {'': root_tables[p]}
    table_stack = [root_tables[p]]
    file_classes = []
    file_functions = []
    parent_kind_stack = ['module']
    class_meta_stack = []
    def child_table(node):
        return next((child for child in table_stack[-1].get_children() if child.get_name() == node.name and child.get_lineno() == node.lineno), None)
    def visit(node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = node.name
            q = '.'.join(scope + [name])
            ident = declaration_id('function', q)
            declaration_ids[id(node)] = ident
            end_line = getattr(node, 'end_lineno', node.lineno)
            nodes.append({'id': ident, 'name': name, 'type': 'function', 'file': p, 'line': node.lineno, 'endLine': end_line})
            scoped_symbols.setdefault('.'.join(scope), {}).setdefault(name, []).append(ident)
            if not scope: local.setdefault(name, []).append(ident)
            if class_names:
                class_methods.setdefault(class_names[-1], {}).setdefault(name, []).append(ident)
            decs = [d for d in (extract_decorator(dec) for dec in node.decorator_list) if d]
            fn_entry = {'id': ident, 'name': name, 'line': node.lineno, 'endLine': end_line}
            if scope: fn_entry['scope'] = '.'.join(scope)
            if isinstance(node, ast.AsyncFunctionDef): fn_entry['isAsync'] = True
            if decs: fn_entry['decorators'] = decs
            params = extract_params(node.args)
            if params: fn_entry['params'] = params
            types = {}
            for a in tuple(getattr(node.args, 'posonlyargs', ())) + tuple(node.args.args) + tuple(node.args.kwonlyargs):
                names = type_names(a.annotation)
                if names: types[a.arg] = names
            if types: fn_entry['paramTypes'] = types
            ret = type_expr(node.returns)
            if ret: fn_entry['returnType'] = ret
            returns = type_names(node.returns)
            if returns: fn_entry['returnTypes'] = returns
            file_functions.append(fn_entry)
            if parent_kind_stack[-1] == 'class' and class_meta_stack:
                m_entry = {'id': ident, 'name': name, 'line': node.lineno}
                if decs: m_entry['decorators'] = decs
                class_meta_stack[-1][1].append(m_entry)
            table = child_table(node)
            scope.append(name); parent_kind_stack.append('function')
            if table: table_stack.append(table); scope_tables['.'.join(scope)] = table
            for child in node.body: visit(child)
            if table: table_stack.pop()
            parent_kind_stack.pop(); scope.pop()
            return
        if isinstance(node, ast.ClassDef):
            name = node.name
            q = '.'.join(scope + [name])
            ident = declaration_id('class', q)
            declaration_ids[id(node)] = ident
            end_line = getattr(node, 'end_lineno', node.lineno)
            nodes.append({'id': ident, 'name': name, 'type': 'class', 'file': p, 'line': node.lineno, 'endLine': end_line})
            scoped_symbols.setdefault('.'.join(scope), {}).setdefault(name, []).append(ident)
            if not scope: local.setdefault(name, []).append(ident)
            cls_entry = {'id': ident, 'name': name, 'line': node.lineno, 'endLine': end_line}
            if scope: cls_entry['scope'] = '.'.join(scope)
            bases = [b for b in (type_expr(base) for base in node.bases) if b]
            if bases: cls_entry['bases'] = bases
            decs = [d for d in (extract_decorator(dec) for dec in node.decorator_list) if d]
            if decs: cls_entry['decorators'] = decs
            file_classes.append(cls_entry)
            cls_methods = []
            # Key methods by the qualified class path: two same-named classes in
            # different scopes must not merge their method tables.
            class_names.append('.'.join(scope + [name])); parent_kind_stack.append('class'); class_meta_stack.append((cls_entry, cls_methods))
            table = child_table(node)
            scope.append(name)
            if table: table_stack.append(table); scope_tables['.'.join(scope)] = table
            for child in node.body: visit(child)
            if table: table_stack.pop()
            scope.pop(); class_meta_stack.pop(); parent_kind_stack.pop(); class_names.pop()
            if cls_methods: cls_entry['methods'] = cls_methods
            return
        for child in ast.iter_child_nodes(node): visit(child)
    visit(tree)
    file_assignments = []
    collect_module_assignments(tree.body, file_assignments)
    file_meta = {}
    aliases = callable_bindings(tree.body)
    if aliases: file_meta['callableAliases'] = aliases
    if file_classes: file_meta['classes'] = file_classes
    if file_functions: file_meta['functions'] = file_functions
    if file_assignments: file_meta['assignments'] = file_assignments
    if file_meta: meta[p] = file_meta
    by_file[p] = {'tree': tree, 'symbols': local, 'methods': class_methods, 'scopedSymbols': scoped_symbols, 'scopeTables': scope_tables, 'declarationIds': declaration_ids, 'table': root_tables[p],
        'classScopes': {(c['scope'] + '.' if c.get('scope') else '') + c['name'] for c in file_classes},
        'fnScopes': {(f['scope'] + '.' if f.get('scope') else '') + f['name'] for f in file_functions}}

# Resolve imports. An absolute import searches the valid roots of the importing file,
# nearest first (contract: Python import resolution); a relative import addresses the
# importing package.
def in_scope(source, target):
    # A file imports from its own application, the applications enclosing it and
    # code shared outside every application. Another application's tree is private.
    owner = PLAN_OWNERS.get(target)
    if owner is None: return True
    same, kin = PLAN_RULES.get(PLAN_OWNERS.get(source) or '', (None, []))
    return owner == same or owner in kin

def module_file(base):
    # A package's __init__.py wins over a same-named module beside it, as in
    # CPython's FileFinder (directories are searched before file loaders).
    for candidate in (base + '/__init__.py', base + '.py'):
        if candidate in sources: return candidate
    return None

def namespace_dir(base):
    # A directory of indexed modules without __init__.py (PEP 420 namespace package).
    if not base or base + '/__init__.py' in sources: return None
    if base in module_dir_set: return base
    index = bisect.bisect_left(module_dirs, base + '/')
    return base if index < len(module_dirs) and module_dirs[index].startswith(base + '/') else None

def member_module(package_dir, name):
    if not name or not name.isidentifier(): return None
    return module_file(package_dir + '/' + name)

def module_targets(source, mod, base=None):
    # Files and namespace directories named by a module, nearest root first.
    roots = [base] if base is not None else PLAN_ROOTS.get(source) or ['']
    # src-layout self-package: an absolute import of the project's own package name
    # searches the declared source root (e.g. 'src') first, so 'import flask' /
    # 'from flask.globals import x' resolve to the local src tree from any file.
    if base is None and mod:
        sp = PLAN_SELF_PACKAGES.get(mod.split('.')[0])
        if sp: roots = list(dict.fromkeys(list(sp) + list(roots)))
    out = []
    for root in roots:
        path = (root + '/' if root else '') + mod.replace('.', '/')
        target = (module_file(path) or namespace_dir(path)) if mod else (module_file(root) or namespace_dir(root))
        if target and target not in out: out.append(target)
    return out

def relative_dir(source, level):
    # Directory of the package a relative import addresses, None beyond the repository.
    parts = source.split('/')[:-1]
    keep = len(parts) - level + 1
    return '/'.join(parts[:max(0, keep)]) if keep >= 0 else None

def resolve_statement(source, mod, level):
    # The one project module an import statement names, or why it stays unresolved.
    if level:
        base = relative_dir(source, level)
        if base is None: return None, 'beyond-top-level', []
        targets = module_targets(source, mod, base)
    else: targets = module_targets(source, mod)
    allowed, blocked = [], []
    for target in targets:
        if target.endswith('.py') and not in_scope(source, target): blocked.append(target)
        else: allowed.append(target)
    if len(allowed) == 1: return allowed[0], 'ok', []
    if not targets: return None, 'not-found', []
    # Several roots naming different modules is genuine ambiguity: none is picked.
    return None, ('ambiguous' if allowed else 'application-scope'), allowed or blocked

file_ids = {p: 'file:' + p for p in paths}
imports_by_file = {}
ambiguous = {}
def unresolved_import(p, node, name, status, candidates):
    entry = {'file': p, 'line': node.lineno, 'kind': 'import', 'name': name}
    if status != 'not-found': entry.update(reason=status, candidates=candidates)
    if status == 'ambiguous': ambiguous.setdefault(p, set()).update(candidates)
    unresolved.append(entry)

for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    tree = data['tree']; bindings = []; file_imports = []
    # Walk with a lexical scope stack: an import binds in the scope where the
    # statement appears, so a function-scoped import must never overwrite the
    # module-level binding of the same name (mirrors structural importBindingFor).
    def visit_imports(node, scope_parts):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            scope_parts.append(node.name)
            for child in ast.iter_child_nodes(node): visit_imports(child, scope_parts)
            scope_parts.pop()
            return
        if isinstance(node, ast.Import):
            scope_str = '.'.join(scope_parts)
            for a in node.names:
                target, status, candidates = resolve_statement(p, a.name, 0)
                imp_entry = {'kind': 'import', 'module': a.name, 'level': 0, 'names': [{'name': a.name, **({'asname': a.asname} if a.asname else {})}], 'line': node.lineno}
                if target:
                    if target != p: edges.append({'source': file_ids[p], 'target': file_ids[target], 'label': 'imports', 'provenance': 'RESOLVED', 'file': p, 'line': node.lineno})
                    binding = {'scope': scope_str, 'local': a.asname or a.name.split('.')[0], 'target': target, 'symbol': '*'}
                    # import pkg.mod (no alias) binds the head package pkg; the
                    # dotted tail still routes pkg.mod.fn through the leaf module.
                    if not a.asname and '.' in a.name:
                        head_target, _, _ = resolve_statement(p, a.name.split('.')[0], 0)
                        if head_target:
                            binding['target'] = head_target
                            binding['dotted_module'] = a.name
                            binding['leaf_target'] = target
                    bindings.append(binding)
                    imp_entry['resolvedFile'] = target
                else: unresolved_import(p, node, a.name, status, candidates)
                file_imports.append(imp_entry)
        elif isinstance(node, ast.ImportFrom):
            scope_str = '.'.join(scope_parts)
            target, status, candidates = resolve_statement(p, node.module or '', node.level)
            names_list = []
            resolved_members = []
            package_dir = None
            if target and not target.endswith('.py'):
                # A namespace package is a directory: only its member modules are files.
                package_dir, target = target, None
            if target or package_dir:
                imported_modules = []
                for a in node.names:
                    name_obj = {'name': a.name}
                    if a.asname: name_obj['asname'] = a.asname
                    member = None
                    if a.name != '*' and (package_dir or target.endswith('/__init__.py')):
                        member = member_module(package_dir or target[:-len('/__init__.py')], a.name)
                        # A from-package import binds a real child module when one exists.
                        if member and not in_scope(p, member): member = None
                    if member:
                        imported_modules.append(member)
                        bindings.append({'scope': scope_str, 'local': a.asname or a.name, 'target': member, 'symbol': '*'})
                        name_obj['resolvedFile'] = member
                        resolved_members.append(member)
                    elif target and a.name != '*':
                        bindings.append({'scope': scope_str, 'local': a.asname or a.name, 'target': target, 'symbol': a.name})
                    names_list.append(name_obj)
                for imported_target in dict.fromkeys(imported_modules or [target]):
                    # A from-package import links the child module; its initializer is
                    # reached through that module.
                    if imported_target and imported_target != p:
                        edges.append({'source': file_ids[p], 'target': file_ids[imported_target], 'label': 'imports', 'provenance': 'RESOLVED', 'file': p, 'line': node.lineno})
                if package_dir and not resolved_members:
                    unresolved_import(p, node, '.' * node.level + (node.module or ''), 'namespace-package', [])
            else:
                unresolved_import(p, node, '.' * node.level + (node.module or ''), status, candidates)
                for a in node.names:
                    name_obj = {'name': a.name}
                    if a.asname: name_obj['asname'] = a.asname
                    names_list.append(name_obj)
            imp_entry = {'kind': 'from', 'module': node.module or '', 'level': node.level, 'names': names_list, 'line': node.lineno}
            if len(resolved_members) == 1 and len(names_list) == 1:
                imp_entry['resolvedFile'] = resolved_members[0]
            elif target:
                imp_entry['resolvedFile'] = target
            file_imports.append(imp_entry)
        else:
            for child in ast.iter_child_nodes(node): visit_imports(child, scope_parts)
    visit_imports(tree, [])
    if file_imports:
        file_imports.sort(key=lambda x: x['line'])
        meta.setdefault(p, {})['imports'] = file_imports
    imports_by_file[p] = bindings

def import_binding_in_scope(p, scope_str, name):
    # The last import of this name executed in exactly this scope wins.
    hit = None
    for b in imports_by_file.get(p) or []:
        if b['scope'] == scope_str and b['local'] == name: hit = b
    return hit

def scope_chain_prefixes(p, scope_str):
    # Lexical prefixes to search from a call site. Python skips class scopes when
    # resolving names from inside a function body; a class body keeps its own scope.
    parts = scope_str.split('.') if scope_str else []
    data = by_file.get(p) or {}
    class_scopes = data.get('classScopes') or set()
    in_function = scope_str in (data.get('fnScopes') or set())
    prefixes = []
    for i in range(len(parts), -1, -1):
        prefix = '.'.join(parts[:i])
        if in_function and prefix in class_scopes: continue
        prefixes.append(prefix)
    return prefixes

def import_binding_for(p, scope_str, name):
    # Nearest enclosing scope first, module scope last (class scopes skipped in functions).
    for prefix in scope_chain_prefixes(p, scope_str):
        hit = import_binding_in_scope(p, prefix, name)
        if hit is not None: return hit
    return None

def imported_symbol_target(imp, member=None):
    target_data = by_file.get(imp['target'])
    if not isinstance(target_data, dict): return None
    found = target_data.get('symbols', {}).get(member if member is not None else imp['symbol'], [])
    return found[0] if len(found) == 1 else None

def imported_chain_target(imp, parts, source, seen=None):
    # Follow an attribute chain through an imported module/package binding,
    # routing an unaliased dotted import (import pkg.mod) through its leaf.
    if seen is None: seen = set()
    target = imp['target']
    if imp.get('dotted_module'):
        tail = imp['dotted_module'].split('.')[1:]
        if len(parts) >= len(tail) and parts[:len(tail)] == tail:
            target = imp['leaf_target']
            parts = parts[len(tail):]
    if not parts: return None
    key = (target, tuple(parts))
    if key in seen or len(seen) > 16: return None
    seen = seen | {key}
    data = by_file.get(target)
    if not isinstance(data, dict): return None
    found = data['symbols'].get(parts[0], [])
    if len(parts) == 1:
        return found[0] if len(found) == 1 else None
    if len(found) == 1 and found[0].startswith('class:') and len(parts) == 2:
        m = data['methods'].get(found[0].split(':')[-1], {}).get(parts[1], [])
        return m[0] if len(m) == 1 else None
    sub_imp = import_binding_for(target, '', parts[0])
    if sub_imp and sub_imp['symbol'] == '*':
        nxt = imported_chain_target(sub_imp, parts[1:], source, seen)
        if nxt: return nxt
    pkg_dir = target[:-len('/__init__.py')] if target.endswith('/__init__.py') else (target if not target.endswith('.py') else None)
    if pkg_dir is not None and len(parts) >= 2:
        child = member_module(pkg_dir, parts[0])
        if child and in_scope(source, child):
            nxt = imported_chain_target({'target': child, 'symbol': '*'}, parts[1:], source, seen)
            if nxt: return nxt
    return None

# Record calls, route declarations, and simple lexical/module links.
for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    tree, symbols, methods = data['tree'], data['symbols'], data['methods']
    scope = []; class_stack=[]; owner_stack=[file_ids[p]]; table_stack=[data['table']]
    meta_calls = []
    member_calls = []
    attribute_assignments = []
    var_assignments = []
    scoped_assignments = []
    flask_aliases = []
    flask_literals = {}
    def expr_path(n):
        if isinstance(n, ast.Name): return [n.id]
        if isinstance(n, ast.Attribute):
            base = expr_path(n.value)
            return base + [n.attr] if base else None
        return None
    def handler_info(node):
        # How an imperative registration names its handler.
        if node is None: return {}
        if isinstance(node, ast.Lambda):
            return {'viewLambda': [node.lineno, node.col_offset, getattr(node, 'end_lineno', node.lineno)]}
        if isinstance(node, ast.Call):
            # A constructed object handles the request through __call__ or a bound method.
            fn = dotted_path(node.func)
            return {'handlerExpr': fn, 'constructed': True} if fn else {}
        expr = dotted_path(node)
        return {'handlerExpr': expr} if expr else {}
    def api_route_entry(inner, outer, handler, owner_id, synthesized=False):
        kw_map = {kw.arg: kw.value for kw in inner.keywords if kw.arg}
        route_node = inner.args[0] if inner.args else kw_map.get('route') or kw_map.get('path')
        method = (dotted_path(inner.func) or '').rsplit('.', 1)[-1].lower()
        entry = {'scopeId': owner_id, 'line': outer.lineno, 'method': 'websocket' if method.startswith('websocket') else 'add_api_route'}
        if synthesized: entry['routeMethod'] = method
        if scope: entry['scope'] = '.'.join(scope)
        receiver = expr_path(inner.func)
        if receiver and len(receiver) > 1: entry['receiver'] = '.'.join(receiver[:-1])
        if isinstance(route_node, ast.Constant) and isinstance(route_node.value, str):
            entry['route'] = route_node.value[:512]
        entry.update(handler_info(handler))
        kwargs = call_kwargs(inner.keywords)
        if kwargs: entry['kwargs'] = kwargs
        return entry
    def record_meta_call(n, owner_id, callee, force=False, tag=None):
        if len(meta_calls) >= MAX_META_CALLS_PER_FILE or not callee: return
        method = callee[-1]
        if not force and method not in FRAMEWORK_CALL_NAMES: return
        if method == 'add_api_route':
            kw_map = {k.arg: k.value for k in n.keywords if k.arg}
            handler = n.args[1] if len(n.args) > 1 else kw_map.get('endpoint') or kw_map.get('handler') or kw_map.get('route')
            entry = api_route_entry(n, n, handler, owner_id)
            if tag: entry.update(tag)
            meta_calls.append(entry)
            return
        entry = {'scopeId': owner_id, 'method': method, 'line': n.lineno}
        if scope: entry['scope'] = '.'.join(scope)
        if len(callee) > 1: entry['receiver'] = '.'.join(callee[:-1])
        # Keep positional slots for Flask's add_url_rule signature. In
        # particular, add_url_rule(rule, endpoint, view_func) commonly
        # leaves endpoint as None, and dropping that placeholder shifts the
        # handler into the wrong argument position.
        args = [extract_value(a) for a in n.args[:12]]
        if method == 'add_url_rule':
            kw = {k.arg: k.value for k in n.keywords}
            view = n.args[2] if len(n.args) > 2 else kw.get('view_func')
            if view is not None and not (isinstance(view, ast.Constant) and view.value is None):
                entry['hasView'] = True
            if isinstance(view, ast.Lambda):
                entry['viewLambda'] = [view.lineno, view.col_offset, view.end_lineno]
            if isinstance(view, ast.Call) and (dotted_path(view.func) or '').endswith('.as_view'):
                entry['viewClass'] = dotted_path(view.func)[:-8]
            if not args and 'rule' in kw: args = [extract_value(kw['rule'])]
            if args and n.args and isinstance(n.args[0], ast.Name):
                args[0] = flask_literals.get((owner_id, n.args[0].id))
        else: args = [v for v in args if v is not None]
        if args: entry['args'] = args
        kwargs = call_kwargs(n.keywords)
        if kwargs: entry['kwargs'] = kwargs
        if method in ('path', 're_path', 'url'):
            pat = extract_url_pattern(n, method)
            for k in ('route', 'view', 'viewClass', 'include', 'namespace', 'name'):
                if k in pat: entry[k] = pat[k]
        # An inline callable stands in for a named dependency.
        if method in ('Depends', 'Security'):
            dep_arg = n.args[0] if n.args else next((k.value for k in n.keywords if k.arg in ('dependency', 'func')), None)
            if isinstance(dep_arg, ast.Lambda):
                entry['viewLambda'] = [dep_arg.lineno, dep_arg.col_offset, getattr(dep_arg, 'end_lineno', dep_arg.lineno)]
                entry['lambdaName'] = lambda_summary(dep_arg)
                lc = lambda_calls(dep_arg)
                if lc: entry['lambdaCalls'] = lc
            elif isinstance(dep_arg, ast.Call):
                # Inline factory call: Depends(make_auth()) -> keep both factory and any inner lambda
                factory = dotted_path(dep_arg.func)
                if factory: entry['factoryCall'] = factory
                inner_lam = next((a for a in dep_arg.args if isinstance(a, ast.Lambda)), None)
                if inner_lam is not None:
                    entry['viewLambda'] = [inner_lam.lineno, inner_lam.col_offset, getattr(inner_lam, 'end_lineno', inner_lam.lineno)]
                    entry['lambdaName'] = lambda_summary(inner_lam)
                    lc = lambda_calls(inner_lam)
                    if lc: entry['lambdaCalls'] = lc
        if tag: entry.update(tag)
        meta_calls.append(entry)
    def record_member_call(n, owner_id):
        if len(member_calls) >= MAX_MEMBER_CALLS_PER_FILE: return
        chain = value_chain(n.func)
        if chain and len(chain) >= 2:
            if chain[0] == 'self' and (chain[-1].startswith('assert') or chain[-1] in ('subTest', 'skipTest', 'fail')): return
            entry = {'scopeId': owner_id, 'scope': '.'.join(scope), 'line': n.lineno, 'chain': chain, 'args': call_args(n)}
            kwargs = call_kwargs(n.keywords)
            if kwargs: entry['kwargs'] = kwargs
            member_calls.append(entry)
            return
        # Handle chained calls/attributes/subscripts after a Call receiver such as client.get_database('alpha').users.find_one(...)
        if isinstance(n.func, ast.Attribute):
            cur = n.func.value
            hops = []
            while len(hops) < 5:
                if isinstance(cur, ast.Call) and isinstance(cur.func, ast.Attribute):
                    hop = {'attr': cur.func.attr, 'args': call_args(cur)}
                    hkw = call_kwargs(cur.keywords)
                    if hkw: hop['kwargs'] = hkw
                    hops.append(hop)
                    cur = cur.func.value
                    continue
                if hops and isinstance(cur, ast.Attribute):
                    hops.append({'prop': cur.attr})
                    cur = cur.value
                    continue
                if hops and isinstance(cur, ast.Subscript):
                    k = cur.slice.value if isinstance(cur.slice, ast.Constant) and isinstance(cur.slice.value, str) else None
                    hops.append({'subscript': k if (k and keep_text(k)) else '?'})
                    cur = cur.value
                    continue
                break
            base_chain = value_chain(cur) if hops else None
            if hops and base_chain:
                hops.reverse()
                entry = {
                    'scopeId': owner_id, 'scope': '.'.join(scope), 'line': n.lineno,
                    'chain': base_chain + [n.func.attr], 'baseChain': base_chain,
                    'receiverCalls': hops, 'attr': n.func.attr, 'args': call_args(n),
                }
                kwargs = call_kwargs(n.keywords)
                if kwargs: entry['kwargs'] = kwargs
                member_calls.append(entry)
    def assigned_value(n):
        if n is None: return {'kind': 'other', 'chain': None}
        awaited = isinstance(n, ast.Await)
        if awaited: n = n.value
        if isinstance(n, ast.Lambda):
            return {'kind': 'other', 'chain': None, 'lambda': [n.lineno, n.col_offset, getattr(n, 'end_lineno', n.lineno)]}
        if isinstance(n, ast.Call):
            info = {'kind': 'await' if awaited else 'call', 'chain': value_chain(n.func)}
            args = call_args(n)
            if args: info['args'] = args
            kwargs = call_kwargs(n.keywords)
            if kwargs: info['kwargs'] = kwargs
            return info
        chain = value_chain(n)
        if not chain: return {'kind': 'await' if awaited else 'other', 'chain': None}
        kind = ('subscript' if any(x.startswith('[') for x in chain) else
                'attribute' if len(chain) > 1 else 'name')
        return {'kind': 'await' if awaited else kind, 'chain': chain}
    def record_attribute_assignments(stmt, targets, value):
        info = None
        for target in targets:
            if isinstance(target, ast.Name):
                if len(var_assignments) < MAX_ATTRIBUTE_ASSIGNMENTS_PER_FILE:
                    if info is None: info = assigned_value(value)
                    assigned = info if len(targets) == 1 or isinstance(value, (ast.Tuple, ast.List)) else {'kind': 'other', 'chain': None}
                    if assigned.get('kind') in ('subscript', 'call', 'await', 'attribute', 'name'):
                        var_assignments.append({'scope': '.'.join(scope), 'scopeId': owner_stack[-1], 'line': stmt.lineno, 'target': target.id, 'value': assigned})
                continue
            chain = value_chain(target, literal_keys=False)
            # A plain name is recorded in var_assignments; attribute/subscript targets go to attribute_assignments.
            if not chain or len(chain) < 2 or len(attribute_assignments) >= MAX_ATTRIBUTE_ASSIGNMENTS_PER_FILE: continue
            if info is None: info = assigned_value(value)
            parts = []
            for part in chain:
                if part.startswith('[') and parts: parts[-1] += part
                else: parts.append(part)
            # Unpacking assigns no single value to any one target.
            assigned = info if len(targets) == 1 or isinstance(value, (ast.Tuple, ast.List)) else {'kind': 'other', 'chain': None}
            attribute_assignments.append({'scope': '.'.join(scope), 'scopeId': owner_stack[-1], 'line': stmt.lineno,
                'target': '.'.join(parts), 'targetChain': chain, 'value': assigned})
    def scan_meta_expr(expr, owner_id, tag=None):
        if expr is None or len(meta_calls) >= MAX_META_CALLS_PER_FILE: return
        if isinstance(expr, ast.Call):
            record_meta_call(expr, owner_id, expr_path(expr.func), tag=tag)
            record_member_call(expr, owner_id)
        for ch in ast.iter_child_nodes(expr):
            scan_meta_expr(ch, owner_id, tag)
    def is_urlpatterns_stmt(n):
        if isinstance(n, ast.Assign):
            return any(isinstance(t, ast.Name) and t.id == 'urlpatterns' for t in n.targets)
        if isinstance(n, ast.AugAssign):
            return isinstance(n.target, ast.Name) and n.target.id == 'urlpatterns'
        if isinstance(n, ast.AnnAssign):
            return isinstance(n.target, ast.Name) and n.target.id == 'urlpatterns'
        return False
    def walk(n, in_urlpatterns=False):
        if isinstance(n, ast.ClassDef):
            table = next((child for child in table_stack[-1].get_children() if child.get_name() == n.name and child.get_lineno() == n.lineno), None)
            scope.append(n.name); class_stack.append('.'.join(scope)); owner_stack.append(data['declarationIds'].get(id(n), f'class:{p}:'+'.'.join(scope)))
            for dec in n.decorator_list: scan_meta_expr(dec, owner_stack[-1])
            if table: table_stack.append(table)
            for ch in n.body: walk(ch)
            if table: table_stack.pop()
            scope.pop(); class_stack.pop(); owner_stack.pop(); return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            table = next((child for child in table_stack[-1].get_children() if child.get_name() == n.name and child.get_lineno() == n.lineno), None)
            scope.append(n.name); owner_stack.append(data['declarationIds'].get(id(n), f'function:{p}:'+('.'.join(scope))))
            if table: table_stack.append(table)
            for dec in n.decorator_list:
                dpath = expr_path(dec.func if isinstance(dec, ast.Call) else dec) or []
                if dpath and dpath[-1] in ('get','post','put','delete','patch','route','api_route'):
                    calls.append({'route': True, 'file': p, 'from': owner_stack[-1], 'line': n.lineno})
                    edges.append({'source': file_ids[p], 'target': owner_stack[-1], 'label': 'routes', 'provenance': 'EXTRACTED'})
                # A decorator belongs to the function it declares: its calls are
                # recorded in that function's scope, tagged as decorator wiring.
                scan_meta_expr(dec, owner_stack[-1], {'slot': 'decorator', 'decorator': dpath[-1] if dpath else None})
            # Tag signature calls with the parameter they annotate or default, so
            # Depends(...) is told apart from an ordinary call in the body.
            positional = list(getattr(n.args, 'posonlyargs', ())) + list(n.args.args)
            first = len(positional) - len(n.args.defaults)
            for index, d in enumerate(n.args.defaults):
                scan_meta_expr(d, owner_stack[-1], {'slot': 'default', 'param': positional[first + index].arg})
            for arg, d in zip(n.args.kwonlyargs, n.args.kw_defaults):
                if d is not None: scan_meta_expr(d, owner_stack[-1], {'slot': 'default', 'param': arg.arg})
            for a in tuple(positional) + tuple(n.args.kwonlyargs):
                if a.annotation: scan_meta_expr(a.annotation, owner_stack[-1], {'slot': 'annotated', 'param': a.arg})
            if n.returns: scan_meta_expr(n.returns, owner_stack[-1], {'slot': 'return'})
            if n.args.vararg and n.args.vararg.annotation: scan_meta_expr(n.args.vararg.annotation, owner_stack[-1])
            if n.args.kwarg and n.args.kwarg.annotation: scan_meta_expr(n.args.kwarg.annotation, owner_stack[-1])
            for ch in n.body: walk(ch)
            if table: table_stack.pop()
            scope.pop(); owner_stack.pop(); return
        if isinstance(n, ast.Call):
            callee = expr_path(n.func)
            owner = owner_stack[-1]
            if callee:
                symbol = None
                try:
                    entry = table_stack[-1].lookup(callee[0])
                    symbol = {'global': entry.is_global(), 'local': entry.is_local(), 'parameter': entry.is_parameter(), 'free': entry.is_free()}
                except KeyError: pass
                calls.append({'file': p, 'from': owner, 'callee': callee, 'line': n.lineno, 'character': max(0, getattr(n.func, 'end_col_offset', 1)-len(callee[-1].encode('utf-8'))), 'name': callee[-1], 'class': class_stack[-1] if class_stack else None, 'scope': '.'.join(scope), 'symbol': symbol})
                record_meta_call(n, owner, callee, force=in_urlpatterns)
            else:
                # router.get('/x')(handler) registers an endpoint without a decorator.
                inner = n.func
                inner_callee = expr_path(inner.func) if isinstance(inner, ast.Call) else None
                route_node = inner.args[0] if inner_callee and inner.args else None
                if (inner_callee and inner_callee[-1].lower() in ROUTE_CALL_NAMES and n.args
                        and isinstance(route_node, ast.Constant) and isinstance(route_node.value, str)
                        and route_node.value.startswith('/')):
                    entry = api_route_entry(inner, n, n.args[0], owner, True)
                    if len(meta_calls) < MAX_META_CALLS_PER_FILE: meta_calls.append(entry)
            record_member_call(n, owner)
        if isinstance(n, (ast.Assign, ast.AnnAssign)):
            value = n.value
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
            record_attribute_assignments(n, targets, value)
            for target in targets:
                if isinstance(target, ast.Name):
                    key = (owner_stack[-1], target.id)
                    if isinstance(value, ast.Constant) and isinstance(value.value, str):
                        flask_literals[key] = value.value[:512]
                    else: flask_literals.pop(key, None)
                if isinstance(target, ast.Name) and isinstance(value, ast.Call):
                    call_name = dotted_path(value.func)
                    if call_name and call_name.endswith('.as_view'):
                        flask_aliases.append({'target': target.id, 'expr': call_name[:-len('.as_view')], 'scope': '.'.join(scope), 'line': n.lineno})
                    # Objects constructed inside a function: routers, applications, views.
                    elif scope and call_name and call_name.rsplit('.', 1)[-1][:1].isupper() and len(scoped_assignments) < MAX_META_ASSIGNMENTS_PER_FILE:
                        scoped_assignments.append(dict(call_assignment(target.id, call_name, n, value), scope='.'.join(scope), scopeId=owner_stack[-1]))
                elif isinstance(target, ast.Attribute) and target.attr == 'view_class':
                    target_name = dotted_path(target)
                    value_name = dotted_path(value)
                    if target_name and value_name:
                        flask_aliases.append({'target': target_name, 'expr': value_name, 'scope': '.'.join(scope), 'line': n.lineno})
        child_urlpatterns = in_urlpatterns or is_urlpatterns_stmt(n)
        for ch in ast.iter_child_nodes(n): walk(ch, child_urlpatterns)
    walk(tree)
    file_meta = meta.get(p) if isinstance(meta.get(p), dict) else None
    if not file_meta: file_meta = {}; meta[p] = file_meta
    if meta_calls: file_meta['calls'] = meta_calls
    if member_calls: file_meta['memberCalls'] = member_calls
    if attribute_assignments: file_meta['attributeAssignments'] = attribute_assignments
    if var_assignments: file_meta['varAssignments'] = var_assignments
    if scoped_assignments: file_meta['scopedAssignments'] = scoped_assignments
    if flask_aliases: file_meta['flaskAliases'] = flask_aliases

# Resolve local functions, class methods, imported functions, and imported classes.
for c in calls:
    if c.get('route'): continue
    p, callee = c['file'], c['callee']; target = None; provenance='INFERRED'
    data = by_file[p]; symbols = data['symbols']
    if len(callee) == 1:
        name = callee[0]
        symbol = c.get('symbol') or {}
        found = []
        if symbol.get('local') or symbol.get('parameter'):
            found = data['scopedSymbols'].get(c.get('scope', ''), {}).get(name, [])
        elif symbol.get('free'):
            # A free variable binds in an enclosing FUNCTION scope; class scopes
            # are skipped (prefixes[0] is the current scope, the rest enclose it).
            for prefix in scope_chain_prefixes(p, c.get('scope', ''))[1:]:
                found = data['scopedSymbols'].get(prefix, {}).get(name, [])
                if found: break
        elif not symbol or symbol.get('global'):
            found = symbols.get(name, [])
            if not found:
                # A global name binds at module scope; a function-scoped import of
                # the same name is local to that function and must not leak here.
                imp = import_binding_for(p, c.get('scope', ''), name)
                if imp:
                    resolved = imported_symbol_target(imp)
                    if resolved: target=resolved; provenance='RESOLVED'
        if not target and len(found) == 1: target = found[0]
    elif len(callee) >= 2:
        if len(callee) == 2 and callee[0] in ('self','cls') and c.get('class'):
            found=data['methods'].get(c['class'],{}).get(callee[1],[])
            if len(found)==1: target=found[0]
        sym = c.get('symbol') or {}
        if sym.get('parameter'):
            imp = None
        elif sym.get('local'):
            imp = import_binding_in_scope(p, c.get('scope', ''), callee[0])
        else:
            imp = import_binding_for(p, c.get('scope', ''), callee[0])
        if not target and imp and imp['symbol'] == '*':
            resolved = imported_chain_target(imp, callee[1:], p)
            if resolved: target=resolved; provenance='RESOLVED'
        if not target and len(callee) == 2 and callee[0] in symbols:
            classes=[x for x in symbols[callee[0]] if x.startswith('class:')]
            if len(classes)==1:
                class_name=classes[0].split(':')[-1]
                found=data['methods'].get(class_name,{}).get(callee[1],[])
                if len(found)==1: target=found[0]
    c['resolved'] = target is not None
    if target: edges.append({'source': c['from'], 'target': target, 'label': 'calls', 'provenance': provenance, 'file': p, 'line': c['line']})
    else:
        unresolved.append({'file': p, 'line': c['line'], 'kind': 'call', 'name': '.'.join(callee), 'from': c['from']})

# Inheritance: emit 'extends' for every class base list. Local bases resolve through
# the same import-aware machinery as calls (precise, never global name matching);
# external bases (e.g. enum.Enum) become honest virtual external class nodes rather
# than being silently dropped.
ext_nodes = set()
for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    for cls in (meta.get(p, {}).get('classes') or []):
        cls_id = cls.get('id'); cls_scope = cls.get('scope', '')
        if not cls_id: continue
        for base in (cls.get('bases') or []):
            clean_base = base.split('[')[0].strip()
            if not clean_base: continue
            parts = clean_base.split('.')
            target = None
            if len(parts) == 1:
                name = parts[0]
                for prefix in scope_chain_prefixes(p, cls_scope):
                    found = [x for x in data['scopedSymbols'].get(prefix, {}).get(name, []) if x.startswith('class:')]
                    if found:
                        if len(found) == 1: target = found[0]
                        break
                if not target:
                    imp = import_binding_for(p, cls_scope, name)
                    if imp:
                        resolved = imported_symbol_target(imp)
                        if resolved and resolved.startswith('class:'): target = resolved
            else:
                imp = import_binding_for(p, cls_scope, parts[0])
                if imp and imp['symbol'] == '*':
                    resolved = imported_chain_target(imp, parts[1:], p)
                    if resolved and resolved.startswith('class:'): target = resolved
                if not target and len(parts) == 2:
                    head_classes = [x for x in data['symbols'].get(parts[0], []) if x.startswith('class:')]
                    if len(head_classes) == 1:
                        nested = [x for x in data['scopedSymbols'].get(parts[0], {}).get(parts[1], []) if x.startswith('class:')]
                        if len(nested) == 1: target = nested[0]
            if target and target != cls_id:
                edges.append({'source': cls_id, 'target': target, 'label': 'extends', 'provenance': 'RESOLVED', 'file': p, 'line': cls['line']})
            elif not target:
                ext_id = 'extclass:' + clean_base
                if ext_id not in ext_nodes:
                    ext_nodes.add(ext_id)
                    nodes.append({'id': ext_id, 'name': parts[-1], 'type': 'class', 'metadata': {'external': True, 'base': clean_base}})
                edges.append({'source': cls_id, 'target': ext_id, 'label': 'extends', 'provenance': 'EXTRACTED', 'file': p, 'line': cls['line']})

# Pyright query selection: fair (per-file round-robin) + smart (prioritize cross-module
# self/cls instance-attribute chains over obvious stdlib/third-party heads). Only calls
# the AST pass could not resolve need a definition lookup, so the budget is spent on the
# sites that actually gain recall instead of the first few alphabetical files.
PYRIGHT_EXTERNAL_HEADS = frozenset((
    'np', 'numpy', 'pd', 'pandas', 'plt', 'matplotlib', 'cv2', 'logger', 'logging',
    'st', 'streamlit', 'os', 'sys', 're', 'json', 'math', 'time', 'datetime', 'pathlib',
    'typing', 'functools', 'itertools', 'collections', 'abc', 'enum', 'dataclasses',
    'subprocess', 'threading', 'asyncio', 'pytest', 'unittest', 'mock', 'urllib', 'http',
    'socket', 'io', 'copy', 'random', 'string', 'textwrap', 'inspect', 'traceback',
    'warnings', 'contextlib', 'tempfile', 'shutil', 'glob', 'pickle', 'hashlib', 'base64',
    'uuid', 'click', 'jinja2', 'werkzeug', 'yaml', 'toml', 'six', 'tqdm', 'scipy',
    'sklearn', 'torch', 'tensorflow', 'PIL', 'boto3', 'botocore', 'redis', 'sqlalchemy',
    'alembic', 'logging',
))
MAX_PYRIGHT_QUERIES = 800

def select_pyright_queries(all_calls, cap):
    tiers = {0: [], 1: [], 2: []}
    for c in all_calls:
        if c.get('route') or len(c.get('callee', [])) <= 1 or c.get('resolved'): continue
        head = c['callee'][0]
        tier = 0 if head in ('self', 'cls') else (2 if head in PYRIGHT_EXTERNAL_HEADS else 1)
        tiers[tier].append(c)
    out = []
    for tier in (0, 1, 2):
        by_file = {}
        for c in tiers[tier]: by_file.setdefault(c['file'], []).append(c)
        files = sorted(by_file)
        for f in files: by_file[f].sort(key=lambda c: (c['line'], c.get('character', 0)))
        idx = 0
        while len(out) < cap:
            progressed = False
            for f in files:
                lst = by_file[f]
                if idx < len(lst):
                    out.append(lst[idx]); progressed = True
                    if len(out) >= cap: break
            if not progressed: break
            idx += 1
        if len(out) >= cap: break
    return out

# symtable validates module-level symbol tables and helps keep syntax failures explicit.
result={'nodes':nodes,'edges':edges,'unresolved':unresolved,'diagnostics':diagnostics,'pyrightQueries':select_pyright_queries(calls, MAX_PYRIGHT_QUERIES),'ambiguous':{f: sorted(v) for f, v in ambiguous.items()},'meta':meta}
print(json.dumps(result, allow_nan=False, separators=(',', ':')))
`;

const timeout = (ms, message) => new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(message)), ms); timer.unref?.(); });

const dirOf = (file) => { const index = file.lastIndexOf('/'); return index < 0 ? '' : file.slice(0, index); };
const isUnder = (root, file) => root === '' || file === root || file.startsWith(`${root}/`);
const cleanRoot = (root) => String(root ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\.$/, '');

/**
 * Where each Python file may import from (contract, "Python import resolution").
 *
 * `roots[file]` lists the valid import roots among the file's ancestor directories,
 * nearest first: the repository root, an application root, a `pythonRoots` entry of
 * the owning application, or a directory that is neither a package nor enclosed by
 * one. A file imports from its own application, the applications enclosing it and
 * code shared outside every application; the tree of any other application is private.
 */
export function pythonImportModel(files, applications) {
  const paths = Object.keys(files);
  const apps = (applications?.applications ?? [])
    .filter((app) => app && typeof app.root === 'string')
    .map((app) => ({ ...app, root: cleanRoot(app.root) }));
  const ownerByFile = applications?.ownerByFile ?? {};
  const packages = new Set(paths.filter((file) => file.slice(file.lastIndexOf('/') + 1) === '__init__.py').map(dirOf));
  const enclosed = (dir) => {
    for (let current = dirOf(dir); current; current = dirOf(current)) if (packages.has(current)) return true;
    return false;
  };
  const appRoots = new Set(apps.map((app) => app.root));
  // Units of one boundary share its directory; any other owner spells it out in its id.
  const rootByOwner = new Map();
  for (const app of apps) {
    for (const id of [app.id, app.id.split('#')[0]]) if (!rootByOwner.has(id)) rootByOwner.set(id, app.root);
  }
  const boundaryRootOf = (owner) => rootByOwner.get(owner)
    ?? /^app:(.+)$/.exec(owner ?? '')?.[1].split('#')[0].replace(/^\.$/, '') ?? null;

  // `rules[owner]` = [the owner itself, owners whose code it may import].
  const owners = [...new Set(paths.map((file) => ownerByFile[file] ?? null))];
  const libraryRoots = new Set(apps.filter((app) => app.kind === 'library').map((app) => app.root));
  const rules = {};
  for (const owner of owners) {
    const root = owner === null ? null : boundaryRootOf(owner);
    const kin = owners.filter((other) => {
      const otherRoot = boundaryRootOf(other);
      return other !== null && other !== owner && otherRoot !== null
        && (libraryRoots.has(otherRoot) || (root !== null && isUnder(otherRoot, root)));
    });
    rules[owner ?? ''] = [owner, kin.sort()];
  }

  const cache = new Map();
  const rootsFor = (file) => {
    let owner = null;
    for (const app of apps) if (isUnder(app.root, file) && (!owner || app.root.length > owner.root.length)) owner = app;
    const key = `${dirOf(file)}\n${owner?.root ?? ''}`;
    if (!cache.has(key)) {
      const pythonRoots = new Set(apps.filter((app) => app.root === owner?.root)
        .flatMap((app) => (Array.isArray(app.pythonRoots) ? app.pythonRoots.map(cleanRoot) : [])));
      const roots = [];
      for (let dir = dirOf(file); ; dir = dirOf(dir)) {
        if (dir === '' || appRoots.has(dir) || pythonRoots.has(dir) || (!packages.has(dir) && !enclosed(dir))) roots.push(dir);
        if (dir === '') break;
      }
      cache.set(key, roots);
    }
    return cache.get(key);
  };
  const roots = {};
  for (const file of paths) roots[file] = rootsFor(file);
  const allows = (file, target) => {
    const [same, kin] = rules[ownerByFile[file] ?? ''] ?? [null, []];
    const owner = ownerByFile[target] ?? null;
    return owner === null || owner === same || kin.includes(owner);
  };
  // src-layout self-package mapping: a declared source root (e.g. `src`, from
  // pyproject/setup.py/setup.cfg `where`/package roots) that directly contains an
  // importable package maps that package's distribution name to the root. Absolute
  // self-imports (`import flask`, `from flask.globals import x`) then resolve to the
  // local src tree from any file, instead of being modeled as an external package.
  const selfPackages = {};
  for (const app of apps) {
    const appRoots = Array.isArray(app.pythonRoots) ? app.pythonRoots.map(cleanRoot) : [];
    for (const root of appRoots) {
      const isSrcRoot = root !== app.root || root === 'src' || root.endsWith('/src');
      if (!isSrcRoot) continue;
      for (const pkgDir of packages) {
        if (pkgDir === root || dirOf(pkgDir) !== root) continue;
        const name = root ? pkgDir.slice(root.length + 1) : pkgDir;
        if (!name || name.includes('/')) continue;
        (selfPackages[name] ??= []).push(root);
      }
    }
  }
  for (const name of Object.keys(selfPackages)) selfPackages[name] = [...new Set(selfPackages[name])].sort();
  return {
    roots,
    // Whether `file` may link to `target` under the application scope rules.
    allows,
    selfPackages,
    // The plan hands the same roots and rules to the helper that resolves imports.
    plan: { roots, owners: Object.fromEntries(paths.map((file) => [file, ownerByFile[file] ?? null])), rules, selfPackages },
  };
}

/** Pyright execution environments mirroring the import roots: one per nearest root. */
function pyrightEnvironments(paths, roots) {
  const extraByRoot = new Map();
  for (const file of paths) {
    const [nearest, ...farther] = roots[file];
    if (!extraByRoot.has(nearest)) extraByRoot.set(nearest, new Set());
    for (const root of farther) extraByRoot.get(nearest).add(root);
  }
  // Pyright takes the first environment whose root prefixes a file, so longer roots come first.
  return [...extraByRoot].sort((a, b) => b[0].length - a[0].length)
    .map(([root, extra]) => ({ root: root || '.', extraPaths: [...extra].sort().map((item) => item || '.') }));
}

function runPythonBinary(executable, payload, ms = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-I', '-c', PYTHON_HELPER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    let stdout = '', stderr = '', finished = false;
    const timer = setTimeout(() => { finished = true; child.kill('SIGKILL'); reject(new Error('Python AST analysis timed out')); }, ms);
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; if (stdout.length > 160_000_000) { finished = true; child.kill('SIGKILL'); reject(new Error('Python AST analysis output exceeded 160 MB')); } });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; if (stderr.length > 100_000) child.kill('SIGKILL'); });
    child.on('error', (e) => { if (!finished) { finished = true; clearTimeout(timer); reject(e); } });
    child.stdin.on('error', (e) => { if (!finished && e.code !== 'EPIPE') { finished = true; clearTimeout(timer); child.kill('SIGKILL'); reject(e); } });
    child.on('close', (code) => {
      if (finished) return;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Python AST helper exited ${code}: ${stderr.slice(0, 500)}`));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`Invalid Python AST response: ${e.message}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function runPython(files, plan, ms = 25000, pythonBin = undefined) {
  const caps = detectRuntimeCapabilities({ pythonBin });
  if (!caps.pythonAvailable) {
    const err = new Error(caps.pythonUnavailableReason ?? 'Python interpreter unavailable');
    err.code = 'ENOENT';
    throw err;
  }
  return runPythonBinary(caps.pythonBin, { files, plan }, ms);
}

function lspReader(child) {
  let buffer = Buffer.alloc(0), nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const sep = buffer.indexOf('\r\n\r\n'); if (sep < 0) break;
      const header = buffer.subarray(0, sep).toString();
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length) || buffer.length < sep + 4 + length) break;
      const body = buffer.subarray(sep + 4, sep + 4 + length).toString(); buffer = buffer.subarray(sep + 4 + length);
      let msg; try { msg = JSON.parse(body); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const send = (msg) => child.stdin.write(`Content-Length: ${Buffer.byteLength(JSON.stringify(msg))}\r\n\r\n${JSON.stringify(msg)}`);
  return {
    notify(method, params) { send({ jsonrpc: '2.0', method, params }); },
    request(method, params, ms = 1800) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Pyright request timed out')); }, ms);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg.result); });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
  };
}

async function resolveWithPyright(files, facts, model, overallMs = 12000) {
  const langserver = PYRIGHT_LANGSERVER;
  const root = await mkdtemp(path.join(tmpdir(), 'weavex-python-'));
  let child;
  try {
    // Definition lookup resolves imports the way the files do: from the roots of the
    // application that owns each file, then the enclosing ones.
    const environments = pyrightEnvironments(Object.keys(files), model.roots);
    if (environments.length) await writeFile(path.join(root, 'pyrightconfig.json'), JSON.stringify({ executionEnvironments: environments }), { mode: 0o600 });
    for (const [name, source] of Object.entries(files)) {
      const destination = path.resolve(root, name);
      if (!destination.startsWith(root + path.sep)) continue;
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, source, { mode: 0o600 });
    }
    child = spawn(process.execPath, [langserver, '--stdio'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    const rpc = lspReader(child);
    const rootUri = pathToFileURL(root + path.sep).href;
    await Promise.race([rpc.request('initialize', { processId: process.pid, rootUri, capabilities: { textDocument: { definition: { dynamicRegistration: false } } }, workspaceFolders: [{ uri: rootUri, name: 'virtual-python' }] }, 1800), timeout(overallMs, 'Pyright initialization timed out')]);
    rpc.notify('initialized', {});
    const uriByPath = new Map();
    for (const [name, source] of Object.entries(files)) {
      const destination = path.resolve(root, name);
      if (!destination.startsWith(root + path.sep)) continue;
      const uri = pathToFileURL(destination).href; uriByPath.set(name, uri);
      rpc.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'python', version: 1, text: source } });
    }
    await new Promise((r) => setTimeout(r, 250));
    const queries = facts.pyrightQueries ?? [];
    const results = await Promise.all(queries.map(async (q) => {
      const uri = uriByPath.get(q.file); if (!uri) return null;
      try {
        return { q, locations: await rpc.request('textDocument/definition', { textDocument: { uri }, position: { line: q.line - 1, character: q.character } }, Math.max(2000, Math.min(3000, Math.floor(overallMs / Math.max(1, queries.length))))) };
      } catch (error) { return { q, error }; }
    }));
    const lookupFailures = results.filter((result) => result?.error);
    const nodeByFileLine = new Map(facts.nodes.filter((n) => n.type !== 'file').map((n) => [`${n.file}:${n.line}`, n.id]));
    const out = [];
    for (const r of results) {
      if (!r?.locations) continue;
      const locations = Array.isArray(r.locations) ? r.locations : [r.locations];
      for (const loc of locations) {
        let dest; try { dest = decodeURIComponent(new URL(loc.uri).pathname); } catch { continue; }
        if (!dest.startsWith(root + path.sep)) continue;
        const name = path.relative(root, dest).split(path.sep).join('/');
        // A semantic result obeys the same scope and ambiguity rules as an import.
        if (!model.allows(r.q.file, name) || facts.ambiguous?.[r.q.file]?.includes(name)) continue;
        const target = nodeByFileLine.get(`${name}:${loc.range?.start?.line + 1}`);
        // Carry the query's call site (file + line) so unresolved suppression matches
        // the exact site and the edge is traceable to its source location.
        if (target && target !== r.q.from) out.push({ source: r.q.from, target, label: 'calls', provenance: 'RESOLVED', file: r.q.file, line: r.q.line });
      }
    }
    return { edges: out, failedQueries: lookupFailures.length };
  } finally {
    child?.kill('SIGTERM');
    await rm(root, { recursive: true, force: true });
  }
}

/** Analyze an in-memory set of Python files without importing or executing them. */
export async function analyzePython(files, { applications, pythonBin, mode = 'auto' } = {}) {
  const input = Object.create(null);
  for (const [rawPath, source] of Object.entries(files ?? {})) {
    const file = String(rawPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!file.endsWith('.py')) continue;
    if (file.startsWith('/') || file.split('/').includes('..')) continue;
    input[file] = String(source);
  }
  if (!Object.keys(input).length) {
    return {
      unavailable: false,
      pythonStatus: 'not-needed',
      pyrightStatus: 'not-needed',
      nodes: [],
      edges: [],
      unresolved: [],
      diagnostics: [],
      meta: {},
    };
  }
  const caps = detectRuntimeCapabilities({ pythonBin, bypassCache: true });
  if (!caps.pythonAvailable) {
    const reason = caps.pythonUnavailableReason ?? 'Python interpreter (python3/python) not found';
    return {
      unavailable: true,
      pythonStatus: 'unavailable',
      pyrightStatus: 'unavailable',
      unavailableReason: reason,
      nodes: [],
      edges: [],
      unresolved: [],
      diagnostics: [{
        kind: 'engine-fallback',
        engine: 'python',
        level: mode === 'full' ? 'warning' : 'info',
        message: `${reason}; using Tree-sitter structural Python analysis`,
      }],
      meta: {},
    };
  }
  const model = pythonImportModel(input, applications);
  let facts;
  try { facts = await runPython(input, model.plan, 25000, caps.pythonBin); }
  catch (error) {
    const missing = error?.code === 'ENOENT';
    return {
      unavailable: missing,
      pythonStatus: missing ? 'unavailable' : 'failed',
      pyrightStatus: 'unavailable',
      unavailableReason: error.message,
      nodes: [],
      edges: [],
      unresolved: [],
      diagnostics: [{
        kind: 'engine-fallback',
        engine: 'python',
        level: 'warning',
        message: `Python semantic pass ${missing ? 'unavailable' : 'failed'} (${error.message}); preserving Tree-sitter structural graph`,
      }],
      meta: {},
    };
  }
  let semanticEdges = [];
  const diagnostics = [...facts.diagnostics];
  const queryCount = facts.pyrightQueries?.length ?? 0;
  let pyrightStatus = 'not-needed';
  let pyrightFallbackReason = null;

  if (caps.pyrightDisabled) {
    pyrightStatus = 'disabled';
  } else if (!caps.pyrightPath || !PYRIGHT_LANGSERVER) {
    pyrightStatus = 'unavailable';
    if (queryCount > 0) {
      pyrightFallbackReason = 'Pyright unavailable; preserving Python AST & Tree-sitter call resolution';
      diagnostics.push({
        kind: 'engine-fallback',
        engine: 'pyright',
        level: 'info',
        message: pyrightFallbackReason,
      });
    }
  } else if (queryCount === 0) {
    pyrightStatus = 'not-needed';
  } else {
    try {
      const pyright = await Promise.race([resolveWithPyright(input, facts, model), timeout(13000, 'Pyright timed out')]);
      semanticEdges = pyright.edges;
      if (pyright.failedQueries >= queryCount && semanticEdges.length === 0) {
        pyrightStatus = 'failed';
        pyrightFallbackReason = `Pyright failed all ${queryCount} definition queries`;
        diagnostics.push({
          kind: 'engine-fallback',
          engine: 'pyright',
          level: 'warning',
          message: pyrightFallbackReason,
        });
      } else {
        pyrightStatus = 'active';
        if (pyright.failedQueries) {
          diagnostics.push({
            kind: 'engine-partial',
            engine: 'pyright',
            level: 'warning',
            message: `Pyright skipped ${pyright.failedQueries} definition queries after lookup timeouts or errors`,
          });
        }
      }
    } catch (error) {
      pyrightStatus = 'failed';
      pyrightFallbackReason = `Pyright semantic fallback: ${error.message}`;
      diagnostics.push({
        kind: 'engine-fallback',
        engine: 'pyright',
        level: 'warning',
        message: pyrightFallbackReason,
      });
    }
  }
  const edges = new Map();
  // Dedup call edges at the exact call site (source+target+label+file+line) so repeated
  // calls to the same target on different lines each keep their own site. A site-less
  // (source,target,label) key would collapse them to the last line and leave phantom
  // unresolved entries at the other sites. Other labels keep one edge per logical pair.
  const edgeKey = (edge) => edge.label === 'calls'
    ? `${edge.source}\0${edge.target}\0${edge.label}\0${edge.file ?? ''}\0${edge.line ?? ''}`
    : `${edge.source}\0${edge.target}\0${edge.label}`;
  for (const edge of [...facts.edges, ...semanticEdges]) {
    const key = edgeKey(edge);
    const existing = edges.get(key);
    edges.set(key, existing ? mergeEdge(existing, edge) : edge);
  }
  // Suppress unresolved calls only at the exact resolved call site (source + line),
  // not by last-segment name (which would hide a different receiver's unresolved call).
  const resolvedCallSites = new Set([...edges.values()]
    .filter((edge) => edge.label === 'calls')
    .map((edge) => `${edge.source}\0${edge.line ?? ''}`));
  const unresolvedSeen = new Set();
  const unresolved = [];
  for (const entry of facts.unresolved) {
    if (entry.kind === 'call' && resolvedCallSites.has(`${entry.from}\0${entry.line ?? ''}`)) continue;
    const uKey = `${entry.kind}\0${entry.file ?? ''}\0${entry.line ?? ''}\0${entry.name ?? ''}\0${entry.from ?? ''}`;
    if (unresolvedSeen.has(uKey)) continue;
    unresolvedSeen.add(uKey);
    unresolved.push(entry);
  }
  return {
    unavailable: false,
    pythonStatus: 'active',
    pyrightStatus,
    pyrightFallbackReason,
    pyrightUsed: pyrightStatus === 'active',
    nodes: facts.nodes,
    edges: [...edges.values()],
    unresolved,
    diagnostics,
    meta: facts.meta ?? {},
  };
}
