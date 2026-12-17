#!/bin/sh
# Weavex Git Guard for Claude Code — PreToolUse hook on Bash `git commit` calls.
#
# Runs the deterministic breaking-change gate (`weavex check --strict`) and
# blocks the commit (hook exit 2) when the gate exits non-zero. Non-destructive:
# this script never edits files, never runs tests, and never touches git state.
#
# Exit codes (Claude Code hook contract):
#   0  -> allow the tool call (gate clean, or weavex not installed: warn + allow)
#   2  -> block the tool call; stderr is shown to Claude
#
# The hook fires BEFORE the Bash command runs. For a compound command such as
# `git add -A && git commit -m ...` the index is not populated yet, so the gate
# checks HEAD -> WORKTREE (the files on disk) rather than --staged. This is a
# superset of what will be committed: unrelated unstaged edits can also block.
# For an exact staged-only gate at git level, install the native guard:
#   weavex guard install --strict
set -u

input=$(cat 2>/dev/null || true)

# Fallback filter: Claude Code versions before v2.1.85 ignore the `if` field
# and run this hook on every Bash call. Only act on inputs that mention a
# git commit. (Best-effort substring match; the `if` field does the precise
# subcommand matching on current versions.)
case "$input" in
  *"git commit"*) ;;
  *) exit 0 ;;
esac

if ! command -v weavex >/dev/null 2>&1; then
  echo 'weavex guard: "weavex" CLI not found on PATH; skipping the pre-commit gate. Install Weavex (npm install -g @monojitgoswami69/weavex) and run "weavex init" in this repository to enable it.' >&2
  exit 0
fi

# WEAVEX_GUARD_RUNNING=1 mirrors the native git-guard wrapper: it prevents the
# installed git-level guard from re-entering while this check runs.
output=$(WEAVEX_GUARD_RUNNING=1 weavex check --strict 2>&1)
status=$?

if [ "$status" -ne 0 ]; then
  # On exit 2 Claude Code shows stderr to Claude; re-emit the gate report there.
  printf '%s\n' "$output" >&2
  printf '%s\n' "weavex guard: 'weavex check --strict' exited $status — breaking changes (or a gate error) block this commit. Fix the findings above or version the contract, then re-run /weavex:weavex-review before committing." >&2
  exit 2
fi

exit 0
