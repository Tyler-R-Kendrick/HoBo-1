# Contributing to HoBo

Contributions implement and verify useful behavior. Keep code self-documenting and keep documentation focused on behavior that exists.

## Before you start

1. Read [`README.md`](./README.md) for project purpose and current state.
2. Read [`AGENTS.md`](./AGENTS.md) before using an AI coding agent in this repo.
3. Inspect the affected implementation and its tests.
4. Complete the requested behavior and verify the relevant user-facing path.

## What belongs here

Good changes usually fall into one of these buckets:

- Working product code, examples, and fixes.
- Tests and validation that exercise observable behavior.
- Current reference documentation, operational guidance, and repository automation.

Out of scope for now:

- Claiming HoBo is production-ready.
- Adding provider credentials, static secrets, or live cloud dependencies to default tests.
- Adding design or planning documents, deferred tasks, or explanatory code comments.

## Required local checks

Use Node.js ≥ 22.6 (CI is 24; `setup` and `pins:*` need `--experimental-strip-types`) and the repo `packageManager` (`pnpm@10.33.4`). Clone with submodules — a GitHub zip without `external/ts-autocode` is incomplete; `pnpm run pins:fetch` completes a clone made without them, `pnpm run pins:status` checks the checkout against its pin offline, and `pnpm run pins:bump ts-autocode <ref>` moves the pin (commit the gitlink it stages with the change that needs it).

```sh
bash scripts/dev/bootstrap.sh --project-only
pnpm install
pnpm exec turbo run build --filter @hobo/bindles-hono --filter @hobo/cli
pnpm test
pnpm run standards:check
pnpm run docs:cli-lint
pnpm run docs:coverage
pnpm run docs:freshness
pnpm exec node scripts/checks/sdk-contracts.ts
```

After merging `main` into a branch that changed dependencies, check the lockfile with `pnpm install --frozen-lockfile`. Git's text merge of `pnpm-lock.yaml` can keep a package entry whose peer suffix names versions `main` already replaced; `pnpm install --lockfile-only --fix-lockfile` rewrites those entries.

Optional local hook:

```sh
pnpm run prepare-hooks
```

For Impeccable live-preview changes, install Playwright's headless shell
(`pnpm exec playwright install chromium-headless-shell`) and run
`node --test scripts/test/impeccable-framework-capture.test.ts`.
The test exercises framework-mounted previews and capture fallback in a browser.
It and `impeccable-session-recovery.test.ts` find the browser by launching it,
skip without one on a developer machine, and fail without one in CI
(`CI=true` or `HOBO_REQUIRE_BROWSER=1`); the `scripts-tests` CI job installs
the headless shell for them. Before, they checked for the full Chromium build,
which CI never installs, and so skipped there.

The Bombadil eval (`apps/cli/test/evals/browser-pages.bombadil.eval.test.ts`)
explores the GitHub App hand-off and secret-capture pages in the full Chromium
build or, as in CI, the headless shell. Its eight explorations run side by side
(about 40 s instead of 68 s), since each mostly waits out its 12 s budget. Run
under the headless shell, which denies clipboard access, it found that the
hand-off page's Copy button left a rejected promise unhandled; Copy now selects
the code instead when the clipboard refuses.

## Documentation rule

Docs must move with code. If you touch code, tests, scripts, workflows, package metadata, hooks, or agent tooling, update the closest relevant documentation in the same pull request.

Follow the [documentation writing and maintenance guidance](./docs/index.md#writing-and-maintaining-docs), then use this checklist:

- README still describes the repo accurately.
- Reference documentation describes the behavior that ships.
- New public commands or examples pass `pnpm run docs:cli-lint`.
- New JavaScript-family implementation files follow the repository's TypeScript standards.

## Licensing of contributions

HoBo is released under the [MIT Licence](./LICENSE), and contributions come in on the
same terms — **inbound equals outbound**. By submitting a contribution you agree that
it is licensed under the MIT Licence in `LICENSE`, and you keep the copyright in your
own work. There is no CLA and no copyright assignment.

Sign off each commit with the [Developer Certificate of Origin](https://developercertificate.org/):

```sh
git commit -s -m "feat(scope): ..."
```

`-s` appends a `Signed-off-by:` trailer using your `user.name` and `user.email`. The
DCO is a statement that you wrote the contribution, or otherwise have the right to
submit it under the project's licence — it is not a copyright transfer.

If you forget, `git commit --amend -s --no-edit` fixes the last commit and
`git rebase --signoff <base>` fixes a branch.

Two rules that keep the licence surface clean:

- **Don't paste code you don't have the right to relicense** — including
  copyleft-licensed code and output you are not permitted to redistribute under MIT.
- **New dependencies must pass `pnpm run licenses:check`**, which enforces the
  permissive allowlist in `scripts/checks/licenses.ts`. If a dependency's licence is
  not listed, raise it in the PR rather than editing the allowlist silently.
  The check also requires `"license": "MIT"` in every workspace manifest, and a
  LICENSE file beside every package that is not `"private": true`, listed in its
  `files` when it has one, so the published tarball carries it. A dual-licensed dependency passes when any term is
  allowed. Only dependencies reachable from a publishable package fail the check;
  development-only ones are reported without failing it. Without
  `node_modules/.pnpm` the dependency half reports SKIPPED rather than passing.

## One package per PR

Keep each PR small enough to review, test and revert independently. Give it one
purpose and change at most one pnpm workspace package, including its tests and
docs. Split unrelated work even within a package. Include shared files such as
the root lockfile only when required by that change. Send standalone repository
tooling or documentation changes in a separate PR. A problem you fix under the
Boy Scout rule in another package gets its own PR too; stack your branch on it
when your change needs the fix.

A vertical feature spanning packages **requires a PR stack**, even for one
issue. For example, introduce a compatible contract in `packages/core` against
`main`, expose it in `packages/sdk` against the core branch, then use it in
`apps/cli` against the SDK branch. Open and link one PR per layer. Keep each
layer working with its dependencies and name the next layer in the description.

The pre-commit hook checks both the index and the cumulative PR diff. Preview
it with `node scripts/checks/pr-scope.mts --staged --base=origin/main`.
If `lint:pr-scope` lists multiple packages, split them onto separate branches.
Separate commits on one branch still count together. For an upper layer, set
`HOBO_ARCHITECTURE_BASE=<parent-branch>` when committing and run
`pnpm agent:check -- --base=<parent-branch>` before review.

A stack lands as one PR: merge each layer into its parent from the top down,
then queue the bottom PR. CI then checks each folded layer on its own. The
commits a layer adds, and any change made while merging it, must stay within
one package.

## Pull request expectations

Use offline checks and fixtures to validate drafts. Advance the draft after
local review and required checks pass, even when live evidence is pending.
For a changed channel between deployed components, link the qualification
issue. Record the observation there after an authorized deployment.

Mark each layer ready once it is reviewed and passes its local checks; a
stacked layer keeps targeting its parent. PR CI runs once per stack, on its
ready top layer, and validates the whole stack against `main`; lower layers
are validated locally. Do not retarget layers to `main`,
land them one at a time, or merge `main` into every layer: each of those
reruns CI on work that cannot land yet. `pnpm run stack:land` lands every
stack as one unit. It asks GitHub to merge the top ready layer with its
stack (the asynchronous stacked merge): GitHub merges each layer into the one
below, marks it merged, and queues the `main`-based PR, which runs CI once
for the whole unit. It previews by default; add `--apply` to land, `--pr=N`
for one stack and `--max=N` to cap the layers. A draft layer holds itself and
everything above it. When a layer is not a descendant of the layer below it,
`stack:land` lands the layers under it first, and that layer becomes the
bottom of the remaining stack. Any other refusal stops before queueing and
names the layer to fix. It merges with merge commits only once both the repository settings and
the `main` ruleset allow them, and squashes otherwise. When only the `main` ruleset
requires squashing, it merges each layer into the one below with a merge commit
itself, top down, and then queues the `main`-based PR alone. The folded layers stay
merge commits, so `lint:pr-scope` checks each layer as one package; a squash would
fold the whole stack into one commit that spans every layer's package. Keep ready PRs ready and fix
failures on the same branch.

Every PR should include:

- Commits signed off with the DCO (`git commit -s`), per [Licensing of contributions](#licensing-of-contributions).
- Purpose and scope.
- Affected behavior and components.
- Tests and validators run.
- Documentation updated, or a clear reason no docs were needed.
- Known limitations and environment constraints.
