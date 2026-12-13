import Link from 'next/link';

export default function NotFound() {
  return (
    <section className="section">
      <div className="container" style={{ maxWidth: '640px' }}>
        <div className="neo-card" style={{ padding: '2rem' }}>
          <span className="kicker">404 · Page not found</span>
          <h1>That route is not in the graph.</h1>
          <p>
            The page you requested does not exist on this site. Jump back to the homepage or browse the Weavex documentation.
          </p>
          <div className="hero-actions" style={{ marginBottom: 0 }}>
            <Link href="/" className="btn btn-cyan">
              Back home
            </Link>
            <Link href="/docs" className="btn">
              Documentation overview
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
