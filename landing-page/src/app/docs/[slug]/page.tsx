import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DOC_PAGES } from '@/data/docsPages';

interface DocPageProps {
  params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
  return Object.keys(DOC_PAGES).map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: DocPageProps): Promise<Metadata> {
  const { slug } = await params;
  const page = DOC_PAGES[slug];
  if (!page) return { title: 'Not found | Weavex Docs' };
  return {
    title: page.metaTitle,
    description: page.description,
  };
}

export default async function DocSubPage({ params }: DocPageProps) {
  const { slug } = await params;
  const page = DOC_PAGES[slug];
  if (!page) notFound();

  return (
    <>
      {page.render()}
      <nav className="docs-pager" aria-label="Documentation pagination">
        {page.prev ? (
          <Link href={page.prev.href} className="btn">
            ← {page.prev.label}
          </Link>
        ) : (
          <span />
        )}
        {page.next ? (
          <Link href={page.next.href} className="btn btn-cyan">
            {page.next.label} →
          </Link>
        ) : (
          <span />
        )}
      </nav>
    </>
  );
}
