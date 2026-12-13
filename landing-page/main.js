/* Landing-page behavior. Terminal output is a labeled synthetic demo. */
(function () {
  const STEPS = [
    {
      command: "weavex init",
      output: ["Initialized Weavex in /demo/storefront"],
    },
    {
      command: "weavex status",
      output: [
        "Weavex is initialized in /demo/storefront",
        "1 saved revision",
        "Git HEAD: a1b2c3d",
        "128 nodes, 246 edges in WORKTREE",
        "3 unresolved references",
        "Services (3): users-api, web-portal, notify-worker",
        "Last sync: 2026-12-13T07:41:02.184Z",
        "Graph freshness: up to date",
        "Git guard: not installed",
        "Chat provider: not configured (deterministic local search active)",
        "Analysis mode: auto (structural=tree-sitter, typescript=active, python=not-needed, pyright=not-needed)",
      ],
    },
    {
      command: "weavex serve --port 4173 --no-open",
      output: [
        "Weavex Explorer running at http://127.0.0.1:4173",
        "Repository: /demo/storefront",
        "Press Ctrl+C to stop.",
        "demo: serve stays in the foreground until Ctrl+C. The next prompts are a later shell.",
      ],
    },
    {
      command: "weavex check --explain",
      output: [
        "demo: excerpt shaped like the CLI. A live run can include more symbol findings. Counts are synthetic.",
        "◆ WEAVEX CHECK",
        "",
        "Comparing HEAD → WORKTREE",
        "2 files changed · 2 symbols changed · 2 services affected",
        "",
        "CRITICAL RISK",
        'Potential breaking API contract change: GET /api/users/:id removed "username"',
        "  GET /api/users/:id removed response field `username` (possible rename: `username` → `name`). 3 surviving consumer(s) still read `username` without being updated.",
        "  Affected consumers",
        "    ├── apps/frontend/src/ProfilePage.tsx:5 (reads username)",
        "    ├── apps/frontend/src/UserCard.tsx:6 (reads username)",
        "    └── apps/worker/src/notifications.ts:4 (reads username)",
        "  Remediation: Update consumer reads from `username` to `name` or restore `username` in GET /api/users/:id.",
        "",
        "INFO",
        'Added response field "name" on GET /api/users/:id',
        "  GET /api/users/:id added non-breaking response field `name`.",
        "",
        "Suggested tests",
        "  ✓ tests/users.test.mjs",
        "  ✓ tests/profile.test.mjs",
        "  Run: node --test tests/users.test.mjs tests/profile.test.mjs",
      ],
    },
    {
      command: "weavex guard install --strict",
      output: [
        "Weavex Guard installed (strict mode)",
        "Hooks directory: /demo/storefront/.git/hooks (default)",
        "Installed hooks: pre-commit",
      ],
    },
    {
      command: 'git commit -m "rename username to name"',
      output: [
        "demo: the strict hook runs weavex check --staged --strict. The block below is that report.",
        "◆ WEAVEX CHECK",
        "",
        "Comparing HEAD → INDEX",
        "2 files changed · 2 symbols changed · 2 services affected",
        "",
        "CRITICAL RISK",
        'Potential breaking API contract change: GET /api/users/:id removed "username"',
        "  Affected consumers",
        "    ├── apps/frontend/src/ProfilePage.tsx:5 (reads username)",
        "    ├── apps/frontend/src/UserCard.tsx:6 (reads username)",
        "    └── apps/worker/src/notifications.ts:4 (reads username)",
        "",
        "Suggested tests",
        "  ✓ tests/users.test.mjs",
        "  ✓ tests/profile.test.mjs",
        "  Run: node --test tests/users.test.mjs tests/profile.test.mjs",
        "",
        "Run weavex check --explain for details.",
        "demo: strict mode exits 1 on CRITICAL or HIGH findings, so Git does not create the commit.",
      ],
    },
    {
      command: "weavex check --staged --strict",
      output: [
        "demo: consumers and tests were updated and staged. This is the follow-up check.",
        "◆ WEAVEX CHECK",
        "",
        "Comparing HEAD → INDEX",
        "5 files changed · 4 symbols changed · 3 services affected",
        "",
        "LOW",
        'Removed response field "username" on GET /api/users/:id (no stale consumers detected)',
        "",
        "Suggested tests",
        "  ✓ tests/users.test.mjs",
        "  ✓ tests/profile.test.mjs",
        "  Run: node --test tests/users.test.mjs tests/profile.test.mjs",
        "",
        "Run weavex check --explain for details.",
        "demo: LOW is not blocking. Strict mode allows the commit when no CRITICAL or HIGH finding remains.",
      ],
    },
    {
      command: "weavex history 2",
      output: [
        "demo: after the repaired commit, history prints full Git SHAs, newest first. These hashes are placeholders.",
        "9f3c1a2b8e4d70c6a5b0e1f2d3c4b5a697887766",
        "a1b2c3d4e5f60718293a4b5c6d7e8f901234abcd",
      ],
    },
  ];

  const screen = document.getElementById("demo-screen");
  const pauseBtn = document.getElementById("demo-pause");
  const restartBtn = document.getElementById("demo-restart");
  const progress = document.getElementById("demo-progress");
  const progressFill = document.getElementById("demo-progress-fill");
  const stepLabel = document.getElementById("demo-step-label");
  const transcript = document.getElementById("demo-transcript");
  const transcriptDetails = document.getElementById("demo-transcript-details");
  const motionNote = document.getElementById("demo-motion-note");
  const reduceMq = window.matchMedia("(prefers-reduced-motion: reduce)");

  const player = {
    index: 0,
    mode: "idle",
    char: 0,
    line: 0,
    timer: 0,
    playing: false,
    reduce: reduceMq.matches,
    cmdNode: null,
  };

  function tone(text) {
    if (text.startsWith("demo:")) return "note";
    if (text.startsWith("CRITICAL")) return "crit";
    if (text.startsWith("HIGH")) return "high";
    if (text === "LOW" || text.startsWith("Removed response")) return "warn";
    if (text === "INFO" || text.startsWith("Added response")) return "info";
    if (
      text.startsWith("◆") ||
      text.startsWith("Suggested") ||
      text.startsWith("  ✓") ||
      text.startsWith("  Run:") ||
      text.startsWith("Initialized") ||
      text.startsWith("Weavex Guard installed") ||
      text.startsWith("Graph freshness: up to date") ||
      text.startsWith("Weavex Explorer running")
    ) {
      return "ok";
    }
    if (text.startsWith("Run weavex") || text.startsWith("  ") || text.startsWith("    ")) return "dim";
    return "";
  }

  function transcriptText() {
    return STEPS.map((step) => ["$ " + step.command, ...step.output].join("\n")).join("\n\n");
  }

  if (transcript) transcript.textContent = transcriptText();

  function clearTimer() {
    if (player.timer) {
      window.clearTimeout(player.timer);
      player.timer = 0;
    }
  }

  function scrollScreen() {
    if (screen) screen.scrollTop = screen.scrollHeight;
  }

  function appendOutput(text) {
    const row = document.createElement("div");
    row.className = "term-line" + (text === "" ? " blank" : " " + tone(text));
    row.textContent = text;
    screen.appendChild(row);
  }

  function updateProgress(doneCount) {
    const total = STEPS.length;
    const value = Math.max(0, Math.min(total, doneCount));
    if (progress) {
      progress.setAttribute("aria-valuemax", String(total));
      progress.setAttribute("aria-valuenow", String(value));
      const current = STEPS[Math.min(Math.max(value - 1, 0), total - 1)];
      const label = value === 0 ? "Not started" : value >= total ? "Demo complete" : "Command " + value + " of " + total + ": " + current.command;
      progress.setAttribute("aria-valuetext", label);
    }
    if (progressFill) progressFill.style.width = (value / total) * 100 + "%";
    if (stepLabel) {
      if (value >= total) stepLabel.textContent = "Complete · " + total + " / " + total;
      else if (value === 0) stepLabel.textContent = "Ready · 0 / " + total;
      else stepLabel.textContent = STEPS[value - 1].command + " · " + value + " / " + total;
    }
  }

  function syncControls() {
    if (!pauseBtn) return;
    if (player.reduce) {
      pauseBtn.disabled = true;
      pauseBtn.textContent = "Pause";
      pauseBtn.setAttribute("aria-pressed", "false");
      pauseBtn.title = "Animation is off because reduced motion is requested";
      return;
    }
    pauseBtn.title = "";
    if (player.mode === "done") {
      pauseBtn.disabled = true;
      pauseBtn.textContent = "Pause";
      pauseBtn.setAttribute("aria-pressed", "false");
      return;
    }
    pauseBtn.disabled = false;
    pauseBtn.textContent = player.playing ? "Pause" : "Resume";
    pauseBtn.setAttribute("aria-pressed", player.playing ? "false" : "true");
  }

  function renderStatic() {
    clearTimer();
    player.playing = false;
    player.mode = "done";
    player.cmdNode = null;
    screen.replaceChildren();
    STEPS.forEach((step) => {
      const line = document.createElement("div");
      line.className = "term-line cmd-line";
      const prompt = document.createElement("span");
      prompt.className = "prompt";
      prompt.textContent = "$ ";
      const cmd = document.createElement("span");
      cmd.className = "cmd";
      cmd.textContent = step.command;
      line.append(prompt, cmd);
      screen.appendChild(line);
      step.output.forEach(appendOutput);
    });
    updateProgress(STEPS.length);
    scrollScreen();
    syncControls();
    if (motionNote) motionNote.hidden = !player.reduce;
    if (player.reduce && transcriptDetails) transcriptDetails.open = true;
  }

  function schedule(fn, ms) {
    clearTimer();
    player.timer = window.setTimeout(fn, ms);
  }

  function finish() {
    clearTimer();
    player.playing = false;
    player.mode = "done";
    player.cmdNode = null;
    updateProgress(STEPS.length);
    syncControls();
  }

  function startStep() {
    if (!player.playing || player.reduce) return;
    const step = STEPS[player.index];
    if (!step) {
      finish();
      return;
    }
    player.mode = "type";
    player.char = 0;
    player.line = 0;
    const line = document.createElement("div");
    line.className = "term-line cmd-line";
    const prompt = document.createElement("span");
    prompt.className = "prompt";
    prompt.textContent = "$ ";
    const cmd = document.createElement("span");
    cmd.className = "cmd";
    const cursor = document.createElement("span");
    cursor.className = "cursor";
    line.append(prompt, cmd, cursor);
    screen.appendChild(line);
    player.cmdNode = cmd;
    if (stepLabel) stepLabel.textContent = step.command + " · " + (player.index + 1) + " / " + STEPS.length;
    scrollScreen();
    schedule(typeNext, step.command.length > 28 ? 16 : 24);
  }

  function typeNext() {
    if (!player.playing || player.reduce || player.mode !== "type") return;
    const step = STEPS[player.index];
    player.char += 1;
    player.cmdNode.textContent = step.command.slice(0, player.char);
    scrollScreen();
    if (player.char < step.command.length) {
      schedule(typeNext, step.command.length > 28 ? 16 : 24);
      return;
    }
    const cursor = player.cmdNode.parentElement.querySelector(".cursor");
    if (cursor) cursor.remove();
    player.mode = "lines";
    schedule(lineNext, 160);
  }

  function lineNext() {
    if (!player.playing || player.reduce || player.mode !== "lines") return;
    const step = STEPS[player.index];
    if (player.line < step.output.length) {
      appendOutput(step.output[player.line]);
      player.line += 1;
      scrollScreen();
      schedule(lineNext, 105);
      return;
    }
    player.index += 1;
    player.cmdNode = null;
    updateProgress(player.index);
    if (player.index >= STEPS.length) {
      finish();
      return;
    }
    player.mode = "between";
    schedule(startStep, 480);
  }

  function resume() {
    if (player.reduce || player.mode === "done") return;
    player.playing = true;
    syncControls();
    if (player.mode === "lines") schedule(lineNext, 40);
    else if (player.mode === "type" && player.cmdNode) schedule(typeNext, 40);
    else startStep();
  }

  function restart() {
    clearTimer();
    player.index = 0;
    player.char = 0;
    player.line = 0;
    player.cmdNode = null;
    player.mode = "idle";
    if (!screen) return;
    screen.replaceChildren();
    updateProgress(0);
    if (player.reduce) {
      renderStatic();
      return;
    }
    player.playing = true;
    syncControls();
    startStep();
  }

  if (screen && pauseBtn && restartBtn) {
    pauseBtn.addEventListener("click", () => {
      if (player.reduce || player.mode === "done") return;
      if (player.playing) {
        player.playing = false;
        clearTimer();
        syncControls();
        return;
      }
      resume();
    });
    restartBtn.addEventListener("click", restart);
    if (player.reduce) renderStatic();
    else {
      player.playing = true;
      syncControls();
      startStep();
    }
  }

  function onReduce(event) {
    player.reduce = event.matches;
    if (!screen) return;
    if (player.reduce) renderStatic();
    else if (motionNote) motionNote.hidden = true;
  }
  if (reduceMq.addEventListener) reduceMq.addEventListener("change", onReduce);
  else if (reduceMq.addListener) reduceMq.addListener(onReduce);

  const copyStatus = document.getElementById("copy-status");
  document.querySelectorAll("[data-copy-target]").forEach((button) => {
    button.addEventListener("click", async () => {
      const target = document.getElementById(button.getAttribute("data-copy-target"));
      if (!target) return;
      const text = target.textContent.replace(/^\n+|\n+$/g, "");
      const original = button.textContent;
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch {}
      if (!copied) {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.left = "-9999px";
        document.body.appendChild(area);
        area.select();
        try { copied = document.execCommand("copy"); } catch {}
        area.remove();
      }
      const message = copied ? "Copied" : "Clipboard unavailable";
      button.textContent = message;
      if (copyStatus) copyStatus.textContent = message === "Copied" ? "Copied command" : "Clipboard is unavailable in this browser";
      window.setTimeout(() => {
        button.textContent = original;
      }, 1800);
    });
  });

  const toggle = document.getElementById("nav-toggle");
  const nav = document.getElementById("nav-links");
  function closeNav() {
    if (!nav || !toggle) return;
    nav.classList.remove("is-open");
    toggle.setAttribute("aria-expanded", "false");
    const label = toggle.querySelector(".sr-only");
    if (label) label.textContent = "Menu";
  }
  if (toggle && nav) {
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      const open = nav.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      const label = toggle.querySelector(".sr-only");
      if (label) label.textContent = open ? "Close menu" : "Menu";
    });
    nav.querySelectorAll("a").forEach((link) => link.addEventListener("click", closeNav));
    document.addEventListener("click", (event) => {
      if (!nav.classList.contains("is-open")) return;
      if (nav.contains(event.target) || toggle.contains(event.target)) return;
      closeNav();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && nav.classList.contains("is-open")) {
        closeNav();
        toggle.focus();
      }
    });
  }

  const sectionLinks = Array.from(document.querySelectorAll('.nav-links a[href^="#"]'));
  const sections = sectionLinks
    .map((link) => document.querySelector(link.getAttribute("href")))
    .filter(Boolean);
  if (sections.length && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          sectionLinks.forEach((link) => {
            if (link.getAttribute("href") === "#" + entry.target.id) link.setAttribute("aria-current", "true");
            else link.removeAttribute("aria-current");
          });
        });
      },
      { rootMargin: "-45% 0px -45% 0px", threshold: 0.01 },
    );
    sections.forEach((section) => observer.observe(section));
  }

  const docsSearch = document.getElementById("docs-search");
  if (docsSearch) {
    const links = Array.from(document.querySelectorAll(".docs-side a"));
    const empty = document.getElementById("docs-search-empty");
    docsSearch.addEventListener("input", () => {
      const query = docsSearch.value.trim().toLowerCase();
      let shown = 0;
      links.forEach((link) => {
        const hit = !query || link.textContent.toLowerCase().includes(query);
        link.hidden = !hit;
        if (hit) shown += 1;
      });
      if (empty) empty.hidden = shown !== 0;
    });
  }
})();
