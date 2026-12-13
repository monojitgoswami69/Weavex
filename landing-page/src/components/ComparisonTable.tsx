import React from 'react';

const ROWS = [
  {
    question: 'What else reads this field?',
    search: 'Matches the literal string, including comments, logs, and unrelated identifiers.',
    tests: 'Fails only if a test already asserts the old payload shape.',
    weavex: 'Lists consumers the contract checker resolved across services, and flags when a link remains unresolved.',
  },
  {
    question: 'Which service owns this route?',
    search: 'Leaves you tracing package manifests, mounts, and prefixes manually.',
    tests: 'Does not map application boundaries or service ownership.',
    weavex: 'Groups files into root and nested apps/workers, then maps routes, proxies, and cross-service edges.',
  },
  {
    question: 'Should this commit be blocked?',
    search: 'Shows a raw diff without severity or downstream consumer awareness.',
    tests: 'Blocks only if you run the relevant suite manually or in CI.',
    weavex: 'Strict Git guard exits 1 on CRITICAL or HIGH breaking findings. Advisory mode prints the report and exits 0.',
  },
];

export function ComparisonTable() {
  return (
    <div>
      <div className="compare-grid-head" aria-hidden="true">
        <span>Question</span>
        <span>Text search / diff</span>
        <span>Existing test suite</span>
        <span>Weavex</span>
      </div>
      <div className="compare-list">
        {ROWS.map((row) => (
          <article key={row.question} className="compare-row">
            <div className="compare-cell">
              <span className="compare-mobile-label">Question</span>
              <strong>{row.question}</strong>
            </div>
            <div className="compare-cell">
              <span className="compare-mobile-label">Text search / diff</span>
              <span>{row.search}</span>
            </div>
            <div className="compare-cell">
              <span className="compare-mobile-label">Existing test suite</span>
              <span>{row.tests}</span>
            </div>
            <div className="compare-cell is-weavex">
              <span className="compare-mobile-label">Weavex</span>
              <span>{row.weavex}</span>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
