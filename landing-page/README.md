# Weavex Website (`landing-page/`)

Standalone Next.js App Router marketing site and documentation for Weavex, styled with a light neobrutalist system adapted from the Yoink reference.

Live site: [https://weavex.mgbuilds.in](https://weavex.mgbuilds.in)

This app is deployed independently on Vercel with **Root Directory** set to `landing-page` and is excluded from the `@monojitgoswami69/weavex` npm tarball.

## Local Development

```sh
cd landing-page
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Type Check & Production Build

```sh
cd landing-page
npm run typecheck
npm run build
npm run start
```

## Vercel Deployment Setup

1. Create or open the Vercel project connected to `https://github.com/monojitgoswami69/Weavex`.
2. In **Project Settings → General → Root Directory**, set it to **`landing-page`**.
3. Keep Framework Preset as **Next.js** (Install Command: `npm install`, Build Command: `npm run build`).
4. Deploy. The root CLI/MCP package (`src/`, `bin/`) and `explorer/` Vite app are unaffected.

## Routes

- `/` — Marketing homepage (interactive contract graph, install tabs, demo terminal, workflow, feature bento, privacy/limits, FAQ)
- `/docs` — Documentation overview
- `/docs/getting-started`
- `/docs/installation`
- `/docs/configuration`
- `/docs/commands`
- `/docs/architecture`
- `/docs/mcp-integrations`
- `/docs/skills`
- `/docs/privacy`
- `/docs/troubleshooting`
