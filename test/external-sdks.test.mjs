import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.mjs';

test('external SDK detector emits AI models, invokes_llm, generates_embedding, and ignores unused installed packages', async () => {
  const files = {
    'package.json': JSON.stringify({
      name: 'ai-web',
      type: 'module',
      dependencies: {
        'groq-sdk': '0.9.0',
        '@anthropic-ai/sdk': '0.30.0', // installed but NEVER imported or used
      },
    }),
    'src/chat.ts': [
      'import Groq from "groq-sdk";',
      'const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });',
      'export async function ask(prompt: string) {',
      '  return groq.chat.completions.create({ model: "llama-3.3-70b-versatile", stream: true, messages: [] });',
      '}',
    ].join('\n'),
    'backend/pyproject.toml': '[project]\nname = "ai-py"\ndependencies = ["google-genai", "sentence-transformers", "boto3"]\n',
    'backend/ai.py': [
      'from google import genai',
      'from sentence_transformers import SentenceTransformer',
      'import boto3',
      '',
      'class Service:',
      '    def __init__(self):',
      '        self.client = genai.Client()',
      '        self.embedder = SentenceTransformer("all-MiniLM-L6-v2")',
      '        self.s3 = boto3.client("s3")',
      '    def run(self):',
      '        return self.client.models.generate_content(model="gemini-2.0-flash", contents="hi")',
      '    def embed(self, text):',
      '        return self.embedder.encode(text)',
      '    def sign(self):',
      '        return self.s3.generate_presigned_url("get_object")',
    ].join('\n'),
  };

  const graph = await analyze(files);
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));

  assert.ok(nodes.has('external_api:groq'), 'used Groq provider node');
  assert.ok(nodes.has('ai_model:groq:llama-3.3-70b-versatile'), 'Groq model node');
  assert.ok(nodes.has('external_api:gemini'), 'used Gemini provider node');
  assert.ok(nodes.has('ai_model:gemini:gemini-2.0-flash'), 'Gemini model node');
  assert.ok(nodes.has('external_api:huggingface'), 'SentenceTransformer provider node');
  assert.ok(nodes.has('external_api:aws-s3'), 'boto3 S3 provider node');

  // Negative check: unused @anthropic-ai/sdk must NOT produce external_api:anthropic
  assert.ok(!nodes.has('external_api:anthropic'), 'installed-but-unused SDK must never produce usage nodes');

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:src/chat.ts:ask' &&
    e.target === 'ai_model:groq:llama-3.3-70b-versatile' &&
    e.label === 'invokes_llm' &&
    e.metadata?.streaming === true));

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/ai.py:Service.run' &&
    e.target === 'ai_model:gemini:gemini-2.0-flash' &&
    e.label === 'invokes_llm'));

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/ai.py:Service.embed' &&
    e.target === 'ai_model:huggingface:all-MiniLM-L6-v2' &&
    e.label === 'generates_embedding'));

  assert.ok(graph.edges.some((e) =>
    e.source === 'function:backend/ai.py:Service.sign' &&
    e.target === 'external_api:aws-s3' &&
    e.label === 'calls_service'));
});
