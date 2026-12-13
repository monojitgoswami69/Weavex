import React from 'react';
import { DocsSidebar } from '@/components/DocsSidebar';

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="container-docs docs-shell">
      <DocsSidebar />
      <article className="docs-article">{children}</article>
    </div>
  );
}
