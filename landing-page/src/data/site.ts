export const SITE = {
  name: 'Weavex',
  packageName: '@monojitgoswami69/weavex',
  packageVersion: '1.0.0-dev.0',
  // Release gate: the package is NOT yet published to npm. Flip to true only
  // after a real publication; all install claims/links key off this flag.
  npmPublished: false,
  websiteUrl: 'https://weavex.mgbuilds.in/',
  githubUrl: 'https://github.com/monojitgoswami69/Weavex',
  npmUrl: 'https://www.npmjs.com/package/@monojitgoswami69/weavex',
  tagline: 'Local-first architecture intelligence & graph explorer',
  description:
    'Weavex maps a repository’s services, routes, and dependencies locally on your machine, then shows blast radius, API contract findings, and affected tests before a change lands.',
} as const;

export const PRIMARY_NAV = [
  { label: 'Home', href: '/' },
  { label: 'Docs', href: '/docs' },
  { label: 'Commands', href: '/docs/commands' },
  { label: 'MCP & Integrations', href: '/docs/mcp-integrations' },
] as const;

export interface DocsNavItem {
  slug: string;
  href: string;
  title: string;
  description: string;
  keywords: string[];
}

export interface DocsNavGroup {
  group: string;
  items: DocsNavItem[];
}

export const DOCS_NAV: DocsNavGroup[] = [
  {
    group: 'Start',
    items: [
      {
        slug: '',
        href: '/docs',
        title: 'Overview',
        description: 'What Weavex does, reading order, and core boundaries.',
        keywords: ['overview', 'intro', 'summary', 'graph', 'local-first'],
      },
      {
        slug: 'getting-started',
        href: '/docs/getting-started',
        title: 'Getting started',
        description: 'Requirements, shortest install, first commands, and check loop.',
        keywords: ['quickstart', 'init', 'status', 'doctor', 'serve', 'requirements', 'node', 'git'],
      },
      {
        slug: 'installation',
        href: '/docs/installation',
        title: 'Installation',
        description: 'Global npm/npx install, building from source, OS notes, and uninstall.',
        keywords: ['npm', 'npx', 'install', 'source', 'explorer', 'link', 'windows', 'macos', 'linux', 'path'],
      },
    ],
  },
  {
    group: 'Use Weavex',
    items: [
      {
        slug: 'configuration',
        href: '/docs/configuration',
        title: 'Configuration',
        description: 'Analysis modes, environment variables, local files, and loopback server.',
        keywords: ['env', 'weavexignore', 'auto', 'structural', 'full', 'WEAVEX_PYTHON_BIN', 'pyright'],
      },
      {
        slug: 'commands',
        href: '/docs/commands',
        title: 'Commands',
        description: 'Every CLI command, positional rule, flag, and exit code verified against src/cli.mjs.',
        keywords: ['cli', 'init', 'status', 'doctor', 'sync', 'watch', 'history', 'impact', 'check', 'guard', 'test', 'diff', 'serve', 'mcp', 'mcp install', 'mcp skills'],
      },
      {
        slug: 'architecture',
        href: '/docs/architecture',
        title: 'Architecture',
        description: 'Indexing pipeline, node groups, edge direction, change impact, Git guards, and Explorer.',
        keywords: ['pipeline', 'tree-sitter', 'sqlite', 'nodes', 'edges', 'impact', 'guards', 'hooks', 'explorer'],
      },
    ],
  },
  {
    group: 'Agents',
    items: [
      {
        slug: 'mcp-integrations',
        href: '/docs/mcp-integrations',
        title: 'MCP & integrations',
        description: 'Stdio MCP tools, pre-init behavior, and safe client configuration writers.',
        keywords: ['mcp', 'codex', 'claude-code', 'opencode', 'cursor', 'antigravity', 'copilot', 'tools', 'stdio'],
      },
      {
        slug: 'skills',
        href: '/docs/skills',
        title: 'Skills',
        description: 'SKILL.md management, generic snippets, and exact per-client paths.',
        keywords: ['skills', 'SKILL.md', 'AGENTS.md', 'claude', 'cursor', 'codex', 'opencode', 'copilot'],
      },
    ],
  },
  {
    group: 'Trust',
    items: [
      {
        slug: 'privacy',
        href: '/docs/privacy',
        title: 'Privacy & limits',
        description: 'What stays local, secret exclusion, MCP boundaries, and static analysis limits.',
        keywords: ['privacy', 'local', 'secrets', 'sanitization', 'security', 'limitations', 'ai'],
      },
      {
        slug: 'troubleshooting',
        href: '/docs/troubleshooting',
        title: 'Troubleshooting',
        description: 'Fix PATH issues, missing Git, stale graphs, Python/Pyright probes, and hook refusals.',
        keywords: ['troubleshooting', 'errors', 'path', 'hooks', 'pyright', 'mcp', 'explorer', 'missing'],
      },
    ],
  },
];

export const FLAT_DOCS = DOCS_NAV.flatMap((g) => g.items);
