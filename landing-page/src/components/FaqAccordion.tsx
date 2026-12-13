'use client';

import React, { useState } from 'react';
import Link from 'next/link';

interface FaqEntry {
  q: string;
  a: React.ReactNode;
}

const FAQS: FaqEntry[] = [
  {
    q: 'Does Weavex need an API key?',
    a: (
      <>
        No. Indexing, contract checks, Explorer visualization, Git guards, and <code>weavex mcp</code> run completely locally with zero API keys or LLM calls. Coding agents connect via MCP and use their own model and chat interface.
      </>
    ),
  },
  {
    q: 'Can Weavex run without Python installed?',
    a: 'Yes. Tree-sitter WASM analyzes JavaScript, TypeScript, JSX, TSX, and Python structurally. Python AST, symtable, and Pyright passes are skipped cleanly when Python is missing.',
  },
  {
    q: 'How do I install the Weavex CLI?',
    a: (
      <>
        Clone from GitHub, build the Explorer, and run <code>npm link</code>. Weavex is <strong>not yet published to npm</strong>; <code>npm install -g @monojitgoswami69/weavex</code> and <code>npx @monojitgoswami69/weavex --help</code> will be available after publication. Details are in <Link href="/docs/installation">Installation</Link>.
      </>
    ),
  },
  {
    q: 'What do auto, structural, and full mean?',
    a: (
      <>
        <code>auto</code> runs Tree-sitter plus any available TypeScript and Python semantic upgrades. <code>structural</code> sticks to Tree-sitter WASM only. <code>full</code> attempts all supplementary engines and reports availability diagnostics.
      </>
    ),
  },
  {
    q: 'Does weavex mcp work before initialization?',
    a: (
      <>
        Yes. The stdio MCP server starts in an empty or uninitialized directory without indexing on connect. <code>get_weavex_status</code>, <code>initialize_weavex</code>, and <code>analyze_repository</code> handle setup explicitly, while graph query tools wait for a saved snapshot.
      </>
    ),
  },
  {
    q: 'Which coding agents are supported for integrations and skills?',
    a: (
      <>
        Codex, Claude Code, OpenCode, Cursor, Antigravity, and GitHub Copilot. Setup never writes silently: it previews every planned change and waits for confirmation (or <code>--yes</code>). See <Link href="/docs/mcp-integrations">MCP &amp; integrations</Link> and <Link href="/docs/skills">Skills</Link>.
      </>
    ),
  },
  {
    q: 'Does Weavex modify project source files?',
    a: (
      <>
        Graph and check commands never edit source files. Git guards only install shell hook wrappers under <code>.git/hooks</code> (preserving existing shell hooks), and integration/skill setup only updates approved client configs with <code>.bak</code> backups.
      </>
    ),
  },
];

export function FaqAccordion() {
  const [openIndex, setOpenIndex] = useState<number | null>(0);

  return (
    <div className="faq-list">
      {FAQS.map((item, idx) => {
        const isOpen = openIndex === idx;
        const triggerId = `faq-trigger-${idx}`;
        const panelId = `faq-panel-${idx}`;
        return (
          <div key={item.q} className="faq-item">
            <button
              id={triggerId}
              type="button"
              className="faq-trigger"
              aria-expanded={isOpen}
              aria-controls={panelId}
              onClick={() => setOpenIndex(isOpen ? null : idx)}
            >
              <span>{item.q}</span>
              <span className="faq-icon" aria-hidden="true">
                {isOpen ? '−' : '+'}
              </span>
            </button>
            {isOpen ? (
              <div id={panelId} role="region" aria-labelledby={triggerId} className="faq-panel">
                <p>{item.a}</p>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
