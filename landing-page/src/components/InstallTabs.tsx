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

  return (
    <div className="install-box" aria-label="Install options">
      <div className="install-tabs">
        <div className="tab-list" role="tablist" aria-label="Installation method">
          {INSTALL_MODES.map((mode) => {
            const selected = mode.id === activeId;
            return (
              <button
                key={mode.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className="tab-btn"
                onClick={() => setActiveId(mode.id)}
              >
                {mode.label}
              </button>
            );
          })}
        </div>
        <span className="install-note">{active.note}</span>
      </div>

      <div role="tabpanel">
        <CodeBlock code={active.code} label={active.heading} flat />
      </div>
    </div>
  );
}
