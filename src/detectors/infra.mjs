import path from 'node:path';
import ts from 'typescript';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { programFor } from '../typescript.mjs';
import { applicationModel } from '../applications.mjs';

const DETECTOR = 'infra';

const ENV_KEY_STRICT_RE = /^[A-Z_][A-Z0-9_]*$/;
const ENV_KEY_JS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FLAG_NAME_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;

const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const YAML_EXTS = new Set(['.yml', '.yaml']);

const K8S_KINDS = new Set(['Deployment', 'Service', 'Ingress', 'CronJob']);

const MEANINGFUL_SCRIPT_EXACT = new Set([
  'build', 'dev', 'start', 'serve', 'preview', 'test', 'lint', 'typecheck',
  'type-check', 'check', 'format', 'migrate', 'generate', 'codegen',
  'compile', 'clean', 'deploy', 'release', 'verify', 'ci', 'prepare',
  'postinstall', 'prebuild', 'postbuild', 'e2e',
]);
const MEANINGFUL_SCRIPT_PREFIX = /^(?:build|dev|start|test|lint|typecheck|type-check|migrate|db|generate|codegen|deploy|e2e|check):/;
const MAX_SCRIPTS_PER_PACKAGE = 25;

const cleanPath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
const baseName = (file) => path.posix.basename(cleanPath(file));
const dirName = (file) => {
  const dir = path.posix.dirname(cleanPath(file));
  return dir === '' ? '.' : dir;
};

const isEnvDotfile = (file) => /^\.env(?:\.|$)/i.test(baseName(file));
const isEnvExampleFile = (file) => /^\.env\.(?:example|sample)$/i.test(baseName(file));

const isConfigFile = (file) => {
  const norm = cleanPath(file);
  return (
    /(?:^|\/)(?:next|vite|eslint|tailwind|webpack|rollup|drizzle|prisma)\.config\.[^/]+$/i.test(norm) ||
    /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/i.test(norm) ||
    /(?:^|\/)jsconfig\.json$/i.test(norm) ||
    /(?:^|\/)pyproject\.toml$/i.test(norm) ||
    /(?:^|\/)src\/config\.[^/]+$/i.test(norm)
  );
};

const detectConfigKind = (file) => {
  const base = baseName(file).toLowerCase();
  if (base.startsWith('next.config')) return 'nextjs';
  if (base.startsWith('vite.config')) return 'vite';
  if (base.startsWith('tsconfig')) return 'typescript';
  if (base === 'jsconfig.json') return 'javascript';
  if (base === 'pyproject.toml') return 'python';
  if (base.startsWith('eslint.config')) return 'eslint';
  if (base.startsWith('tailwind.config')) return 'tailwind';
  if (base.startsWith('webpack.config')) return 'webpack';
  if (base.startsWith('rollup.config')) return 'rollup';
  if (base.startsWith('drizzle.config')) return 'drizzle';
  if (base.startsWith('prisma.config')) return 'prisma';
  return 'app_config';
};

const isDockerfile = (file) => {
  const base = baseName(file);
  return /^Dockerfile(?:\..+)?$/i.test(base) || /\.Dockerfile$/i.test(base);
};

const isComposeFile = (file) => {
  const base = baseName(file).toLowerCase();
  return /^(?:docker-)?compose(?:\.[a-z0-9_-]+)?\.ya?ml$/.test(base);
};

const isWorkflowFile = (file) => {
  const norm = cleanPath(file).toLowerCase();
  return norm.includes('.github/workflows/') && YAML_EXTS.has(path.posix.extname(norm));
};

const isFunctionLike = (node) => (
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node)
);

const isPropertyOrElementEnv = (node) => {
  // process.env
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'env') {
    if (ts.isIdentifier(node.expression) && node.expression.text === 'process') return 'process.env';
    if (ts.isIdentifier(node.expression) && node.expression.text === 'Bun') return 'Bun.env';
    if (ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.expression.name.text === 'meta') {
      return 'import.meta.env';
    }
  }
  return null;
};

const getStringLiteralText = (node) => {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
};

const stripQuoted = (raw) => {
  const trimmed = String(raw ?? '').trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const stripYamlComment = (line) => {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i);
    }
  }
  return line;
};

const indentOf = (line) => {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') count++;
    else if (line[i] === '\t') count += 2;
    else break;
  }
  return count;
};

const lineAtIndex = (text, index) => {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
};

const stripJsComments = (source) => source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));

const stripPyComments = (line) => {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble && line[i - 1] !== '\\') inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
};

const findEnclosingNodeByLine = (nodesInFile, line) => {
  let best = null;
  for (const node of nodesInFile) {
    if (node.type === 'function' || node.type === 'method') {
      if (Number.isInteger(node.line) && node.line <= line) {
        if (!best || node.line > best.line) best = node;
      }
    }
  }
  return best?.id ?? null;
};

const buildDeclIndex = (builder, file) => {
  const index = new Map();
  for (const node of builder.nodesInFile(file)) {
    if (node.type === 'file' || node.line == null) continue;
    const key = `${node.line}\0${node.name}`;
    let list = index.get(key);
    if (!list) index.set(key, list = []);
    list.push(node);
  }
  return index;
};

const lookupDeclNode = (declIndex, sf, decl) => {
  let name = decl.name && (ts.isIdentifier(decl.name) || ts.isStringLiteral(decl.name) ? decl.name.text : null);
  if (ts.isConstructorDeclaration(decl)) name = 'constructor';
  if (!name && (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl))) {
    const parent = decl.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) name = parent.name.text;
    else if (ts.isBinaryExpression(parent) && parent.right === decl && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isPropertyAccessExpression(parent.left)) name = parent.left.name.text;
    }
  }
  if (!name) return null;
  const mapped = (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) &&
    (ts.isVariableDeclaration(decl.parent) || (ts.isBinaryExpression(decl.parent) && decl.parent.right === decl))
    ? decl.parent
    : decl;
  const line = sf.getLineAndCharacterOfPosition(mapped.getStart(sf)).line + 1;
  const candidates = declIndex.get(`${line}\0${name}`);
  if (!candidates?.length) return null;
  return candidates.find((n) => n.type === 'function' || n.type === 'method') ?? candidates[0];
};

const addEnvNodeAndEdge = (builder, envSet, { name, sourceId, file, line, method }) => {
  if (!name || !ENV_KEY_JS_RE.test(name)) return;
  const id = `env:${name}`;
  envSet.add(id);
  builder.addNode({
    id,
    type: 'env_var',
    name,
  });
  const effectiveSource = sourceId && builder.hasNode(sourceId)
    ? sourceId
    : (file && builder.hasNode(`file:${file}`) ? `file:${file}` : null);
  if (effectiveSource) {
    builder.addEdge({
      source: effectiveSource,
      target: id,
      label: 'uses_env',
      provenance: PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file,
      line,
      method,
      evidence: [makeEvidence({ file, line, detector: DETECTOR, method, provenance: PROVENANCE.EXTRACTED })],
    });
  }
};

const addFlagNodeAndEdge = (builder, flagSet, { name, sourceId, file, line, method }) => {
  if (!name || !FLAG_NAME_RE.test(name)) return;
  const id = `flag:${name}`;
  flagSet.add(id);
  builder.addNode({
    id,
    type: 'feature_flag',
    name,
  });
  const effectiveSource = sourceId && builder.hasNode(sourceId)
    ? sourceId
    : (file && builder.hasNode(`file:${file}`) ? `file:${file}` : null);
  if (effectiveSource) {
    builder.addEdge({
      source: effectiveSource,
      target: id,
      label: 'configured_by',
      provenance: PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file,
      line,
      method,
      evidence: [makeEvidence({ file, line, detector: DETECTOR, method, provenance: PROVENANCE.EXTRACTED })],
    });
  }
};

function scanTsSourceFile(sf, file, builder, envSet, flagSet) {
  const declIndex = buildDeclIndex(builder, file);
  const callerStack = [];

  const detectFlagCall = (callNode) => {
    if (!callNode.arguments?.length) return null;
    const firstArg = getStringLiteralText(callNode.arguments[0]);
    if (!firstArg || !FLAG_NAME_RE.test(firstArg)) return null;
    const expr = callNode.expression;
    if (ts.isIdentifier(expr)) {
      if (expr.text === 'isEnabled' || expr.text === 'useFlag' || expr.text === 'useFeatureFlag' || expr.text === 'isFeatureEnabled') {
        return { name: firstArg, method: expr.text };
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const prop = expr.name.text;
      const recv = ts.isIdentifier(expr.expression) ? expr.expression.text : '';
      if (prop === 'get' && /^(?:featureFlags|flags)$/i.test(recv)) {
        return { name: firstArg, method: `${recv}.get` };
      }
      if (prop === 'isEnabled' && /^(?:featureFlags|flags|launchDarkly|ldClient|posthog)$/i.test(recv)) {
        return { name: firstArg, method: `${recv}.isEnabled` };
      }
      if (prop === 'isFeatureEnabled' && /posthog/i.test(recv)) {
        return { name: firstArg, method: 'posthog.isFeatureEnabled' };
      }
      if ((prop === 'variation' || prop === 'boolVariation') && /(?:ld|launchdarkly)/i.test(recv)) {
        return { name: firstArg, method: `${recv}.${prop}` };
      }
    }
    return null;
  };

  const walk = (node) => {
    const decl = isFunctionLike(node) ? lookupDeclNode(declIndex, sf, node) : null;
    if (decl) callerStack.push(decl);
    const sourceId = callerStack.at(-1)?.id ?? `file:${file}`;

    if (ts.isPropertyAccessExpression(node)) {
      const envSource = isPropertyOrElementEnv(node.expression);
      if (envSource) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        addEnvNodeAndEdge(builder, envSet, {
          name: node.name.text,
          sourceId,
          file,
          line,
          method: envSource,
        });
      }
    } else if (ts.isElementAccessExpression(node)) {
      const envSource = isPropertyOrElementEnv(node.expression);
      if (envSource) {
        const key = getStringLiteralText(node.argumentExpression);
        if (key) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          addEnvNodeAndEdge(builder, envSet, {
            name: key,
            sourceId,
            file,
            line,
            method: `${envSource}[]`,
          });
        }
      }
    } else if (ts.isCallExpression(node)) {
      // Deno.env.get('FOO')
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'get' &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === 'env' &&
        ts.isIdentifier(node.expression.expression.expression) &&
        node.expression.expression.expression.text === 'Deno' &&
        node.arguments.length >= 1
      ) {
        const key = getStringLiteralText(node.arguments[0]);
        if (key) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          addEnvNodeAndEdge(builder, envSet, {
            name: key,
            sourceId,
            file,
            line,
            method: 'Deno.env.get',
          });
        }
      } else {
        const flag = detectFlagCall(node);
        if (flag) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          addFlagNodeAndEdge(builder, flagSet, {
            name: flag.name,
            sourceId,
            file,
            line,
            method: flag.method,
          });
        }
      }
    }

    ts.forEachChild(node, walk);
    if (decl) callerStack.pop();
  };

  walk(sf);
}

function scanJsFallback(source, file, builder, envSet, flagSet) {
  const cleaned = stripJsComments(source);
  const nodesInFile = builder.nodesInFile(file);

  const envPatterns = [
    { re: /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g, method: 'process.env' },
    { re: /\bprocess\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g, method: 'process.env[]' },
    { re: /\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g, method: 'import.meta.env' },
    { re: /\bimport\.meta\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g, method: 'import.meta.env[]' },
    { re: /\bBun\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g, method: 'Bun.env' },
    { re: /\bBun\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g, method: 'Bun.env[]' },
    { re: /\bDeno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g, method: 'Deno.env.get' },
  ];

  for (const { re, method } of envPatterns) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      const line = lineAtIndex(cleaned, match.index);
      const sourceId = findEnclosingNodeByLine(nodesInFile, line) ?? `file:${file}`;
      addEnvNodeAndEdge(builder, envSet, { name: match[1], sourceId, file, line, method });
    }
  }

  const flagPatterns = [
    { re: /\b(isEnabled|useFlag|useFeatureFlag|isFeatureEnabled)\(\s*['"]([A-Za-z0-9_.:/-]{1,80})['"]/g },
    { re: /\b((?:featureFlags|flags)\.get|(?:featureFlags|flags)\.isEnabled|posthog\.isFeatureEnabled|[a-zA-Z_$]*(?:ld|launchDarkly)[a-zA-Z0-9_$]*\.(?:variation|boolVariation))\(\s*['"]([A-Za-z0-9_.:/-]{1,80})['"]/gi },
  ];

  for (const { re } of flagPatterns) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      const line = lineAtIndex(cleaned, match.index);
      const sourceId = findEnclosingNodeByLine(nodesInFile, line) ?? `file:${file}`;
      addFlagNodeAndEdge(builder, flagSet, { name: match[2], sourceId, file, line, method: match[1] });
    }
  }
}

function scanPythonFile(source, file, builder, envSet, flagSet) {
  const nodesInFile = builder.nodesInFile(file);
  const lines = source.split(/\r?\n/);

  const envPatterns = [
    { re: /\bos\.environ\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g, method: 'os.environ[]' },
    { re: /\bos\.environ\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g, method: 'os.environ.get' },
    { re: /\bos\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g, method: 'os.getenv' },
  ];

  const flagPatterns = [
    { re: /\b(is_enabled|is_feature_enabled|feature_flags\.get|posthog\.feature_enabled|[a-zA-Z_]*(?:ld|launchdarkly)[a-zA-Z0-9_]*\.variation)\(\s*['"]([A-Za-z0-9_.:/-]{1,80})['"]/gi },
  ];

  for (let idx = 0; idx < lines.length; idx++) {
    const clean = stripPyComments(lines[idx]);
    if (!clean.trim()) continue;
    const line = idx + 1;
    const sourceId = findEnclosingNodeByLine(nodesInFile, line) ?? `file:${file}`;

    for (const { re, method } of envPatterns) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(clean)) !== null) {
        addEnvNodeAndEdge(builder, envSet, { name: match[1], sourceId, file, line, method });
      }
    }

    for (const { re } of flagPatterns) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(clean)) !== null) {
        addFlagNodeAndEdge(builder, flagSet, { name: match[2], sourceId, file, line, method: match[1] });
      }
    }
  }
}

function scanEnvExampleFile(source, file, builder, envSet) {
  // ONLY extract variable NAMES before '='; immediately discard everything after '='.
  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).replace(/^export\s+/, '').trim();
    if (!ENV_KEY_STRICT_RE.test(key)) continue;
    const id = `env:${key}`;
    envSet.add(id);
    builder.addNode({
      id,
      type: 'env_var',
      name: key,
      metadata: { declaredIn: file },
    });
  }
}

function parseDockerfile(source, file) {
  // Join line continuations while preserving no ENV/ARG values.
  const rawLines = source.split(/\r?\n/);
  const instructions = [];
  let buffer = '';
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.endsWith('\\')) {
      buffer += `${trimmed.slice(0, -1)} `;
      continue;
    }
    buffer += trimmed;
    instructions.push(buffer.trim());
    buffer = '';
  }
  if (buffer.trim()) instructions.push(buffer.trim());

  const baseImages = [];
  const ports = [];
  let workdir = null;
  let cmd = null;
  let entrypoint = null;

  for (const line of instructions) {
    const match = line.match(/^([A-Za-z]+)\s+([\s\S]+)$/);
    if (!match) continue;
    const instr = match[1].toUpperCase();
    const rest = match[2].trim();

    if (instr === 'FROM') {
      const tokens = rest.split(/\s+/).filter((t) => !t.startsWith('--'));
      if (tokens[0]) baseImages.push(tokens[0]);
    } else if (instr === 'EXPOSE') {
      for (const token of rest.split(/\s+/)) {
        if (token) ports.push(token);
      }
    } else if (instr === 'WORKDIR') {
      workdir = rest;
    } else if (instr === 'CMD') {
      cmd = rest.slice(0, 160);
    } else if (instr === 'ENTRYPOINT') {
      entrypoint = rest.slice(0, 160);
    }
    // Intentionally ignore ENV and ARG so secret values are never persisted.
  }

  return { baseImages, ports, workdir, cmd, entrypoint };
}

function parseComposeServices(source) {
  const lines = source.split(/\r?\n/);
  const services = [];
  let inServices = false;
  let servicesIndent = -1;
  let current = null;
  let currentIndent = -1;
  let subSection = null;
  let subIndent = -1;

  for (const raw of lines) {
    const noComment = stripYamlComment(raw);
    const trimmed = noComment.trim();
    if (!trimmed) continue;
    const indent = indentOf(noComment);

    if (!inServices) {
      if (trimmed === 'services:' || /^services:\s*$/.test(trimmed)) {
        inServices = true;
        servicesIndent = indent;
      }
      continue;
    }

    if (indent <= servicesIndent && !trimmed.startsWith('-')) {
      inServices = false;
      current = null;
      subSection = null;
      continue;
    }

    // Service header line
    if (currentIndent === -1 || indent === currentIndent) {
      const svcMatch = trimmed.match(/^([A-Za-z0-9._-]+):\s*$/);
      if (svcMatch && indent > servicesIndent) {
        current = {
          name: svcMatch[1],
          buildContext: null,
          dockerfile: null,
          ports: [],
          dependsOn: [],
        };
        services.push(current);
        currentIndent = indent;
        subSection = null;
        continue;
      }
    }

    if (!current || indent <= currentIndent) continue;

    // Exit subsection if indentation decreased
    if (subSection && indent <= subIndent && !(indent === subIndent && trimmed.startsWith('-'))) {
      subSection = null;
    }

    if (subSection === 'ports' && trimmed.startsWith('-')) {
      const val = stripQuoted(trimmed.slice(1));
      if (val) current.ports.push(val);
      continue;
    }

    if (subSection === 'depends_on') {
      if (trimmed.startsWith('-')) {
        const dep = stripQuoted(trimmed.slice(1));
        if (dep) current.dependsOn.push(dep);
      } else {
        const depMatch = trimmed.match(/^([A-Za-z0-9._-]+):/);
        if (depMatch && indent > subIndent) current.dependsOn.push(depMatch[1]);
      }
      continue;
    }

    if (subSection === 'build') {
      const ctxMatch = trimmed.match(/^context:\s*(.+)$/);
      if (ctxMatch) current.buildContext = stripQuoted(ctxMatch[1]);
      const dfMatch = trimmed.match(/^dockerfile:\s*(.+)$/);
      if (dfMatch) current.dockerfile = stripQuoted(dfMatch[1]);
      continue;
    }

    // Never inspect environment / env_file values
    if (/^environment:|^env_file:/.test(trimmed)) {
      subSection = 'skip';
      subIndent = indent;
      continue;
    }
    if (subSection === 'skip') continue;

    const buildMatch = trimmed.match(/^build:\s*(.*)$/);
    if (buildMatch) {
      if (buildMatch[1]) {
        current.buildContext = stripQuoted(buildMatch[1]);
      } else {
        subSection = 'build';
        subIndent = indent;
      }
      continue;
    }

    if (/^ports:\s*$/.test(trimmed)) {
      subSection = 'ports';
      subIndent = indent;
      continue;
    }

    if (/^depends_on:\s*$/.test(trimmed)) {
      subSection = 'depends_on';
      subIndent = indent;
      continue;
    }
  }

  return services;
}

function parseK8sManifests(source) {
  const docs = source.split(/^---\s*$/m);
  const resources = [];

  for (const doc of docs) {
    if (!/\bapiVersion\s*:/.test(doc) || !/\bkind\s*:/.test(doc)) continue;
    const apiMatch = doc.match(/^apiVersion:\s*(.+)$/m);
    const kindMatch = doc.match(/^kind:\s*(.+)$/m);
    if (!apiMatch || !kindMatch) continue;
    const kind = stripQuoted(kindMatch[1]);
    if (!K8S_KINDS.has(kind)) continue;

    const apiVersion = stripQuoted(apiMatch[1]);
    let name = null;
    let inMetadata = false;
    let metadataIndent = -1;

    for (const raw of doc.split(/\r?\n/)) {
      const noComment = stripYamlComment(raw);
      const trimmed = noComment.trim();
      if (!trimmed) continue;
      const indent = indentOf(noComment);
      if (!inMetadata) {
        if (/^metadata:\s*$/.test(trimmed)) {
          inMetadata = true;
          metadataIndent = indent;
        }
        continue;
      }
      if (indent <= metadataIndent) break;
      const nameMatch = trimmed.match(/^name:\s*(.+)$/);
      if (nameMatch) {
        name = stripQuoted(nameMatch[1]);
        break;
      }
    }

    if (name) {
      resources.push({ kind, apiVersion, name });
    }
  }

  return resources;
}

function parseWorkflow(source, file) {
  const lines = source.split(/\r?\n/);
  let name = path.posix.basename(file, path.posix.extname(file));
  const triggers = [];
  const jobs = [];
  const referencedScripts = new Set();

  let section = null;
  let sectionIndent = -1;
  let currentJob = null;
  let jobIndent = -1;

  for (const raw of lines) {
    const noComment = stripYamlComment(raw);
    const trimmed = noComment.trim();
    if (!trimmed) continue;
    const indent = indentOf(noComment);

    if (indent === 0) {
      const nameMatch = trimmed.match(/^name:\s*(.+)$/);
      if (nameMatch) {
        name = stripQuoted(nameMatch[1]);
        continue;
      }
      const onMatch = trimmed.match(/^on:\s*(.*)$/);
      if (onMatch) {
        const rest = onMatch[1].trim();
        if (rest.startsWith('[') && rest.endsWith(']')) {
          for (const item of rest.slice(1, -1).split(',')) {
            const clean = stripQuoted(item);
            if (clean) triggers.push(clean);
          }
          section = null;
        } else if (rest) {
          triggers.push(stripQuoted(rest));
          section = null;
        } else {
          section = 'on';
          sectionIndent = indent;
        }
        continue;
      }
      if (/^jobs:\s*$/.test(trimmed)) {
        section = 'jobs';
        sectionIndent = indent;
        currentJob = null;
        jobIndent = -1;
        continue;
      }
      section = null;
      continue;
    }

    if (section === 'on' && indent > sectionIndent) {
      if (indent === sectionIndent + 2) {
        const keyMatch = trimmed.match(/^([A-Za-z0-9_-]+):/);
        if (keyMatch) triggers.push(keyMatch[1]);
      }
      continue;
    }

    if (section === 'jobs' && indent > sectionIndent) {
      if (jobIndent === -1 || indent === jobIndent) {
        const jobMatch = trimmed.match(/^([A-Za-z0-9_-]+):\s*$/);
        if (jobMatch) {
          currentJob = { id: jobMatch[1], name: null, runsOn: null };
          jobs.push(currentJob);
          jobIndent = indent;
          continue;
        }
      }
      if (!currentJob) continue;
      const runsOnMatch = trimmed.match(/^runs-on:\s*(.+)$/);
      if (runsOnMatch) {
        currentJob.runsOn = stripQuoted(runsOnMatch[1]);
        continue;
      }
      if (!currentJob.name && indent === jobIndent + 2) {
        const jNameMatch = trimmed.match(/^name:\s*(.+)$/);
        if (jNameMatch) currentJob.name = stripQuoted(jNameMatch[1]);
      }
      // Statically match npm/pnpm/yarn script invocations without storing shell lines.
      const runScriptMatches = trimmed.matchAll(/\b(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+([A-Za-z0-9_.:-]+)\b/g);
      for (const m of runScriptMatches) referencedScripts.add(m[1]);
      if (/\b(?:npm|pnpm|yarn|bun)\s+test\b/.test(trimmed)) referencedScripts.add('test');
    }
  }

  return { name, triggers: [...new Set(triggers)], jobs, referencedScripts: [...referencedScripts] };
}

function resolveContainerId(composeFile, buildContext, dockerfile, containerFiles) {
  const baseDir = dirName(composeFile);
  const ctx = buildContext ? path.posix.normalize(baseDir === '.' ? buildContext : `${baseDir}/${buildContext}`) : baseDir;
  const dfName = dockerfile || 'Dockerfile';
  const candidate = cleanPath(path.posix.normalize(ctx === '.' ? dfName : `${ctx}/${dfName}`));
  if (containerFiles.has(candidate)) return `container:${candidate}`;
  return null;
}

/**
 * Detect infrastructure, configuration, environment variables, feature flags,
 * containers, deployments, CI pipelines, and package build targets.
 *
 * Security guarantee:
 * - Never reads `.env` or `.env.*` except `.env.example` / `.env.sample` key names only.
 * - Never persists secret values, credentials, tokens, or connection strings.
 */
export function detectInfra(files, graph, builder, _options = {}) {
  const envSet = new Set();
  const configSet = new Set();
  const flagSet = new Set();
  const containerFiles = new Set();
  const deploymentSet = new Set();
  const ciSet = new Set();
  const buildTargetsByScript = new Map();
  let buildTargetCount = 0;

  const entries = Object.keys(files ?? {}).sort();
  const program = programFor(graph);
  const cwd = process.cwd();
  const boundaryByRoot = new Map(applicationModel(files, graph).boundaries.map((item) => [item.root, item]));

  // Pass 1: BuildTargets (so CI pipelines can link to them)
  for (const rawFile of entries) {
    const file = cleanPath(rawFile);
    if (baseName(file) !== 'package.json') continue;
    const content = files[rawFile];
    if (typeof content !== 'string') continue;
    let pkg;
    try {
      pkg = JSON.parse(content);
    } catch {
      continue;
    }
    if (!pkg?.scripts || typeof pkg.scripts !== 'object') continue;
    const pkgDir = dirName(file);
    let emittedForPkg = 0;

    for (const scriptName of Object.keys(pkg.scripts)) {
      if (emittedForPkg >= MAX_SCRIPTS_PER_PACKAGE) break;
      if (!MEANINGFUL_SCRIPT_EXACT.has(scriptName) && !MEANINGFUL_SCRIPT_PREFIX.test(scriptName)) continue;
      const id = `build:${pkgDir}:${scriptName}`;
      builder.addNode({
        id,
        type: 'build_target',
        name: scriptName,
        file,
        metadata: {
          scriptName,
          pkgDir,
          packageName: typeof pkg.name === 'string' ? pkg.name : null,
        },
      });
      buildTargetCount++;
      emittedForPkg++;
      let targets = buildTargetsByScript.get(scriptName);
      if (!targets) buildTargetsByScript.set(scriptName, targets = []);
      targets.push(id);

      // Scripts belong to the application that owns the package directory.
      const application = boundaryByRoot.get(pkgDir === '.' ? '' : pkgDir)?.container;
      const ownerCandidates = [
        application,
        builder.nodesInFile(file).find((node) => node.type === 'internal_package')?.id,
        `workspace:${pkgDir}`,
        'repo:root',
      ].filter(Boolean);
      const ownerId = ownerCandidates.find((candidate) => builder.hasNode(candidate));
      if (ownerId) {
        builder.addEdge({
          source: ownerId,
          target: id,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file,
          evidence: [makeEvidence({ file, detector: DETECTOR, method: 'package_scripts', provenance: PROVENANCE.EXTRACTED })],
        });
      }
    }
  }

  // Pass 2: Containers (so deployments can link to them)
  for (const rawFile of entries) {
    const file = cleanPath(rawFile);
    if (!isDockerfile(file)) continue;
    const content = files[rawFile];
    if (typeof content !== 'string') continue;
    const meta = parseDockerfile(content, file);
    const id = `container:${file}`;
    containerFiles.add(file);
    builder.addNode({
      id,
      type: 'container',
      name: baseName(file),
      file,
      metadata: meta,
    });
  }

  // Pass 3: Env vars, configs, feature flags, deployments, CI pipelines
  for (const rawFile of entries) {
    const file = cleanPath(rawFile);

    // STRICT PRIVACY: never read `.env` or `.env.*` except `.env.example`/`.env.sample` key names
    if (isEnvDotfile(file)) {
      if (isEnvExampleFile(file)) {
        const content = files[rawFile];
        if (typeof content === 'string') {
          scanEnvExampleFile(content, file, builder, envSet);
        }
      }
      continue;
    }

    const content = files[rawFile];
    if (typeof content !== 'string') continue;
    const ext = path.posix.extname(file).toLowerCase();

    // Configurations
    if (isConfigFile(file)) {
      const id = `config:${file}`;
      configSet.add(id);
      builder.addNode({
        id,
        type: 'configuration',
        name: baseName(file),
        file,
        metadata: { kind: detectConfigKind(file) },
      });
      if (builder.hasNode(`file:${file}`)) {
        builder.addEdge({
          source: `file:${file}`,
          target: id,
          label: 'contains',
          provenance: PROVENANCE.EXTRACTED,
          detector: DETECTOR,
          file,
          evidence: [makeEvidence({ file, detector: DETECTOR, method: 'config_file', provenance: PROVENANCE.EXTRACTED })],
        });
      }
    }

    // JS/TS env vars & feature flags
    if (JS_EXTS.has(ext)) {
      const sf = program?.getSourceFile(path.resolve(cwd, file));
      if (sf) {
        scanTsSourceFile(sf, file, builder, envSet, flagSet);
      } else {
        scanJsFallback(content, file, builder, envSet, flagSet);
      }
      continue;
    }

    // Python env vars & feature flags
    if (ext === '.py') {
      scanPythonFile(content, file, builder, envSet, flagSet);
      continue;
    }

    // Terraform resources
    if (ext === '.tf') {
      const re = /^resource\s+"([^"]+)"\s+"([^"]+)"/gm;
      let match;
      while ((match = re.exec(content)) !== null) {
        const [, resourceType, resourceName] = match;
        const id = `deploy:${file}:${resourceType}.${resourceName}`;
        deploymentSet.add(id);
        builder.addNode({
          id,
          type: 'deployment',
          name: `${resourceType}.${resourceName}`,
          file,
          line: lineAtIndex(content, match.index),
          metadata: { kind: 'terraform_resource', resourceType },
        });
      }
      continue;
    }

    // YAML: CI workflows, Docker Compose, Kubernetes manifests
    if (YAML_EXTS.has(ext)) {
      if (isWorkflowFile(file)) {
        const wf = parseWorkflow(content, file);
        const id = `ci:${file}`;
        ciSet.add(id);
        builder.addNode({
          id,
          type: 'ci_pipeline',
          name: wf.name,
          file,
          metadata: {
            triggers: wf.triggers,
            jobs: wf.jobs,
          },
        });
        for (const scriptName of wf.referencedScripts) {
          const targets = buildTargetsByScript.get(scriptName);
          if (!targets?.length) continue;
          const label = scriptName.startsWith('build') || scriptName === 'compile' ? 'builds' : 'runs';
          for (const targetId of targets) {
            builder.addEdge({
              source: id,
              target: targetId,
              label,
              provenance: PROVENANCE.EXTRACTED,
              detector: DETECTOR,
              file,
              evidence: [makeEvidence({ file, detector: DETECTOR, method: 'ci_script_ref', provenance: PROVENANCE.EXTRACTED })],
            });
          }
        }
      } else if (isComposeFile(file)) {
        const services = parseComposeServices(content);
        const serviceIds = new Map();
        for (const svc of services) {
          const id = `deploy:${file}:${svc.name}`;
          deploymentSet.add(id);
          serviceIds.set(svc.name, id);
          builder.addNode({
            id,
            type: 'deployment',
            name: svc.name,
            file,
            metadata: {
              kind: 'compose_service',
              buildContext: svc.buildContext,
              dockerfile: svc.dockerfile,
              ports: svc.ports,
              dependsOn: svc.dependsOn,
            },
          });
        }
        for (const svc of services) {
          const sourceId = serviceIds.get(svc.name);
          for (const dep of svc.dependsOn) {
            const targetId = serviceIds.get(dep);
            if (targetId && targetId !== sourceId) {
              builder.addEdge({
                source: sourceId,
                target: targetId,
                label: 'depends_on',
                provenance: PROVENANCE.EXTRACTED,
                detector: DETECTOR,
                file,
                evidence: [makeEvidence({ file, detector: DETECTOR, method: 'compose_depends_on', provenance: PROVENANCE.EXTRACTED })],
              });
            }
          }
          if (svc.buildContext || svc.dockerfile) {
            const containerId = resolveContainerId(file, svc.buildContext, svc.dockerfile, containerFiles);
            if (containerId && builder.hasNode(containerId)) {
              builder.addEdge({
                source: sourceId,
                target: containerId,
                label: 'builds',
                provenance: PROVENANCE.EXTRACTED,
                detector: DETECTOR,
                file,
                evidence: [makeEvidence({ file, detector: DETECTOR, method: 'compose_build', provenance: PROVENANCE.EXTRACTED })],
              });
            }
          }
        }
      } else {
        const k8sResources = parseK8sManifests(content);
        for (const res of k8sResources) {
          const baseId = `deploy:${file}:${res.name}`;
          const id = deploymentSet.has(baseId) ? `deploy:${file}:${res.kind.toLowerCase()}.${res.name}` : baseId;
          deploymentSet.add(id);
          builder.addNode({
            id,
            type: 'deployment',
            name: res.name,
            file,
            metadata: {
              kind: res.kind,
              apiVersion: res.apiVersion,
            },
          });
        }
      }
    }
  }

  return {
    envVars: envSet.size,
    configs: configSet.size,
    featureFlags: flagSet.size,
    containers: containerFiles.size,
    deployments: deploymentSet.size,
    ciPipelines: ciSet.size,
    buildTargets: buildTargetCount,
  };
}
