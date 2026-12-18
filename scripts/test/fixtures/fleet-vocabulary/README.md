# Fleet guard scripts and their fixtures

The HoBo Fleet work is verified by a small set of root scripts. Each
is wired to a root `package.json` command and each has a test under
`scripts/test/`.

| Command | Script | What it checks |
|---|---|---|
| `pnpm run fleet:vocabulary` | `scripts/checks/fleet-vocabulary.mts` | One implementation of each fleet idea (O1): nine rules, each over its own pathspecs, less `scripts/checks/fleet-vocabulary-allow.json` |
| `pnpm run fleet:docs` | `scripts/checks/fleet-docs.mts` | Vocabulary and documents agree (O27): events, ADR mentions, runbooks |
| `pnpm run fleet:contracts` | `scripts/checks/fleet-contracts.mts` | The contracts did not drift (O26): the emitter's `--check`, then no snapshot or record changed since the newest `Fleet-Contract:` commit |
| `pnpm run fleet:outcome <id>` | `scripts/ops/fleet-outcome.mts` | Runs one outcome of the design and prints its verification object |
| `pnpm run fleet:verify` | `scripts/ops/fleet-verify.mts` | Runs every outcome through `fleet:outcome` and writes `fleet-verification.json` |
| `pnpm run fleet:moved-tests <outcome>` | `scripts/checks/fleet-moved-tests.mts` | Moved tests differ from their base at `fleet-wave-0` only as the rename, value and unwrapping rules allow (O15, O16, O17) |

## `fleet:vocabulary`

Rule 9 allowlist entries may name specific exports with `names`; other exports
in those files remain subject to the rule.
The Alchemy backend-routing entries name each event and rejection of the
fleet assignment aggregate, `FleetCommandStale` and `FleetCapacityExceeded`
included, plus the identifiers and views that project it.

`node scripts/checks/fleet-vocabulary.mts [--root=<dir>] [--json]`
exits 1 when any rule finds something and prints one line per finding
(`rule <n>: <path>:<line>: <detail>`); `--json` also writes
`{ "findings": [...] }` to stdout. In the pathspecs below, `<pkg>` is each
workspace package directory: `packages/internal/*/*`, `packages/internal/providers/*/*`, `apps/*` or `tools/*`.

| Rule | Finds | Pathspecs | Allowlist |
|---|---|---|---|
| 1 | An import of, or a dependency on, `@nats-io/*` | `<pkg>/src/**`, `<pkg>/test/**`, `<pkg>/package.json`, `scripts/**` | `packages/internal/fleet/nats/**` |
| 2 | An import of, or a dependency on, `@number0/iroh` | as rule 1 | `packages/internal/fleet/p2p/**` |
| 3 | A function, `const`, class or object method named after a fleet-owned function (names only) | `<pkg>/src/**`, `scripts/**` | `packages/internal/fleet/core/src/**` |
| 4 | A protobuf `message` named after a fleet record | `packages/**/*.proto`, `apps/**/*.proto`, `tools/**/*.proto` | `packages/internal/fleet/core/data-models/**` |
| 5 | An identifier containing `InternalMesh`, `INTERNAL_MESH` or `internalMesh` | `<pkg>/src/**`, `<pkg>/test/**`, `scripts/**` | none |
| 6 | A removed environment variable (the relay mesh's, the NATS client's, the fleet state's, `HOBO_CI_FLEET_CAPACITY*`, `HOBO_CI_FLEET_ROUTES`, `HOBO_CI_LOCAL_RUNNER`, `HOBO_CI_LOCAL_REPOSITORY`, `HOBO_CI_LOCAL_TRUSTED`, `HOBO_TAILSCALE_AUTHKEY`; the full list is `RULE_6` in the guard, and the test builds the first three from parts so the repository-wide retired-variable grep stays empty; a test that must name one, such as `scripts/test/routing-name-guard.test.ts`, builds it from parts the same way) | `<pkg>/src/**`, `<pkg>/test/**`, `<pkg>/scripts/**`, `scripts/**`, `.github/**`, `.devcontainer/**`, `deploy/**` | none |
| 7 | A path the fleet work deletes that still exists | the paths themselves | none |
| 8 | The specifier `@hobo/backend-fleet` or `@hobo/ci-core/mesh` | as rule 1, and `.github/**` | none |
| 9 | An exported name starting with `Fleet`, `fleet` or `FLEET_` | `<pkg>/src/**`, `scripts/**`, except `packages/internal/fleet/**` | see the allowlist file |

The guard, its allowlist, its test and everything in this directory are never
scanned, nor is anything under `docs/` or `apps/site/`. An allowlist entry is
`{ rule, path, reason }`; adding one is a coordinator amendment. The
guard's test lists every entry, so a new entry is added there too.

## `fleet:docs`

`node scripts/checks/fleet-docs.mts [--root=<dir>]` exits 1 and
prints one line per gap when:

- an event type in `packages/internal/fleet/core/src/events.ts` is missing from the
  `## Events` section of `packages/internal/fleet/core/README.md`;
- a runbook file is missing under `docs/runbooks/fleet/`. The eleven names
  are `RUNBOOK_FILES` in the script (named so that rule 9 does not find
  the guard scripts themselves): `install-and-upgrade.md`,
  `enroll-suspend-unlock-revoke.md`, `rotate-keys.md`,
  `backup-and-restore-drill.md`, `nats-server-loss.md`, `callout-outage.md`,
  `clone-alarm.md`, `claim-violation-alarm.md`, `witness-outage.md`,
  `relay-outage.md`, `one-active-fleet-stuck-sealed.md`.

## `fleet:contracts`

`node scripts/checks/fleet-contracts.mts [--root=<dir>] [--no-build]`
first builds the contract packages with turbo (the emitter reads workspace
dependencies through their built declarations), then runs
`scripts/dev/emit-fleet-contracts.mts --check`, then
`git diff --exit-code <newest Fleet-Contract commit> -- 'packages/*/contracts/api.snapshot.d.ts' packages/internal/fleet/core/data-models`.
Both must pass. Its tests are in `scripts/test/fleet-outcome.test.ts`.

## `fleet:outcome <id>`

`node scripts/ops/fleet-outcome.mts <id> [--root=<dir>]` holds the
outcome table (Check commands, Threshold, fallback threshold and the
assumptions it names) as data. It fails an outcome whose named file is missing
without running anything, runs the commands in order through `bash -c` (each
`vitest run` with `--reporter=json --outputFile=<tmp>`), stops at the first
nonzero exit, fails on any test whose vitest status is skipped, pending, todo
or disabled, then evaluates the threshold
(for O20, the figures of `fleet-soak.json`). It prints
`{ id, pass, command, evidence, measured, fallbacks }` on stdout and exits 0
only when the outcome passes (2 on an unknown id).

When `fleet-fallbacks.json` lists an assumption the outcome names, the outcome
is judged against its fallback threshold: a skipped test whose title starts
with that id in brackets (`[A13] …`) is allowed. O21 (cutover) is never
passed by this command. Turbo-run checks
(`turbo run test`) are judged by exit code only: their skipped tests are not
counted.

## `fleet:verify`

`node scripts/ops/fleet-verify.mts [--root=<dir>] [--ids=O1,O2] [--include-deferred] [--out=<file>]`
runs each outcome in its own `fleet-outcome.mts` process and writes the
objects, in table order, to `fleet-verification.json` at the root (or
`--out`). O21 and O23 are left out unless `--include-deferred` is given. It
exits 1 when any outcome it ran did not pass; an outcome that printed no object
is recorded as failed.

## `fleet:moved-tests <outcome>`

`node scripts/checks/fleet-moved-tests.mts <outcome> [--lane <id>] [--root=<dir>] [--base=<ref>]`
compares each moved test of the outcome (O15, O16, O17; the table is
`MOVED_TESTS` in the script) with its base file at tag `fleet-wave-0`. Both
sides are parsed with the TypeScript compiler API and reduced to tokens, so
formatting and comments never count. The rename map (`RENAME_MAP`) and value
map (`VALUE_MAP`: `failure`/`health` strings to `Health.<MEMBER>`) rewrite the
base side; the new side drops `parseMemberName(<string literal>)` to its
argument and `members: undefined` from objects passed to
`parseAssignmentEntry`. A relative path in `new URL(<path>, import.meta.url)`
is compared without its leading `./` and `../` segments on both sides, because
a moved file may sit at another depth (the replica pact helper moves one
directory deeper); any other string literal counts in full. In `exact` mode imports and the row's named helpers
(the whole declaration) are dropped and any other difference fails; in
`assertions` mode only the ordered test titles and the `expect(…)` statements
inside `it`/`test` bodies are compared. A missing new file fails its row. It
exits 0 when every row passes, 1 with one line per failing file, and 2 on a
usage error or an outcome or lane with no row. Before a lane moves its files,
its rows fail by design.

## Fixtures

Each `rule-<n>/` directory here is a miniature repository that breaks rule `n`
and also holds an allowlisted, excluded or look-alike copy of the same thing
that must be accepted. `clean/` breaks nothing. The test points the guard at
each tree with `--root` and checks that it refuses exactly the expected files.
The source files carry `// @ts-nocheck` because they import packages the root
`tsconfig.json` cannot resolve; nothing compiles or runs them.
