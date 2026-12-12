import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PYRIGHT_LANGSERVER = (() => { try { return require.resolve('pyright/langserver.index.js'); } catch { return null; } })();

const PYTHON_HELPER = String.raw`
import ast, json, math, os, symtable, sys

FRAMEWORK_CALL_NAMES = frozenset((
    'include_router', 'register_blueprint', 'add_url_rule',
    'before_request', 'after_request', 'errorhandler',
    'register', 'path', 're_path', 'url', 'include',
    'as_view', 'Depends', 'task', 'shared_task', 'scheduled_job',
))
MAX_META_CALLS_PER_FILE = 250
MAX_META_ASSIGNMENTS_PER_FILE = 100

def dotted_path(n, depth=0):
    if n is None or depth > 12: return None
    if isinstance(n, ast.Name): return n.id
    if isinstance(n, ast.Attribute):
        base = dotted_path(n.value, depth + 1)
        return f'{base}.{n.attr}' if base else None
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

def extract_decorator(dec):
    if isinstance(dec, ast.Call):
        name = dotted_path(dec.func) or type_expr(dec.func)
        if not name: return None
        out = {'name': name}
        args = [v for v in (extract_value(a) for a in dec.args[:12]) if v is not None]
        if args: out['args'] = args
        kwargs = extract_kwargs(dec.keywords)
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
                    if not cn: continue
                    entry = {'target': t.id, 'callName': cn, 'line': stmt.lineno}
                    args = [v for v in (extract_value(a) for a in stmt.value.args[:12]) if v is not None]
                    if args: entry['args'] = args
                    kwargs = extract_kwargs(stmt.value.keywords)
                    if kwargs: entry['kwargs'] = kwargs
                    out.append(entry)
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            if stmt.target.id == 'urlpatterns':
                out.append(collect_urlpatterns_assignment(stmt, stmt.value, False))
            elif isinstance(stmt.value, ast.Call):
                cn = dotted_path(stmt.value.func)
                if cn:
                    entry = {'target': stmt.target.id, 'callName': cn, 'line': stmt.lineno}
                    args = [v for v in (extract_value(a) for a in stmt.value.args[:12]) if v is not None]
                    if args: entry['args'] = args
                    kwargs = extract_kwargs(stmt.value.keywords)
                    if kwargs: entry['kwargs'] = kwargs
                    out.append(entry)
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


files = json.load(sys.stdin)
paths = sorted(p.replace('\\\\', '/').removeprefix('./') for p in files)
sources = {p: str(files[p]) for p in files}
nodes, edges, unresolved, diagnostics, calls = [], [], [], [], []
meta = {}
by_file = {}
root_tables = {}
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
            ret = type_expr(node.returns)
            if ret: fn_entry['returnType'] = ret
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
            class_names.append(name); parent_kind_stack.append('class'); class_meta_stack.append((cls_entry, cls_methods))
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
    by_file[p] = {'tree': tree, 'symbols': local, 'methods': class_methods, 'scopedSymbols': scoped_symbols, 'scopeTables': scope_tables, 'declarationIds': declaration_ids, 'table': root_tables[p]}

# Resolve imports against the supplied Python source tree.
def module_name(p): return p[:-3].replace('/', '.') if p.endswith('.py') else p.replace('/', '.')
def module_candidates(mod):
    if not mod: return []
    base = mod.replace('.', '/')
    return [cand for cand in (base + '.py', base + '/__init__.py') if cand in by_file]
def resolve_module(p, mod, level=0):
    if level:
        # Imports inside __init__.py are relative to that package; imports in
        # ordinary modules are relative to their containing package.
        parts = p.split('/')[:-1]
        package = parts[:max(0, len(parts) - level + 1)]
        mod = '.'.join([x for x in package if x] + ([mod] if mod else []))
    candidates = module_candidates(mod)
    return candidates[0] if candidates else None
def resolve_import_member(target, name):
    # A from-package import binds a real child module when one exists.
    if not target or not target.endswith('/__init__.py'): return None
    package = target[:-len('/__init__.py')]
    for candidate in (package + '/' + name + '.py', package + '/' + name + '/__init__.py'):
        if candidate in by_file: return candidate
    return None

file_ids = {p: 'file:' + p for p in paths}
imports_by_file = {}
for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    tree = data['tree']; imports = {}; file_imports = []
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                target = resolve_module(p, a.name)
                imp_entry = {'kind': 'import', 'module': a.name, 'level': 0, 'names': [{'name': a.name, **({'asname': a.asname} if a.asname else {})}], 'line': n.lineno}
                if target:
                    edges.append({'source': file_ids[p], 'target': file_ids[target], 'label': 'imports', 'provenance': 'RESOLVED'})
                    imports[a.asname or a.name.split('.')[0]] = (target, '*')
                    imp_entry['resolvedFile'] = target
                else: unresolved.append({'file': p, 'line': n.lineno, 'kind': 'import', 'name': a.name})
                file_imports.append(imp_entry)
        elif isinstance(n, ast.ImportFrom):
            target = resolve_module(p, n.module or '', n.level)
            names_list = []
            resolved_members = []
            if target:
                imported_modules = []
                for a in n.names:
                    name_obj = {'name': a.name}
                    if a.asname: name_obj['asname'] = a.asname
                    member_module = resolve_import_member(target, a.name) if a.name != '*' else None
                    if member_module:
                        imported_modules.append(member_module)
                        imports[a.asname or a.name] = (member_module, '*')
                        name_obj['resolvedFile'] = member_module
                        resolved_members.append(member_module)
                    elif a.name != '*': imports[a.asname or a.name] = (target, a.name)
                    names_list.append(name_obj)
                for imported_target in dict.fromkeys(imported_modules or [target]):
                    edges.append({'source': file_ids[p], 'target': file_ids[imported_target], 'label': 'imports', 'provenance': 'RESOLVED'})
            else:
                unresolved.append({'file': p, 'line': n.lineno, 'kind': 'import', 'name': '.' * n.level + (n.module or '')})
                for a in n.names:
                    name_obj = {'name': a.name}
                    if a.asname: name_obj['asname'] = a.asname
                    names_list.append(name_obj)
            imp_entry = {'kind': 'from', 'module': n.module or '', 'level': n.level, 'names': names_list, 'line': n.lineno}
            if len(resolved_members) == 1 and len(names_list) == 1:
                imp_entry['resolvedFile'] = resolved_members[0]
            elif target:
                imp_entry['resolvedFile'] = target
            file_imports.append(imp_entry)
    if file_imports:
        file_imports.sort(key=lambda x: x['line'])
        meta.setdefault(p, {})['imports'] = file_imports
    imports_by_file[p] = imports

# Record calls, route declarations, and simple lexical/module links.
for p in paths:
    data = by_file[p]
    if not data or not isinstance(data, dict): continue
    tree, symbols, methods = data['tree'], data['symbols'], data['methods']
    scope = []; class_stack=[]; owner_stack=[file_ids[p]]; table_stack=[data['table']]
    meta_calls = []
    flask_aliases = []
    flask_literals = {}
    def expr_path(n):
        if isinstance(n, ast.Name): return [n.id]
        if isinstance(n, ast.Attribute):
            base = expr_path(n.value)
            return base + [n.attr] if base else None
        return None
    def record_meta_call(n, owner_id, callee, force=False):
        if len(meta_calls) >= MAX_META_CALLS_PER_FILE or not callee: return
        method = callee[-1]
        if not force and method not in FRAMEWORK_CALL_NAMES: return
        entry = {'scopeId': owner_id, 'method': method, 'line': n.lineno}
        if method == 'add_url_rule' and scope: entry['scope'] = '.'.join(scope)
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
        kwargs = extract_kwargs(n.keywords)
        if kwargs: entry['kwargs'] = kwargs
        if method in ('path', 're_path', 'url'):
            pat = extract_url_pattern(n, method)
            for k in ('route', 'view', 'viewClass', 'include', 'namespace', 'name'):
                if k in pat: entry[k] = pat[k]
        meta_calls.append(entry)
    def scan_meta_expr(expr, owner_id):
        if expr is None or len(meta_calls) >= MAX_META_CALLS_PER_FILE: return
        if isinstance(expr, ast.Call):
            record_meta_call(expr, owner_id, expr_path(expr.func))
        for ch in ast.iter_child_nodes(expr):
            scan_meta_expr(ch, owner_id)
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
            class_stack.append(n.name); scope.append(n.name); owner_stack.append(data['declarationIds'].get(id(n), f'class:{p}:'+'.'.join(scope)))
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
                scan_meta_expr(dec, owner_stack[-1])
            for d in n.args.defaults: scan_meta_expr(d, owner_stack[-1])
            for d in n.args.kw_defaults: scan_meta_expr(d, owner_stack[-1])
            for a in tuple(getattr(n.args, 'posonlyargs', ())) + tuple(n.args.args) + tuple(n.args.kwonlyargs):
                if a.annotation: scan_meta_expr(a.annotation, owner_stack[-1])
            if n.args.vararg and n.args.vararg.annotation: scan_meta_expr(n.args.vararg.annotation, owner_stack[-1])
            if n.args.kwarg and n.args.kwarg.annotation: scan_meta_expr(n.args.kwarg.annotation, owner_stack[-1])
            for ch in n.body: walk(ch)
            if table: table_stack.pop()
            scope.pop(); owner_stack.pop(); return
        if isinstance(n, ast.Call):
            callee = expr_path(n.func)
            if callee:
                owner = owner_stack[-1]
                symbol = None
                try:
                    entry = table_stack[-1].lookup(callee[0])
                    symbol = {'global': entry.is_global(), 'local': entry.is_local(), 'parameter': entry.is_parameter(), 'free': entry.is_free()}
                except KeyError: pass
                calls.append({'file': p, 'from': owner, 'callee': callee, 'line': n.lineno, 'character': max(0, getattr(n.func, 'end_col_offset', 1)-len(callee[-1].encode('utf-8'))), 'name': callee[-1], 'class': class_stack[-1] if class_stack else None, 'scope': '.'.join(scope), 'symbol': symbol})
                record_meta_call(n, owner, callee, force=in_urlpatterns)
        if isinstance(n, (ast.Assign, ast.AnnAssign)):
            value = n.value
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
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
                elif isinstance(target, ast.Attribute) and target.attr == 'view_class':
                    target_name = dotted_path(target)
                    value_name = dotted_path(value)
                    if target_name and value_name:
                        flask_aliases.append({'target': target_name, 'expr': value_name, 'scope': '.'.join(scope), 'line': n.lineno})
        child_urlpatterns = in_urlpatterns or is_urlpatterns_stmt(n)
        for ch in ast.iter_child_nodes(n): walk(ch, child_urlpatterns)
    walk(tree)
    if meta_calls:
        meta.setdefault(p, {})['calls'] = meta_calls
    if flask_aliases:
        meta.setdefault(p, {})['flaskAliases'] = flask_aliases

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
            enclosing = c.get('scope', '').split('.')[:-1]
            while enclosing and not found:
                found = data['scopedSymbols'].get('.'.join(enclosing), {}).get(name, [])
                enclosing.pop()
        elif not symbol or symbol.get('global'):
            found = symbols.get(name, [])
            if not found:
                imp = imports_by_file.get(p, {}).get(name)
                if imp:
                    target_data=by_file.get(imp[0]); found=(target_data.get('symbols',{}).get(imp[1],[]) if isinstance(target_data,dict) else [])
                    if len(found)==1: target=found[0]; provenance='RESOLVED'
        if not target and len(found) == 1: target = found[0]
    elif len(callee) == 2:
        if callee[0] in ('self','cls') and c.get('class'):
            found=data['methods'].get(c['class'],{}).get(callee[1],[])
            if len(found)==1: target=found[0]
        imp=imports_by_file.get(p,{}).get(callee[0])
        if not target and imp and imp[1]=='*':
            target_data=by_file.get(imp[0]); found=(target_data.get('symbols',{}).get(callee[1],[]) if isinstance(target_data,dict) else [])
            if len(found)==1: target=found[0]; provenance='RESOLVED'
        if not target and callee[0] in symbols:
            classes=[x for x in symbols[callee[0]] if x.startswith('class:')]
            if len(classes)==1:
                class_name=classes[0].split(':')[-1]
                found=data['methods'].get(class_name,{}).get(callee[1],[])
                if len(found)==1: target=found[0]
    if target: edges.append({'source': c['from'], 'target': target, 'label': 'calls', 'provenance': provenance})
    else:
        unresolved.append({'file': p, 'line': c['line'], 'kind': 'call', 'name': '.'.join(callee), 'from': c['from']})

# symtable validates module-level symbol tables and helps keep syntax failures explicit.
result={'nodes':nodes,'edges':edges,'unresolved':unresolved,'diagnostics':diagnostics,'pyrightQueries':[c for c in calls if not c.get('route') and len(c.get('callee',[])) > 1][:120],'meta':meta}
print(json.dumps(result, allow_nan=False))
`;

const timeout = (ms, message) => new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(message)), ms); timer.unref?.(); });

function runPythonBinary(executable, files, ms = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-I', '-c', PYTHON_HELPER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    let stdout = '', stderr = '', finished = false;
    const timer = setTimeout(() => { finished = true; child.kill('SIGKILL'); reject(new Error('Python AST analysis timed out')); }, ms);
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; if (stdout.length > 64_000_000) { finished = true; child.kill('SIGKILL'); reject(new Error('Python AST analysis output exceeded 64 MB')); } });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; if (stderr.length > 100_000) child.kill('SIGKILL'); });
    child.on('error', (e) => { if (!finished) { finished = true; clearTimeout(timer); reject(e); } });
    child.stdin.on('error', (e) => { if (!finished && e.code !== 'EPIPE') { finished = true; clearTimeout(timer); child.kill('SIGKILL'); reject(e); } });
    child.on('close', (code) => {
      if (finished) return;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Python AST helper exited ${code}: ${stderr.slice(0, 500)}`));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`Invalid Python AST response: ${e.message}`)); }
    });
    child.stdin.end(JSON.stringify(files));
  });
}

async function runPython(files, ms = 25000) {
  try { return await runPythonBinary('python3', files, ms); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return runPythonBinary('python', files, ms);
  }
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

async function resolveWithPyright(files, facts, overallMs = 12000) {
  const langserver = PYRIGHT_LANGSERVER;
  const root = await mkdtemp(path.join(tmpdir(), 'weavex-python-'));
  let child;
  try {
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
        const target = nodeByFileLine.get(`${name}:${loc.range?.start?.line + 1}`);
        if (target && target !== r.q.from) out.push({ source: r.q.from, target, label: 'calls', provenance: 'RESOLVED' });
      }
    }
    return { edges: out, failedQueries: lookupFailures.length };
  } finally {
    child?.kill('SIGTERM');
    await rm(root, { recursive: true, force: true });
  }
}

/** Analyze an in-memory set of Python files without importing or executing them. */
export async function analyzePython(files) {
  const input = Object.create(null);
  for (const [rawPath, source] of Object.entries(files ?? {})) {
    const file = String(rawPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!file.endsWith('.py')) continue;
    if (file.startsWith('/') || file.split('/').includes('..')) continue;
    input[file] = String(source);
  }
  let facts;
  try { facts = await runPython(input); }
  catch (error) { return { nodes: [], edges: [], unresolved: [], diagnostics: [{ message: error.message }], meta: {} }; }
  let semanticEdges = [];
  const diagnostics = [...facts.diagnostics];
  if (facts.pyrightQueries?.length && PYRIGHT_LANGSERVER) {
    try {
      const pyright = await Promise.race([resolveWithPyright(input, facts), timeout(13000, 'Pyright timed out')]);
      semanticEdges = pyright.edges;
      if (pyright.failedQueries) diagnostics.push({ message: `Pyright skipped ${pyright.failedQueries} definition queries after lookup timeouts or errors` });
    } catch (error) { diagnostics.push({ message: `Pyright semantic fallback: ${error.message}` }); }
  }
  const edges = new Map();
  for (const edge of [...facts.edges, ...semanticEdges]) edges.set(`${edge.source}\0${edge.target}\0${edge.label}`, edge);
  const nodeById = new Map(facts.nodes.map((node) => [node.id, node]));
  const resolvedCalls = new Set([...edges.values()]
    .filter((edge) => edge.label === 'calls')
    .map((edge) => `${edge.source}\0${nodeById.get(edge.target)?.name ?? ''}`));
  const unresolved = facts.unresolved.filter((entry) => !resolvedCalls.has(`${entry.from}\0${entry.name?.split('.').at(-1) ?? ''}`));
  return { nodes: facts.nodes, edges: [...edges.values()], unresolved, diagnostics, meta: facts.meta ?? {} };
}
