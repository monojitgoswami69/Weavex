'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, Terminal } from 'lucide-react';

interface DemoStep {
  short: string;
  command: string;
  output: string[];
}

const STEPS: DemoStep[] = [
  {
    short: 'init',
    command: 'weavex init',
    output: ['Initialized Weavex in /demo/storefront'],
  },
  {
    short: 'status',
    command: 'weavex status',
    output: [
      'Weavex is initialized in /demo/storefront',
      '1 saved revision',
      'Git HEAD: a1b2c3d',
      '128 nodes, 246 edges in WORKTREE',
      '3 unresolved references',
      'Services (3): users-api, web-portal, notify-worker',
      'Last sync: 2026-12-13T07:41:02.184Z',
      'Graph freshness: up to date',
      'Git guard: not installed',
      'Chat provider: not configured (deterministic local search active)',
      'Analysis mode: auto (structural=tree-sitter, typescript=active, python=not-needed, pyright=not-needed)',
    ],
  },
  {
    short: 'serve',
    command: 'weavex serve --port 4173 --no-open',
    output: [
      'Weavex Explorer running at http://127.0.0.1:4173',
      'Repository: /demo/storefront',
      'Press Ctrl+C to stop.',
      'demo: serve stays in the foreground until Ctrl+C. The next prompts are a later shell.',
    ],
  },
  {
    short: 'check',
    command: 'weavex check --explain',
    output: [
      'demo: excerpt shaped like the CLI. A live run can include more symbol findings. Counts are synthetic.',
      '◆ WEAVEX CHECK',
      '',
      'Comparing HEAD → WORKTREE',
      '2 files changed · 2 symbols changed · 2 services affected',
      '',
      'CRITICAL RISK',
      'Potential breaking API contract change: GET /api/users/:id removed "username"',
      '  GET /api/users/:id removed response field `username` (possible rename: `username` → `name`). 3 surviving consumer(s) still read `username` without being updated.',
      '  Affected consumers',
      '    ├── apps/frontend/src/ProfilePage.tsx:5 (reads username)',
      '    ├── apps/frontend/src/UserCard.tsx:6 (reads username)',
      '    └── apps/worker/src/notifications.ts:4 (reads username)',
      '  Remediation: Update consumer reads from `username` to `name` or restore `username` in GET /api/users/:id.',
      '',
      'INFO',
      'Added response field "name" on GET /api/users/:id',
      '  GET /api/users/:id added non-breaking response field `name`.',
      '',
      'Suggested tests',
      '  ✓ tests/users.test.mjs',
      '  ✓ tests/profile.test.mjs',
      '  Run: node --test tests/users.test.mjs tests/profile.test.mjs',
    ],
  },
  {
    short: 'guard',
    command: 'weavex guard install --strict',
    output: [
      'Weavex Guard installed (strict mode)',
      'Hooks directory: /demo/storefront/.git/hooks (default)',
      'Installed hooks: pre-commit',
    ],
  },
  {
    short: 'blocked',
    command: 'git commit -m "rename username to name"',
    output: [
      'demo: the strict hook runs weavex check --staged --strict. The block below is that report.',
      '◆ WEAVEX CHECK',
      '',
      'Comparing HEAD → INDEX',
      '2 files changed · 2 symbols changed · 2 services affected',
      '',
      'CRITICAL RISK',
      'Potential breaking API contract change: GET /api/users/:id removed "username"',
      '  Affected consumers',
      '    ├── apps/frontend/src/ProfilePage.tsx:5 (reads username)',
      '    ├── apps/frontend/src/UserCard.tsx:6 (reads username)',
      '    └── apps/worker/src/notifications.ts:4 (reads username)',
      '',
      'Suggested tests',
      '  ✓ tests/users.test.mjs',
      '  ✓ tests/profile.test.mjs',
      '  Run: node --test tests/users.test.mjs tests/profile.test.mjs',
      '',
      'Run weavex check --explain for details.',
      'demo: strict mode exits 1 on CRITICAL or HIGH findings, so Git does not create the commit.',
    ],
  },
  {
    short: 'repaired',
    command: 'weavex check --staged --strict',
    output: [
      'demo: consumers and tests were updated and staged. This is the follow-up check.',
      '◆ WEAVEX CHECK',
      '',
      'Comparing HEAD → INDEX',
      '5 files changed · 4 symbols changed · 3 services affected',
      '',
      'LOW',
      'Removed response field "username" on GET /api/users/:id (no stale consumers detected)',
      '',
      'Suggested tests',
      '  ✓ tests/users.test.mjs',
      '  ✓ tests/profile.test.mjs',
      '  Run: node --test tests/users.test.mjs tests/profile.test.mjs',
      '',
      'Run weavex check --explain for details.',
      'demo: LOW is not blocking. Strict mode allows the commit when no CRITICAL or HIGH finding remains.',
    ],
  },
  {
    short: 'history',
    command: 'weavex history 2',
    output: [
      'demo: after the repaired commit, history prints full Git SHAs, newest first. These hashes are placeholders.',
      '9f3c1a2b8e4d70c6a5b0e1f2d3c4b5a697887766',
      'a1b2c3d4e5f60718293a4b5c6d7e8f901234abcd',
    ],
  },
];

function toneClass(line: string) {
  if (line.startsWith('demo:')) return 'tone-note';
  if (line.startsWith('CRITICAL')) return 'tone-crit';
  if (line === 'LOW' || line.startsWith('Removed response')) return 'tone-warn';
  if (line === 'INFO' || line.startsWith('Added response')) return 'tone-info';
  if (
    line.startsWith('◆') ||
    line.startsWith('Suggested') ||
    line.startsWith('  ✓') ||
    line.startsWith('  Run:') ||
    line.startsWith('Initialized') ||
    line.startsWith('Weavex Guard installed') ||
    line.startsWith('Graph freshness: up to date') ||
    line.startsWith('Weavex Explorer running')
  ) {
    return 'tone-ok';
  }
  if (line.startsWith('Run weavex') || line.startsWith('  ')) return 'tone-dim';
  return '';
}

export function DemoTerminal() {
  const [reducedMotion, setReducedMotion] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [stepIdx, setStepIdx] = useState(0);
  const [charCount, setCharCount] = useState(0);
  const [lineCount, setLineCount] = useState(0);
  const [completedCount, setCompletedCount] = useState(0);
  const screenRef = useRef<HTMLDivElement | null>(null);

  const transcript = useMemo(
    () => STEPS.map((s) => [`$ ${s.command}`, ...s.output].join('\n')).join('\n\n'),
    [],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const apply = (matches: boolean) => {
      setReducedMotion(matches);
      if (matches) {
        setPlaying(false);
        setCompletedCount(STEPS.length);
        setStepIdx(STEPS.length);
      }
    };
    apply(mq.matches);
    const handler = (e: MediaQueryListEvent) => apply(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  useEffect(() => {
    if (reducedMotion || !playing) return;
    if (stepIdx >= STEPS.length) {
      setPlaying(false);
      return;
    }

    const current = STEPS[stepIdx];
    let delay = 22;

    if (charCount < current.command.length) {
      delay = current.command.length > 28 ? 16 : 24;
      const timer = window.setTimeout(() => setCharCount((c) => c + 1), delay);
      return () => window.clearTimeout(timer);
    }

    if (lineCount < current.output.length) {
      delay = lineCount === 0 ? 150 : 90;
      const timer = window.setTimeout(() => setLineCount((l) => l + 1), delay);
      return () => window.clearTimeout(timer);
    }

    const nextTimer = window.setTimeout(() => {
      const next = stepIdx + 1;
      setCompletedCount(next);
      setStepIdx(next);
      setCharCount(0);
      setLineCount(0);
    }, 450);
    return () => window.clearTimeout(nextTimer);
  }, [reducedMotion, playing, stepIdx, charCount, lineCount]);

  useEffect(() => {
    const el = screenRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [stepIdx, charCount, lineCount, completedCount]);

  function handleJump(targetIndex: number) {
    setReducedMotion(false);
    setCompletedCount(targetIndex);
    setStepIdx(targetIndex);
    setCharCount(STEPS[targetIndex].command.length);
    setLineCount(STEPS[targetIndex].output.length);
    setPlaying(false);
  }

  function handleRestart() {
    if (reducedMotion) return;
    setCompletedCount(0);
    setStepIdx(0);
    setCharCount(0);
    setLineCount(0);
    setPlaying(true);
  }

  const isDone = completedCount >= STEPS.length;
  const activeStep = Math.min(stepIdx, STEPS.length - 1);

  return (
    <div>
      <div className="terminal-shell" aria-label="Interactive Weavex CLI workflow demo">
        <div className="terminal-top">
          <span className="terminal-title">
            <Terminal size={15} strokeWidth={2.5} aria-hidden="true" />
            <span>demo · /demo/storefront</span>
          </span>
          <div style={{ display: 'flex', gap: '0.45rem' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={reducedMotion || isDone}
              aria-label={playing ? 'Pause demo playback' : 'Resume demo playback'}
              onClick={() => setPlaying((p) => !p)}
            >
              {playing ? <Pause size={14} strokeWidth={2.5} aria-hidden="true" /> : <Play size={14} strokeWidth={2.5} aria-hidden="true" />}
              <span>{playing ? 'Pause' : 'Resume'}</span>
            </button>
            <button
              type="button"
              className="btn btn-charcoal btn-sm"
              disabled={reducedMotion}
              onClick={handleRestart}
            >
              <RotateCcw size={14} strokeWidth={2.5} aria-hidden="true" />
              <span>Restart</span>
            </button>
          </div>
        </div>

        <div className="terminal-steps-bar" role="group" aria-label="Jump to demo step">
          {STEPS.map((s, idx) => {
            const isCurrent = idx === activeStep && !isDone;
            return (
              <button
                key={s.short}
                type="button"
                className={`step-pill ${isCurrent ? 'is-active' : ''}`}
                onClick={() => handleJump(idx)}
              >
                {idx + 1}. {s.short}
              </button>
            );
          })}
        </div>

        <div className="terminal-screen" ref={screenRef}>
          {STEPS.map((step, idx) => {
            if (idx > stepIdx) return null;
            const isCurrent = idx === stepIdx && !reducedMotion;
            const shownCommand = isCurrent ? step.command.slice(0, charCount) : step.command;
            const shownLines = isCurrent ? step.output.slice(0, lineCount) : step.output;
            const typing = isCurrent && charCount < step.command.length;

            return (
              <div key={step.short} className="term-cmd-row">
                <div className="term-line">
                  <span className="term-prompt">$ </span>
                  <span className="term-cmd">{shownCommand}</span>
                  {typing ? <span className="term-cursor" aria-hidden="true" /> : null}
                </div>
                {shownLines.map((line, lIdx) => (
                  <div
                    key={`${step.short}-${lIdx}`}
                    className={`term-line ${line === '' ? 'blank' : toneClass(line)}`}
                  >
                    {line}
                  </div>
                ))}
              </div>
            );
          })}
        </div>

        <div className="terminal-bottom">
          <div
            className="progress-track"
            role="progressbar"
            aria-label="Demo playback progress"
            aria-valuemin={0}
            aria-valuemax={STEPS.length}
            aria-valuenow={completedCount}
          >
            <div
              className="progress-fill"
              style={{ width: `${(completedCount / STEPS.length) * 100}%` }}
            />
          </div>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.75rem', fontWeight: 700 }}>
            {isDone
              ? `Complete · ${STEPS.length} / ${STEPS.length}`
              : `${STEPS[activeStep].command} · ${activeStep + 1} / ${STEPS.length}`}
          </span>
        </div>
      </div>

      {reducedMotion ? (
        <p style={{ marginTop: '0.65rem', fontWeight: 700 }}>
          Reduced motion is enabled, so the complete demo output is shown statically.
        </p>
      ) : null}

      <details className="transcript-box" open={reducedMotion}>
        <summary>Read full plain-text demo transcript</summary>
        <pre
          className="code-pre"
          style={{
            marginTop: '0.75rem',
            background: 'var(--code-bg)',
            border: '1.5px solid var(--ink)',
            borderRadius: '6px',
          }}
        >
          <code>{transcript}</code>
        </pre>
      </details>
    </div>
  );
}
