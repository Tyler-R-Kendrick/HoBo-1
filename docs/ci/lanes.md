---
type: Maintenance Note
title: "CI lanes"
description: "How pull-request and merge-group checks run as lanes packed into a few bucket jobs."
tags: [hobo, ci, lanes, performance]
---

# CI lanes

Every check a pull request or merge group needs is a **lane**: `scripts/ci/lanes/<id>.sh`
plus `scripts/ci/lanes/<id>.json`. `scripts/ci/ci-lanes.mts` plans, runs and gates them.

- **Plan** (`ci-lanes.mts plan`): drops lanes for other events, lanes whose `paths` no changed
  file matches, lanes a verified signed local run covers (`jobs`), and lanes whose optional
  `<id>.scope.sh` exits 78. A scope script runs before any bucket exists, with node but no
  `node_modules`; it may print `shards=[…]` to choose shards. With no known base every lane is
  planned. The rest are packed (first-fit decreasing on `seconds`) into as few standard buckets
  as keep each bucket's lane time within `--target-seconds` (default `LANE_BUDGET_SECONDS`, 480:
  the ten-minute `RUN_LIMIT_SECONDS` less two minutes of bucket setup), up to `--max-buckets`
  (default 16). A small change stays in one bucket; a wide one fans out instead of stacking serial
  Turbo lanes. The plan warns about any bucket still over budget, which names a lane that is too
  slow on its own. Standard buckets hold `contents: read` and `packages: read`; a lane that
  needs more goes into one extra privileged job whose permissions are the widest each such lane
  asked for. Each bucket carries the `relay` request its job sends RelayRunner: a bucket with a
  lane that sets `needs.docker` asks for `github: ubuntu-latest`, the rest for `os: linux`, which
  `lane-bucket.yml` sends as the named hosted providers (see [runner order](runner-order.md)). The
  reusable `.github/workflows/lane-bucket.yml` pairs `relay-lane` with `lane`, so each bucket
  job runs on the label its own relay answered (see [runner order](runner-order.md)); `hobo-ci.yml`
  calls it once per planned bucket, and `lanes-privileged` has its own `relay-lanes-privileged`.
- **Estimates**: a lane's `seconds` is what its work took in the job it replaced, less that job's
  checkout, preflight, store restore and install, at the 75th percentile of recent successful runs,
  and its `notes` name the runs; a lane whose old job never did its work in those runs keeps an
  estimate. A sharded lane's `seconds` is one shard's. A lane whose work alone passes the
  budget is split rather than trimmed: `state-machine-verification` runs three shards of the sorted
  skills, `pricing-gate` three (`test/rivet-composed-live.test.ts`, the rest of the
  `@hobo/iac-alchemy-rivet` suite, and the rest of the cone), and `pricing-models` two halves of its model list.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): a bucket job checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once, then runs its lanes:
  non-Turbo lanes concurrently, `turbo: true` lanes one at a time in file order. Each lane gets a
  private `LANE_TMP` and `LANE_ARTIFACTS`; `pricing-models` points the JVM temp directory there too,
  because TLC extracts its standard modules into it and concurrent shards sharing `/tmp` removed
  each other's copies mid-parse. Exit 78 means "not needed for this diff".
  The AWS emulator runner sends both KMS and Batch scenarios to its Moto instance; official-only
  mode skips those Moto-backed scenarios.
- **Gate** (`pr-gate`, the required `PR impact gate`): no repository code, on its relay's label. It
  fails unless the route job succeeded and every planned bucket job succeeded (a bucket job fails
  when any of its lanes fails), then reports its own result under the required check names the
  lanes replaced (`CI runner image (mise oci)`, `CI fabric contract guard`, `Secret scan`,
  `artifact signing and install verification`, `hobo dev cold loop (offline <=60s)`).

Only `hobo-ci.yml` runs on `pull_request` and `merge_group`: the route job plans the lanes, then
`lanes` (a matrix of buckets sized to the ten-minute budget, one for most changes),
`lanes-privileged` (only when a lane needs more than read access) and `pr-gate` run, each after
its relay: three routed jobs for a typical change, more only when the lane time would otherwise pass ten minutes. The sidecar workflows (actions lock, pricing,
pricing release, ts-autocode release, fleet enrollment, dev environment smoke, examples, the
release PR checks) keep only their push, tag, schedule and dispatch triggers; their PR checks are
lanes. The lane jobs use the Turbo cache without the stored Turbo token, like merge groups and
fork pull requests already did.

Large selected CLI test subsets are divided into Vitest file shards using the estimated subset
runtime. Every shard receives the same selected file list and a distinct `--shard` index, so the
union runs the selected tests. The planner tests reject CLI file names whose Vitest filters also
match another test file. Packages with custom test commands remain unsplit.

A lane script must not repeat checkout, preflight, Turbo cache, pnpm store or install, must not
touch git state or `$GITHUB_OUTPUT`/`$GITHUB_ENV`, and must keep its own scope check.

The scripts lane runs only the `scripts/test/*.test.ts` files a change reaches.
`scripts-tests.scope.sh` feeds the diff to `scripts/ci/scripts-test-selection.mts`,
which selects a changed test file, every test that imports a changed file directly or
transitively (through the dependent-tests import walker, workspace packages included),
and every test that names a changed file or one of its directories by path, in its
own source, in a module it imports, in a script it runs or as a workspace package
name. A named directory that holds workspace packages (such as `packages`) counts
only its own files and the `package.json` files below it. A change to the shared test infrastructure (`package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, root `tsconfig*.json`, `turbo.json`, `mise.toml`, `mise.lock`,
the root Vitest config and its setup files, `scripts/test/support/`, the scripts lane
files, `scripts/dev/run-tests.ts` and the selection's own imports) runs every test,
and so does a change under `scripts/test/` or `.github/` that no test traces. The
scope prints one shard per quarter of the suite selected (`shards=[0]` up to
`[0, 1, 2, 3]`) and exits 78 when no test is selected. Merge groups select the same
way against the merge-group base; with no base, or when the selection fails, all
four shards run every test. The lane recomputes the list and
passes it to `scripts-test-imports.mts` and `pnpm run test:scripts` with
`--files-from`. The static release contract tests (`RELEASE_CONTRACT_TESTS`) run
only here: any changed file matching the `release-contract` lane's `paths` selects all
of them, and the `release-contract` lane keeps only the live OCI image contract
against the images it builds.
