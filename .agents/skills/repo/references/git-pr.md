---
type: Agent Skill Reference
title: "Git and PR flow"
description: "Preserve git history, keep PRs mergeable, and finish with clean status checks and comments resolved."
tags: [hobo, repo, git, pull-request]
timestamp: 2026-06-30T00:00:00Z
---

# Git And PR Flow

Use git as the source of truth for state, ownership, and history.

## Git Rules

- Use `git mv` for tracked moves and renames.
- Use `git status --short` before and after edits.
- Do not delete, reset, checkout, or overwrite user changes unless explicitly asked.
- Do not delete local branches or worktrees unless the task explicitly asks for cleanup.

Follow [PR evidence](../../sdlc/pr-evidence.md) for drafts, updates and handoff. Check the current Artifacts report or accessible fallback before ready or merge.

## Final PR Loop

Apply this loop per PR, bottom up. For a layer above an open PR, substitute its
immediate parent for `origin/main` in merge and validation commands. After the
parent lands, retarget to `main` and repeat with the actual trunk.

1. `git fetch origin`
2. `git merge origin/main` — never rebase a pushed branch, never force-push (`gh stack rebase` /
   `gh stack sync` only for unpushed local layers — see the `sdlc` skill)
3. Resolve conflicts without dropping either side's unrelated work.
   Before pushing, confirm `git fetch origin main && git merge-tree --write-tree origin/main HEAD`
   exits 0. GitHub runs no `pull_request` workflows on a head that conflicts with its base, or on a
   branch moved by the update-branch API, so that head never gets checks or reaches the queue.
   Update PR branches with a local `git merge` and push, never the update-branch API.
   When several agents share one machine, commit with `HOBO_TURBO_CONCURRENCY=1` and
   `HOBO_RELEVANT_CHECK_CONCURRENCY=1` so the pre-commit hook runs the same checks one at a time
   instead of failing on load-induced test timeouts.
4. Run `pnpm run agent:check -- --base=origin/main` for final PR-base validation.
5. Supersession check: compare the changed paths and modes with the proposed carrier and recheck
   both heads before closing a PR. Ancestry alone does not prove its changes survived, and a
   squash merge does not preserve the original commits as ancestors. Keep uncertain work open.
6. Open one small PR per package layer. Link adjacent PRs and target the branch below
   each layer. Validate drafts locally. Keep ready PRs ready and push fixes to the same branch.
7. Request squash merge (`gh pr merge <n> --squash --auto`, or the merge queue configured for
   squash) only when mergeability and required checks are clean. Never rebase-merge. Verify each layer on `main` before advancing the stack. Where only REST
   works, enable it with `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/ccr/auto_merge -f
   merge_method=squash`. While the merge queue or the runners are broken, land through the
   Repository-admin bypass instead, as `AGENTS.md` allows (`ci-change` skill, section 7).
8. Resolve requested changes and actionable comments — leave no open actionable threads.
9. Re-run the narrow relevant gate after repairs, then repeat PR-base validation only when the repair changes branch-level risk.
10. Clean the worktree and archive the thread only when supported by the active client tooling.

## Stacked PRs

Every cross-package feature requires GitHub's official stacked PRs (`gh extension install github/gh-stack`).
Parent agent owns stack topology; subagents do incremental commits on their layer. Full protocol:
`sdlc` skill and companion skill `gh-stack`.

Local agent defaults (also applied by `scripts/dev/install-hooks.mts` / `scripts/agent/setup-tools.sh`):

```bash
git config --local rerere.enabled true
git config --local remote.pushDefault origin
```

## Merge Discipline

Review readiness uses offline evidence. A draft never needs a live provider
account or a deployment. For a changed channel between deployed components,
link the qualification issue while the production observation is pending.

Review and validate changes locally while the PR is a draft. Mark it ready for review
to start GitHub Actions; do not run CI on drafts. If a gate fails, keep the PR ready and
repair the same branch. Do not open another
PR to fix the failing gate.

Queue or merge only after the current ready-state required checks and applicable
release jobs actually pass. Pending, skipped, cancelled, unavailable, or failed
checks are not passes. Never bypass branch protections or required checks, except
through the Repository-admin bypass while the merge queue or the runners are broken (step 7).

Address all review comments before merge. If another merge worker owns the final merge,
report the exact remaining state instead of pretending it shipped.
