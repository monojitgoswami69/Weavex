import path from 'node:path';
import ts from 'typescript';
import { contextOf } from '../contexts.mjs';
import { makeEvidence, PROVENANCE } from '../schema.mjs';
import { syntaxProgramFor } from '../typescript.mjs';

const DETECTOR = 'external';
const JS_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

const JS_PROVIDERS = [
  { pkg: /^@google\/genai(?:\/|$)/, provider: 'gemini', serviceKind: 'ai-provider', ai: true },
  { pkg: /^@google\/generative-ai(?:\/|$)/, provider: 'gemini', serviceKind: 'ai-provider', ai: true },
  { pkg: /^groq-sdk(?:\/|$)/, provider: 'groq', serviceKind: 'ai-provider', ai: true },
  { pkg: /^openai(?:\/|$)/, provider: 'openai', serviceKind: 'ai-provider', ai: true },
  { pkg: /^@anthropic-ai\/sdk(?:\/|$)/, provider: 'anthropic', serviceKind: 'ai-provider', ai: true },
  { pkg: /^sarvamai(?:\/|$)/, provider: 'sarvam', serviceKind: 'ai-provider', ai: true },
  { pkg: /^@huggingface\/transformers(?:\/|$)/, provider: 'huggingface', serviceKind: 'ai-provider', ai: true },
  { pkg: /^(?:ai|@ai-sdk\/[\w-]+)(?:\/|$)/, provider: 'ai-sdk', serviceKind: 'ai-provider', ai: true },
  { pkg: /^@aws-sdk\/client-s3(?:\/|$)/, provider: 'aws-s3', serviceKind: 'storage', ai: false },
  { pkg: /^resend(?:\/|$)/, provider: 'resend', serviceKind: 'email', ai: false },
  { pkg: /^nodemailer(?:\/|$)/, provider: 'nodemailer', serviceKind: 'email', ai: false },
  { pkg: /^@sendgrid\/mail(?:\/|$)/, provider: 'sendgrid', serviceKind: 'email', ai: false },
  { pkg: /^stripe(?:\/|$)/, provider: 'stripe', serviceKind: 'payments', ai: false },
  { pkg: /^googleapis(?:\/|$)/, provider: 'googleapis', serviceKind: 'api', ai: false },
  { pkg: /^google-auth-library(?:\/|$)/, provider: 'google-auth', serviceKind: 'auth', ai: false },
];

const PY_PROVIDERS = [
  { mod: /^google\.genai(?:\.|$)/, provider: 'gemini', serviceKind: 'ai-provider', ai: true },
  { mod: /^google\.generativeai(?:\.|$)/, provider: 'gemini', serviceKind: 'ai-provider', ai: true },
  { mod: /^groq(?:\.|$)/, provider: 'groq', serviceKind: 'ai-provider', ai: true },
  { mod: /^openai(?:\.|$)/, provider: 'openai', serviceKind: 'ai-provider', ai: true },
  { mod: /^anthropic(?:\.|$)/, provider: 'anthropic', serviceKind: 'ai-provider', ai: true },
  { mod: /^sentence_transformers(?:\.|$)/, provider: 'huggingface', serviceKind: 'ai-provider', ai: true },
  { mod: /^transformers(?:\.|$)/, provider: 'huggingface', serviceKind: 'ai-provider', ai: true },
  { mod: /^boto3(?:\.|$)/, provider: 'aws-s3', serviceKind: 'storage', ai: false },
  { mod: /^stripe(?:\.|$)/, provider: 'stripe', serviceKind: 'payments', ai: false },
];

const EMBEDDING_METHODS = new Set([
  'embed', 'embedMany', 'embedContent', 'embed_content', 'batch_embed_contents',
  'encode', 'encode_multi_process', 'createEmbedding',
]);
const LLM_CALL_METHODS = new Set([
  'generateContent', 'generateContentStream', 'generate_content', 'generate_content_stream',
  'generateText', 'streamText', 'generateObject', 'streamObject',
  'create', 'stream', 'sendMessage', 'sendMessageStream', 'send_message',
  'completions', 'chat', 'invoke', 'ainvoke',
]);
const SDK_HTTP_CALL_METHODS = new Set([
  'send', 'getUserInfo', 'verifyIdToken', 'createMail', 'sendMail',
  'put_object', 'get_object', 'delete_object', 'upload_fileobj', 'generate_presigned_url',
  'create_checkout_session',
]);

function jsProviderFor(specifier) {
  return JS_PROVIDERS.find((p) => p.pkg.test(specifier)) ?? null;
}

function pyProviderFor(mod) {
  return PY_PROVIDERS.find((p) => p.mod.test(mod)) ?? null;
}

function buildScopeFinder(builder) {
  const byFile = new Map();
  for (const [file, list] of builder.byFile.entries()) {
    const scopes = list
      .filter((n) => (n.type === 'function' || n.type === 'method' || n.type === 'class') && Number.isInteger(n.line))
      .map((n) => ({
        id: n.id,
        start: n.line,
        end: Number.isInteger(n.endLine) && n.endLine >= n.line ? n.endLine : n.line,
      }))
      .sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start);
    byFile.set(file, scopes);
  }
  return (file, line) => {
    for (const s of byFile.get(file) ?? []) {
      if (line >= s.start && line <= s.end) return s.id;
    }
    return `file:${file}`;
  };
}

function safeModelName(value) {
  const s = String(value ?? '').trim();
  if (!s || s.length > 96 || s.includes(' ') || !/^[A-Za-z0-9._:/-]+$/.test(s)) return null;
  if (/^(?:self|cls|this)\./.test(s) || !/[A-Za-z]/.test(s) || !/[-_/.]/.test(s)) return null;
  return s;
}

/**
 * Statically detect actual usage of external service SDKs (AI/LLM providers,
 * embeddings, storage, email, payments, auth) without counting unused packages.
 */
export function detectExternalServices(files, graph, builder) {
  const counts = { providers: 0, aiModels: 0, invocations: 0, embeddings: 0, services: 0 };
  if (!files || !builder) return counts;

  const input = Object.fromEntries(
    Object.entries(files).map(([f, s]) => [String(f).replace(/\\/g, '/').replace(/^\.\//, ''), String(s ?? '')]),
  );
  const paths = Object.keys(input).sort();
  const program = syntaxProgramFor(input, graph);
  const findScope = buildScopeFinder(builder);
  const addedProviders = new Set();
  const addedModels = new Set();

  const ensureProvider = (provider, serviceKind, file, line) => {
    const id = `external_api:${provider}`;
    if (!builder.hasNode(id) && !addedProviders.has(id)) {
      addedProviders.add(id);
      counts.providers += 1;
    }
    builder.addNode({
      id,
      name: provider,
      type: 'external_api',
      file,
      line,
      metadata: { provider, serviceKind },
    });
    return id;
  };

  const ensureAiModel = (providerId, provider, modelName, file, line) => {
    const clean = safeModelName(modelName);
    if (!clean) return null;
    const id = `ai_model:${provider}:${clean}`;
    if (!builder.hasNode(id) && !addedModels.has(id)) {
      addedModels.add(id);
      counts.aiModels += 1;
    }
    builder.addNode({
      id,
      name: clean,
      type: 'ai_model',
      file,
      line,
      metadata: { provider, model: clean },
    });
    builder.addEdge({
      source: providerId,
      target: id,
      label: 'contains',
      provenance: PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file,
      line,
    });
    return id;
  };

  const emitUsage = ({ source, provider, serviceKind, isAi, modelName, isEmbedding, streaming, toolCall, operation, file, line, detail }) => {
    const ctx = contextOf(graph, file);
    const providerId = ensureProvider(provider, serviceKind, file, line);
    const targetId = isAi && modelName ? (ensureAiModel(providerId, provider, modelName, file, line) ?? providerId) : providerId;
    const label = isAi ? (isEmbedding ? 'generates_embedding' : 'invokes_llm') : 'calls_service';
    builder.addEdge({
      source,
      target: targetId,
      label,
      provenance: modelName ? PROVENANCE.RESOLVED : PROVENANCE.EXTRACTED,
      detector: DETECTOR,
      file,
      line,
      metadata: {
        provider,
        ...(serviceKind ? { serviceKind } : {}),
        ...(operation ? { operation } : {}),
        ...(streaming ? { streaming: true } : {}),
        ...(toolCall ? { toolCall: true } : {}),
        ...(ctx ? { context: ctx } : {}),
      },
      evidence: [makeEvidence({ file, line, detector: DETECTOR, provenance: PROVENANCE.RESOLVED, method: label, detail })],
    });
    if (label === 'invokes_llm') counts.invocations += 1;
    else if (label === 'generates_embedding') counts.embeddings += 1;
    else counts.services += 1;
  };

  // --- JS/TS AST pass ---
  if (program) {
    const cwd = process.cwd();
    for (const file of paths) {
      if (!JS_EXT_RE.test(file)) continue;
      const sf = program.getSourceFile(path.resolve(cwd, file));
      if (!sf) continue;

      const importedProviders = new Map(); // localIdent -> { provider, serviceKind, ai, importedName }
      const constStrings = new Map(); // ident -> literal string (excluding secrets)
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const info = jsProviderFor(stmt.moduleSpecifier.text);
          if (!info) continue;
          const clause = stmt.importClause;
          if (clause?.name) importedProviders.set(clause.name.text, { ...info, importedName: 'default' });
          const bindings = clause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) {
            importedProviders.set(bindings.name.text, { ...info, importedName: '*' });
          } else if (bindings && ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              importedProviders.set(el.name.text, { ...info, importedName: (el.propertyName ?? el.name).text });
            }
          }
        }
      }
      if (!importedProviders.size) continue;

      const clientVars = new Map(); // varName -> provider info
      const clientFactories = new Map(); // fnName -> provider info
      const extractModelFallback = (expr) => {
        if (!expr) return null;
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return safeModelName(expr.text);
        if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
          return extractModelFallback(expr.right) ?? extractModelFallback(expr.left);
        }
        return null;
      };
      const collectFactories = (node) => {
        if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))) {
          const fnName = ts.isFunctionDeclaration(node)
            ? node.name?.text
            : (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : null);
          if (fnName) {
            let returnedProv = null;
            const checkRet = (sub) => {
              if (returnedProv) return;
              if (ts.isNewExpression(sub) && ts.isIdentifier(sub.expression) && importedProviders.has(sub.expression.text)) {
                returnedProv = importedProviders.get(sub.expression.text);
                return;
              }
              ts.forEachChild(sub, checkRet);
            };
            checkRet(node);
            if (returnedProv) clientFactories.set(fnName, returnedProv);
          }
        }
        ts.forEachChild(node, collectFactories);
      };
      collectFactories(sf);

      const scan = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          if (!/key|token|secret|password/i.test(node.name.text)) {
            const m = extractModelFallback(node.initializer);
            if (m) constStrings.set(node.name.text, m);
          }
          if (ts.isNewExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)) {
            const p = importedProviders.get(node.initializer.expression.text);
            if (p) clientVars.set(node.name.text, p);
          } else if (ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) &&
              clientFactories.has(node.initializer.expression.text)) {
            clientVars.set(node.name.text, clientFactories.get(node.initializer.expression.text));
          } else if (ts.isCallExpression(node.initializer) && ts.isPropertyAccessExpression(node.initializer.expression) &&
              node.initializer.expression.name.text === 'getGenerativeModel' &&
              ts.isIdentifier(node.initializer.expression.expression) &&
              clientVars.has(node.initializer.expression.expression.text)) {
            clientVars.set(node.name.text, clientVars.get(node.initializer.expression.expression.text));
          }
        }
        if (ts.isCallExpression(node)) {
          let matchedProvider = null;
          let method = null;
          if (ts.isIdentifier(node.expression) && importedProviders.has(node.expression.text)) {
            matchedProvider = importedProviders.get(node.expression.text);
            method = node.expression.text;
          } else if (ts.isPropertyAccessExpression(node.expression)) {
            method = node.expression.name.text;
            let root = node.expression.expression;
            while (ts.isPropertyAccessExpression(root)) root = root.expression;
            if (ts.isIdentifier(root)) {
              matchedProvider = clientVars.get(root.text) ?? importedProviders.get(root.text) ?? null;
            }
          }
          if (matchedProvider && method && (EMBEDDING_METHODS.has(method) || LLM_CALL_METHODS.has(method) || SDK_HTTP_CALL_METHODS.has(method) || /pipeline|createTransport|send/.test(method))) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            let modelName = null;
            let streaming = /Stream/i.test(method);
            let toolCall = false;
            const arg0 = node.arguments[0];
            if (arg0 && ts.isObjectLiteralExpression(arg0)) {
              for (const prop of arg0.properties) {
                if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
                const pname = prop.name.text;
                if (pname === 'model') {
                  if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
                    modelName = safeModelName(prop.initializer.text);
                  } else if (ts.isIdentifier(prop.initializer)) {
                    modelName = constStrings.get(prop.initializer.text) ?? null;
                  }
                } else if (pname === 'stream' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
                  streaming = true;
                } else if (pname === 'tools') {
                  toolCall = true;
                }
              }
            }
            const isEmbedding = EMBEDDING_METHODS.has(method) || /embedding/i.test(modelName ?? '');
            const operation = isEmbedding ? 'embedding' : (matchedProvider.ai ? (streaming ? 'stream' : 'chat') : method);
            emitUsage({
              source: findScope(file, line),
              provider: matchedProvider.provider,
              serviceKind: matchedProvider.serviceKind,
              isAi: matchedProvider.ai,
              modelName,
              isEmbedding,
              streaming,
              toolCall,
              operation,
              file,
              line,
              detail: `${matchedProvider.provider}.${method}`,
            });
          }
        }
        ts.forEachChild(node, scan);
      };
      scan(sf);
    }
  }

  // --- Python AST pass via graph._pythonMeta ---
  for (const [file, meta] of Object.entries(graph._pythonMeta ?? {})) {
    const importedByName = new Map();
    for (const imp of meta.imports ?? []) {
      const mod = String(imp.module ?? '');
      for (const n of imp.names ?? []) {
        const fullMod = imp.kind === 'from' && mod ? `${mod}.${n.name}` : n.name;
        const p = pyProviderFor(fullMod) ?? pyProviderFor(mod);
        if (!p) continue;
        importedByName.set(n.asname ?? n.name.split('.')[0], p);
      }
    }
    if (!importedByName.size) continue;

    const clientExprs = new Map(); // var/attr -> provider info
    const modelBindings = new Map(); // var/attr -> modelName
    for (const assign of meta.assignments ?? []) {
      const cn = String(assign.callName ?? '').split('.')[0];
      const fullCall = String(assign.callName ?? '');
      const prov = importedByName.get(cn) ?? importedByName.get(fullCall.split('.').at(-1));
      if (prov) {
        clientExprs.set(assign.target, prov);
        const ctorModel = safeModelName(assign.kwargs?.model ?? assign.kwargs?.model_name ?? assign.args?.[0]);
        if (ctorModel) modelBindings.set(assign.target, ctorModel);
      }
    }
    for (const aa of meta.attributeAssignments ?? []) {
      const chain = aa.value?.chain ?? [];
      if (!chain.length) continue;
      const prov = importedByName.get(chain[0]) ?? importedByName.get(chain.at(-1));
      if (prov) {
        clientExprs.set(aa.target, prov);
        const ctorModel = safeModelName(aa.value?.kwargs?.model ?? aa.value?.kwargs?.model_name ?? aa.value?.args?.[0]);
        if (ctorModel) modelBindings.set(aa.target, ctorModel);
      }
      if (aa.targetChain?.at(-1)?.includes('model') && typeof aa.value?.args?.[0] === 'string') {
        const m = safeModelName(aa.value.args[0]);
        if (m) modelBindings.set(aa.target, m);
      }
    }

    for (const mc of meta.memberCalls ?? []) {
      const chain = mc.chain ?? [];
      if (chain.length < 2) continue;
      const op = chain.at(-1);
      if (!EMBEDDING_METHODS.has(op) && !LLM_CALL_METHODS.has(op) && !SDK_HTTP_CALL_METHODS.has(op)) continue;

      let prov = null;
      let matchedPrefix = null;
      for (let i = chain.length - 1; i >= 1; i--) {
        const prefix = chain.slice(0, i).join('.');
        if (clientExprs.has(prefix)) { prov = clientExprs.get(prefix); matchedPrefix = prefix; break; }
        if (importedByName.has(prefix)) { prov = importedByName.get(prefix); matchedPrefix = prefix; break; }
      }
      if (!prov) continue;

      const rawModel = mc.kwargs?.model ?? mc.kwargs?.model_name ?? null;
      const modelName = safeModelName(rawModel) ?? (matchedPrefix ? modelBindings.get(matchedPrefix) : null) ?? null;
      const isEmbedding = EMBEDDING_METHODS.has(op) || (prov.provider === 'huggingface' && op === 'encode') || /embedding/i.test(modelName ?? '');
      const streaming = /stream/i.test(op) || mc.kwargs?.stream === true;
      emitUsage({
        source: mc.scopeId || findScope(file, mc.line),
        provider: prov.provider,
        serviceKind: prov.serviceKind,
        isAi: prov.ai,
        modelName,
        isEmbedding,
        streaming,
        toolCall: Boolean(mc.kwargs?.tools),
        operation: isEmbedding ? 'embedding' : (prov.ai ? (streaming ? 'stream' : 'chat') : op),
        file,
        line: mc.line,
        detail: `${prov.provider}.${op}`,
      });
    }
  }

  return counts;
}
