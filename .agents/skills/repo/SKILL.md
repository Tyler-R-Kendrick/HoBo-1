---
name: repo
description: Use when initializing, setting up, searching, changing, validating, committing, opening PRs, deploying, cleaning, or iterating in the HoBo repo. Routes agents through performance-first repo operations, local hybrid retrieval, narrow gates, git history preservation, PR handoff, and workspace cleanup.
---

# Repo

Use this skill for repo lifecycle work. Keep the hot path fast: search before validate, validate changed scope before package scope, validate package scope before repo scope, and use exact or structural tools before broad semantic retrieval.

## First moves

1. Run `git status --short` and preserve existing user or staged changes.
2. Read `AGENTS.md` and the relevant reference below before editing.
3. Use `git mv` for tracked file moves or renames.
4. Search narrowly before opening large files or running gates.
5. Run the narrowest relevant validation first, then explicit PR-base repo gates when the whole branch needs final confidence.

## Reference routing

- Init or setup: read `references/setup.md`.
- Search, retrieval, OKF, memories, `tgrep`, `rg`, `fd`, or `ast-grep`: read `references/search-retrieval.md`.
- Implementation iteration and scope control: read `references/implementation-loop.md`.
- Validation and required gates: read `references/gates.md`.
- Git, PRs, auto-merge, conflicts, comments, or commit hygiene: read `references/git-pr.md`.
- Cleanup, stale refs, worktrees, dependency hygiene, or generated artifacts: read `references/cleanup.md`.
- Deploy or release handoff: read `references/deploy.md`.

## Hard rules

- Do not bypass hooks, checks, merge protections, or status checks. The one exception is the Repository-admin bypass on the main ruleset while the merge queue or the runners are broken (`AGENTS.md`); it never skips hooks.
- Do not run install, update, prune, broad generation, or full unrelated test suites (`pnpm test`, `pnpm run test:unit`, `pnpm run test:all`, `pnpm run check:all`, `pnpm run verify:full`, unfiltered `turbo run test`, or unfiltered root `vitest run`) unless explicitly requested with `HOBO_ALLOW_BROAD_TESTS=1`. Always run only tests related to your changes (`pnpm --filter <pkg> exec vitest run <file>`, `pnpm --filter <pkg> test`, `pnpm run test:changed`, `pnpm run test:affected`, or `pnpm run agent:check -- --staged`); the pre-tool hook enforces this across harnesses.
- Do not use Google products for OKF ingestion or querying by default. Treat OKF as markdown plus frontmatter in git.
- Prefer local hybrid retrieval first. Use cloud or BYOC retrieval only when explicitly requested or already configured.
- Keep one small purpose and at most one workspace package per PR. Stack cross-package features in dependency order, validating each PR against its immediate base. See `references/git-pr.md`.
- Finish each PR targeting main by merging `origin/main` in, running `pnpm run agent:check -- --base=origin/main`, opening or updating the PR, resolving conflicts/checks/comments, cleaning the workspace safely, and archiving the thread only when the client provides a thread-archive tool.
- For iteration or a small post-merge repair, use `pnpm run agent:check` for the latest commit or `pnpm run agent:check -- --staged` before committing. Do not pay for PR-base branch validation repeatedly.
