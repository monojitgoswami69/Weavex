import { createInterface } from 'node:readline';
import { analyzeChangeReport, buildChangeReport } from './change-intelligence.mjs';
import { detectGitRenames } from './git-guard.mjs';
import { readEligibleWorktreeFiles } from './intake.mjs';
import { answerQuestion } from './server.mjs';
import { createHeadReader, headRevision, sync, treeFiles } from './sync.mjs';
import { createWorktreeAnalyzer } from './worktree.mjs';

export async function runChat(root, store, question) {
  const readHead = createHeadReader(root, store);
  const history = [];
  const analyzer = createWorktreeAnalyzer({ store });
  let selectedId;
  let headFilesCache = { rev: null, files: {} };

  const getHeadFiles = (rev) => {
    if (!rev || rev === 'UNBORN') return {};
    if (headFilesCache.rev === rev) return headFilesCache.files;
    try {
      const files = treeFiles(root, rev);
      headFilesCache = { rev, files };
      return files;
    } catch {
      return {};
    }
  };

  async function ask(text) {
    const current = await sync(root, store, analyzer);
    const head = await readHead();
    const headRev = headRevision(root);
    const beforeFiles = getHeadFiles(headRev);
    const afterFiles = readEligibleWorktreeFiles(root);
    const renames = headRev !== 'UNBORN' ? detectGitRenames(root, headRev, 'WORKTREE') : [];
    const changeReport = buildChangeReport({
      beforeGraph: head ?? { nodes: [], edges: [], files: {}, unresolved: [], diagnostics: [] },
      afterGraph: current,
      beforeFiles,
      afterFiles,
      base: headRev === 'UNBORN' ? 'UNBORN' : 'HEAD',
      target: 'WORKTREE',
      renames,
    });
    const response = await answerQuestion({ question: text, history, selectedId, revision: 'WORKTREE' }, {
      loadRevision: (revision = 'WORKTREE') => revision === 'HEAD' ? head : revision === 'WORKTREE' ? current : store.load(revision),
      listRevisions: () => store.list(),
      getChangeReport: async () => changeReport,
      getIncomingReport: async () => {
        const transition = store.getMeta?.('last_head_transition') ?? null;
        if (!transition?.previousHead || !transition?.currentHead) return null;
        try {
          const rep = await analyzeChangeReport({
            root,
            store,
            base: transition.previousHead,
            target: transition.currentHead,
          });
          rep.transition = transition;
          return rep;
        } catch {
          return null;
        }
      },
      cachedHeadFiles: beforeFiles,
      cachedWorktreeFiles: afterFiles,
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
