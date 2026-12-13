# Weavex landing page

Static marketing site and documentation for Weavex. It is not part of the npm package.

## Preview

From the repository root:

```sh
python3 -m http.server 4173 --directory landing-page
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). Docs start at [http://127.0.0.1:4173/docs/](http://127.0.0.1:4173/docs/).

No build step. Pages are HTML, `styles.css`, and `main.js`.

## What is here

- `index.html` — homepage
- `docs/` — getting started, installation, configuration, commands, architecture, MCP, skills, privacy, and troubleshooting
- `assets/weavex-logo.png` — Weavex brand mark
- root favicon files — browser, touch, and Android icons

Command examples match `node src/cli.mjs --help` and the handlers in `src/`. The homepage terminal is labeled demo output.
