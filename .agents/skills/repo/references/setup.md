---
type: Agent Skill Reference
title: "Repo setup"
description: "Initialize and repair the HoBo repo environment without widening scope or hiding setup failures."
tags: [hobo, repo, setup, agent-skill]
timestamp: 2026-06-30T00:00:00Z
---

# Repo Setup

Start every repo task by reading `AGENTS.md`, checking `git status --short`, and identifying existing staged or unstaged work. Treat existing changes as user-owned unless you made them in the current task.

## Setup Rules

- Use `pnpm` for all package commands (works on every platform; the shell resolves the right shim).
- Use `pnpm run install:check` when dependency state must be verified.
- Use `pnpm run setup` only for first-run setup or when generated contracts are known stale.
- Do not delete `node_modules`, run `pnpm update`, or prune the pnpm store unless the task explicitly changes dependency or install state.
- Keep agent config mirrored across supported agents when changing `.agents`, `.claude`, `.codex`, `.cursor`, `.mcp.json`, or setup scripts.

## Initialization Flow

1. Verify repository root and current branch.
2. Read the task-specific docs or skill references.
3. Search for existing commands before inventing new scripts.
4. Install only when commands fail from missing dependencies or the task is setup-related.
5. Record setup or tooling behavior in `docs/development/agent-tooling.md` or the nearest maintenance doc.

## Cloud container: getting the pre-commit hook to pass

A fresh cloud container is not the CI image. These steps make the hook's gates
pass; each was needed in more than one session. Never skip the hook
(`--no-verify`, `HOBO_SKIP_HOOKS`) to get past one of them.

1. Put mise's tools first: `export PATH=$HOME/.local/share/mise/shims:$PATH`.
   The system Node is 22 and `mise.toml` pins 24; the WebAssembly JSPI tests
   need 24 (`mise exec -- <command>` also works). If mise is missing, run
   `bash scripts/dev/bootstrap.sh --project-only`.
2. `pnpm install --frozen-lockfile --prefer-offline` in the checkout you commit
   from (not a symlinked `node_modules`).
3. `git fetch --unshallow origin` and `pnpm run agent-plugin:build`:
   `agent-plugin:check` refuses a shallow clone and needs `bin/hobo-mcp.mjs`.
4. Cap the hook on a four-CPU box and keep the harness's options out of tests:
   `export HOBO_RELEVANT_CHECK_CONCURRENCY=2 HOBO_TURBO_CONCURRENCY=2` and
   `unset NODE_OPTIONS`. Timeouts that pass when the test runs alone are load,
   not failures; lower both to 1 and commit again.
5. CUE schema tests need `HOBO_CUE_BIN` pointing at mise's `cue`.
6. After the hook, `git checkout -- mise.lock` if the container's mise rewrote
   it, and check `git config --local --list` for `core.bare=true` or a
   `user.name=Test` that a hook test leaked; reset them before the next commit.
7. Commit from the main checkout or a separate clone
   (`git clone --reference`), not a worktree nested under `.claude/worktrees`.
   Parallel agents each use their own clone and their own message files.
8. `git cherry-pick` and a conflict-free `git merge` commit without the hook:
   merge with `--no-commit`, then commit.
9. The sandbox's `/usr/local/bin/tar` rewrites symlinks that leave the
   archived folder. Fix code that depends on `tar` keeping them; do not call
   another `tar`.
