'use client';

import React, { useState } from 'react';
import { CodeBlock } from './CodeBlock';
import { SITE } from '@/data/site';

const INSTALL_MODES = [
  {
    id: 'npm',
    label: 'npm global',
    note: `Verified on npm (${SITE.packageName}@${SITE.packageVersion})`,
    heading: 'Install CLI globally',
    code: `npm install -g ${SITE.packageName}\nweavex --help\nweavex doctor`,
  },
  {
    id: 'npx',
    label: 'npx (zero-install)',
    note: 'Run inside a target repository outside the Weavex clone',
    heading: 'Run directly with npx',
    code: `npx ${SITE.packageName} --help\nnpx ${SITE.packageName} doctor`,
  },
  {
    id: 'source',
    label: 'From source',
    note: 'Clone GitHub repo, build Explorer assets, and link locally',
    heading: 'Clone & link from GitHub',
    code: `git clone ${SITE.githubUrl}.git\ncd Weavex\nnpm ci\nnpm --prefix explorer ci\nnpm run build:explorer\nnpm link`,
  },
] as const;

export function InstallTabs() {
  const [activeId, setActiveId] = useState<(typeof INSTALL_MODES)[number]['id']>('npm');
  const active = INSTALL_MODES.find((m) => m.id === activeId) ?? INSTALL_MODES[0];

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % INSTALL_MODES.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + INSTALL_MODES.length) % INSTALL_MODES.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = INSTALL_MODES.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    const target = INSTALL_MODES[nextIdx];
    setActiveId(target.id);
    document.getElementById(`install-tab-${target.id}`)?.focus();
  }

  return (
    <div className="install-box" aria-label="Install options">
      <div className="install-tabs">
        <div className="tab-list" role="tablist" aria-label="Installation method">
          {INSTALL_MODES.map((mode, idx) => {
            const selected = mode.id === activeId;
            return (
              <button
                key={mode.id}
                id={`install-tab-${mode.id}`}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                aria-controls={`install-panel-${mode.id}`}
                className="tab-btn"
                onClick={() => setActiveId(mode.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                {mode.label}
              </button>
            );
          })}
        </div>
        <span className="install-note">{active.note}</span>
      </div>

      <div
        id={`install-panel-${active.id}`}
        role="tabpanel"
        aria-labelledby={`install-tab-${active.id}`}
      >
        <CodeBlock code={active.code} label={active.heading} flat />
      </div>
    </div>
  );
}
