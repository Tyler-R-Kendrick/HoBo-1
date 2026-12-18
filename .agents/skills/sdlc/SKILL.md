---
name: sdlc
description: Implement and validate small single-package pull requests. Stack only dependent cross-package layers and land each stack as one unit. Self-review and land passing changes by default.
---

# SDLC coordinator

A Bindle is an application package. A Yard represents a cloud hosting
provider. Local hosting is the only exception. Use `hobo up` to deploy a
Bindle. For local deployments, `hobo up` sets up hosting automatically.
Use `hobo doctor` to diagnose hosting issues. Keep application names,
configuration and service graphs in the Bindle. Keep CLI commands,
provider selection, platform types and global flags application-independent.
Reject application-specific platform changes during review. For deployments,
check the Bindle, target, HoBo deployment record and running application.

Follow the repository rules in `AGENTS.md` for every task and harness.

Follow [PR evidence](pr-evidence.md) during implementation and `--finish`. Capture local proof for drafts, publish a sanitized report for each layer, then refresh and verify it after changes before ready or merge.

1. Inspect the request, relevant code, and existing tests. Identify each package and base. Keep one small independently testable change per PR, including only necessary shared files. Separate unrelated work.
2. Implement the change directly with self-documenting names, types, and functions. Store plans and design documents in HoBo Linear or another authorized external tool. Keep them and session state files out of the repository.
3. Run only tests related to your changes (file-scoped, package-scoped, `pnpm run test:changed`, `pnpm run test:affected`, or `pnpm run agent:check -- --staged`), never unfiltered full-repo suites unless explicitly requested (`HOBO_ALLOW_BROAD_TESTS=1`). Fix failures before continuing.
4. Use incremental commits. Base each PR on `main` unless it depends on work that has not landed; independent changes are separate PRs on `main`, never layers of one stack. Stack only real dependencies: a cross-package integration uses `gh-stack` with one branch and PR per package layer, dependencies first. Separate commits in one PR do not satisfy this rule.
5. The coordinating agent has standing permission to review its own work and merge each assigned PR without asking again. Review the diff against its immediate base, resolve actionable feedback, and wait for all required checks and independent approvals. Land green stacks as one unit with `pnpm run stack:land -- --apply` unless the user asks to hold them.
6. Report the implemented behavior, validation, and concrete blockers. Deployment, publication, and live trials each require separate authorization.

## Landing

When editing these permissions, run `node --test .agents/skills/sdlc/tests/landing.mts` to verify both harnesses agree with the repository rules.

- A workstream is a single package layer or a repository-only change. Target `main` for the bottom PR and the immediate parent branch for each higher PR. Link the layers. For upper layers set `HOBO_ARCHITECTURE_BASE=<parent>` at commit time and run `pnpm agent:check -- --base=<parent>` before review. If `lint:pr-scope` fails, split by package.
- Mark drafts ready after local review and the required offline checks pass. Use fixtures for provider interactions. A live deployment, production credentials and production observations are never prerequisites for review. Track any pending observation in the qualification issue for the deployed channel.
- CI runs once per stack, on its ready top layer, and validates the whole stack against `main`; validate lower layers locally. Keep each ready PR ready and push fixes to its branch.
- Update a pushed branch by merging its base in (`git merge origin/main` for the bottom PR). Never rebase a pushed branch and never force-push; `gh stack rebase` and `gh stack sync` are only for unpushed local layers.
- Land through `pnpm run stack:land` (preview, then `--apply`). It asks GitHub to merge each stack's top ready layer together with the layers below it (the asynchronous stacked merge, with the merge method the repository allows): every layer shows as merged and the `main`-based PR enters the merge queue, which runs CI once for the unit. Never retarget layers to `main`, land them one at a time, merge `main` into every layer, or rebase-merge: each reruns CI on work that cannot land yet. A draft layer holds itself and the layers above it. Verify the changes on `main` after the unit lands.
- Before opening a pull request and before landing, check for supersession. Ancestry alone does not prove the carrier kept the work: compare the PR's changed paths and modes with the proposed carrier, and recheck both heads before closing. Review distinct stack layers independently and keep any pull request open if the original changes cannot be established or the carrier differs.

```bash
git merge-base --is-ancestor <head> origin/main && echo 'ancestor of main; verify changes'
git merge-base --is-ancestor <head> <other-open-pr-head> && echo 'ancestor of another head; verify changes'
```

- List the session's workstreams before starting: one branch and one pull request each. Use as many layers as the dependency chain requires.
- Merge groups run on `merge_group` from a detached checkout with no `GITHUB_HEAD_REF`; PR CI runs its test shards the same way, so tests must not read the branch name. The queue's merge method is the owner's ruleset setting; never change the ruleset.
- A group that passes the queue's time limit (`CI_TIMEOUT`) drops the pull request and is not rerun; re-queue it once the cause is fixed.
- Automatic supersession runs report candidates without closing them. After reviewing the work and feedback, an explicitly non-dry-run manual dispatch considers exact-head duplicates or work demonstrably retained on `main`, checks that changed paths still match the carrier, and rechecks the snapshots. Distinct stack layers and empty or uncertain comparisons stay open.
- Merges resolve the `scripts/ci/attestation.mts` pins and `docs/ci/errors.md` through the drivers `scripts/dev/ensure-hooks-path.sh` registers. When a driver leaves one conflicted, resolve the rest, then run `node --experimental-strip-types --no-warnings scripts/ci/merge-driver.mts refresh`.
- Merged pull requests do not finish a task; check the delivery goal in `PRODUCT.md` and its evidence.

## `--finish`

`/sdlc --finish` resumes delivery of the current session under the same standing permission. The flag is optional. Commit remaining work, fetch and merge the latest `origin/main` in, resolve conflicts keeping both sides' work, run the supersession check, open or update each layer's pull request, push, review its diff against its immediate base, resolve every actionable review thread, repair real check failures, and land each stack as one unit with `pnpm run stack:land -- --apply`. All required checks and release jobs must pass. If a PR solely repairs a broken merge queue or runners that cannot validate the repair itself, follow the existing repair rule in `AGENTS.md`. No other PR may bypass checks for billing, quota, runner, or other failures.
