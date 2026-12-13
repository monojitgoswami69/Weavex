import { createInterface } from 'node:readline';
import { createHeadReader } from './live-ai.mjs';
import { answerQuestion } from './server.mjs';
import { sync } from './sync.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';

export async function runChat(root, store, question) {
  const readHead = createHeadReader(root, store);
  const history = [];
  const analyzer = createWorktreeAnalyzer({ store });
  let selectedId;
  async function ask(text) {
    const current = await sync(root, store, analyzer);
    const head = await readHead();
    const response = await answerQuestion({ question: text, history, selectedId, revision: 'WORKTREE' }, {
      loadRevision: (revision = 'WORKTREE') => revision === 'HEAD' ? head : revision === 'WORKTREE' ? current : store.load(revision),
      listRevisions: () => store.list(),
    });
    if (response.error) throw new Error(response.error);
    console.log(`[${response.mode}] ${response.answer}`);
    for (const node of response.nodes.slice(0, 6)) {
      console.log(`  • ${node.name} (${node.type}) ${node.file ?? ''}${node.line ? ':' + node.line : ''}`);
    }
    selectedId = response.focusNodeId ?? undefined;
    history.push({ role: 'user', content: text }, { role: 'assistant', content: response.answer });
    if (history.length > 6) history.splice(0, history.length - 6);
  }
  if (question !== undefined) {
    if (!question.trim()) throw new Error('usage: weavex ask "question"');
    return ask(question);
  }
  const input = createInterface({ input: process.stdin, output: process.stdout, prompt: 'weavex › ' });
  console.log('Ask about the current graph. Type /exit to leave.');
  try {
    input.prompt();
    for await (const line of input) {
      const text = line.trim();
      if (text === '/exit' || text === '/quit') break;
      if (text) await ask(text);
      input.prompt();
    }
  } finally { input.close(); }
}
