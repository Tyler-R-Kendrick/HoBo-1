---
name: test-economy
description: Use before adding, changing, moving or deleting any test, proof, model, mutant or property test in HoBo, and before writing a lint rule or static check. Decides whether the check should exist at all (or be a type, CUE constraint or static rule instead), where it lives, which lane runs it, how to keep it fast, and which tool and language to use. Applies to every agent harness.
---

# Test economy

Every check HoBo runs costs CPU in four places: the pre-commit hook, `agent:check`,
the CI lane that selects it and the mutation lane. A check earns that cost only
when nothing cheaper already proves the same thing. Work through the steps in
order; stop at the first step that covers the behaviour.

These rules come from measured work on this repository (December 2026). Where a
tool is still landing, the pull request that brings it is named; use the tool
once it is on `main`, and keep the rule either way.

## 1. Should this check exist?

Ask, in this order, and take the first answer that holds. Do it without asking
the owner: replacing a test with a constraint is pre-approved, and asking about
it is noise. Only raise a real trade-off, such as losing coverage of behaviour
that no constraint can state.

1. **Can a type make the bad value impossible?** Brand the type and give it one
   constructor: the parser at the input edge (parse, don't validate). Delete the
   tests, TLA+ actions, invariants and mutants that only fed it invalid input.
   Add a type test (`expectTypeOf`, or a `*.type-tests.ts` with
   `@ts-expect-error`) proving each removed shape no longer compiles. Keep the
   parser's own tests and the run-time checks on values read from storage or
   the wire. Precedent: #3652 (`StatusSitePlan`, `PositiveSafeInteger`), #3668
   (residency tags, `SOURCE_DATE_EPOCH`, `CampConfig`, workflow identities).
2. **Is it a data-shape or cross-field rule?** It belongs in CUE under the
   owning package's `data-models/`, and TypeScript gets its types and validators
   generated from that CUE (Go generator `tools/cue-ts`, runtime
   `@hobo/core/cue`, #3677). Never hand-write a TypeScript check for a rule a
   CUE file can state. Never write a test that compares a hand-written parser
   with CUE: agreement tests exist only because the rule was written twice
   (`yard-request-wire.test.ts` spawned about 400 `cue vet` processes, 34 s a
   run, in four lanes). Keep a few examples showing the generated parser
   refuses bad input.
3. **Is it a rule about code shape?** Examples: an import that must not happen,
   a forbidden API, file naming, package layout, a workflow pattern, a pinned
   value. Write a static rule (section 5), not a test per file.
4. **Is it a protocol or state-machine property?** Model it in TLA+ inside the
   owning `verify-*` skill, or prove it with Z3 when the property is unbounded.
   Z3 proofs and bounded models are not duplicates of each other: Z3 proves
   unbounded properties, model checking covers small bounds. Do not delete one
   as a copy of the other.
5. **Is it behaviour at a service boundary?** Write a Pact contract test (see
   "Testing policy" in `AGENTS.md`), not a hand-made fake per test.
6. **Is it behaviour?** Then write a test, after the next step.

## 2. Is it already covered?

Before you add a test, look for what already proves the same thing.

- Search first, never by running tests: `pnpm run search "<name>"`,
  `pnpm run search:structure`, or `pnpm exec ast-grep run -p '<pattern>' -l ts`.
- Look in the package's `test/`, the root `test/`, `scripts/test/`, the
  matching `.agents/skills/verify-*` skill (models, proofs, mutation runners),
  and the package's `*.type-tests.ts`.
- A test that only re-runs another suite is redundant. Skill tests do not spawn
  package suites that the workspace-tests lane already runs; a mutation-only
  hook is gated behind its `*_ROOT` override (#3659).
- When the mutation kill matrix shows a test file kills nothing that unit tests
  do not already kill, leave it out of the mutation lane (#3585).
- Extend an existing test file before you add a new one, unless the file is
  already a slow shard (section 4).

## 3. Where it lives and what runs it

| Kind | Location | Runner | Selected by |
| --- | --- | --- | --- |
| Package unit test | `packages/internal/<family>/<member>/test/` | Vitest, one copy repo-wide | turbo package test; `test:affected` |
| Root test | `test/` | root Vitest shards | add the file to the `//#test:unit:root:<n>` inputs in `turbo.json`; `scripts/test/unit-test-coverage.test.ts` fails on a file in no shard |
| Repository script test | `scripts/test/*.test.ts` | `node --test` | `scripts/ci/scripts-test-selection.mts`: the test itself, tests importing a changed file, tests naming a changed path |
| Formal check | `.agents/skills/verify-*/` | `scripts/checks/state-machine.sh` | `scripts/ci/state-machine-scope.mts` (per skill, up to three shards) |
| Type test | `*.type-tests.ts`, `expectTypeOf` | the package `typecheck` | typecheck of the package |
| Static rule | section 5 | its own gate | the gate's path filter |

- A test that needs another workspace's build at run time declares it once in
  `scripts/checks/test-deps-runtime-reaches.json`; the file allows one entry
  per test, so drop your copy if a main merge brought the same one.
- A test that writes to disk makes its directory with
  `mkdtempSync(join(tmpdir(), ...))` and removes it afterwards; never a made-up
  directory at the filesystem root, and never executables under `/dev/shm`
  (noexec on container runners).
- A browser test fails, not skips, under `CI=true` when the browser is missing
  (#3631); a skip hides a dead suite.
- Never skip, disable or quarantine a test to get green.

## 4. Make it fast

Measured levers, in the order they usually pay:

- **Run code in process.** Call the CLI's exported function instead of spawning
  the CLI per case; spawn the real binary once or twice for the wiring. The
  actions-lint test went from 43.7 to 2.4 CPU-s this way (#3675).
- **Compute shared work once.** Scan the repository, build the fixture or make
  the key pair once per file, lazily, not once per test (package-boundary
  scan 31.6 → 8.1 CPU-s; a shared RSA signer took `host.test.ts` from 1.2 s to
  0.13 s).
- **Import the module under test, not the package barrel**, when the barrel
  pulls in heavy code such as a WebAssembly host.
- **Fake clocks, never sleeps.** Advance fake timers; a converted test must fail
  when the clock is not advanced.
- **Enumerate small finite domains exhaustively** instead of sampling them with
  fast-check: a sampled property covered 199 of 252 cases and let a mutant live.
- **Split a slow file** so shards can balance it, rather than raising a timeout
  (local-attest sign-off: shard wall 86.6 → 55.4 s).
- **Vitest isolation is measured per suite.** `isolate: false` made cd/core
  3.9x faster but made the skill tests slower and red (80 → 191 s, 12
  failures); those got `experimental.fsModuleCache` with isolation on instead
  (80 → 36 s). Only turn isolation off when every file passes and the run is
  measurably faster.
- **node:test suites** run with `isolation: 'none'` where they share no state
  (pool-routing runner 70 s → 17 s).
- Worker caps in `apps/cli`, `iac-alchemy-rivet`, `yard-aws` and `iac-alchemy`
  stay until each worker gets its own `ALCHEMY_HOME` and ports.

## 5. Static rules: when and how

Write a static rule when the property is about the shape of source, config or
workflows and holds for every file, not one input. Pick the cheapest engine that
can state it:

| Property | Engine | Where |
| --- | --- | --- |
| A value can never be invalid | TypeScript brand + single constructor | the owning package |
| Data shape, range, cross-field rule | CUE in `data-models/`, generated parser | the owning package |
| Syntax pattern in TS/JS (forbidden call, unsafe cast, widening) | Oxlint JS plugin rule (TypeScript) | `tools/oxlint/anti-slop/rules/`, enabled in `oxlint.config.ts` |
| Structural search-and-forbid, any language ast-grep parses | ast-grep YAML rule | `tools/ast-grep/rules/` |
| Package layout and file naming | konsistent | `konsistent.json` |
| Repository-wide policy (dependencies, scripts, banned tools) | `scripts/checks/technical-standards.ts` (`pnpm run standards:check`) | `scripts/checks/` |
| GitHub Actions shape (relays, pins, permissions, labels) | `scripts/checks/lint-actions.ts` (`pnpm run actions:lint`) | `scripts/checks/` |
| Agent commands (what an agent may run) | pre-tool hook | `scripts/agent/session-policy.mts` |
| Formatting | Biome | `biome.json` |

- Write checks in TypeScript (`.mts`) that runs on plain Node type stripping;
  no `tsx`, no Python, no new runtime. A Go binary is acceptable only for
  generators that need the official Go library of the tool, as `tools/cue-ts`
  does for CUE.
- A rule reads files once, scans in process, and reports `file:line` with the
  replacement to use.
- Every rule gets one negative control: a fixture it must reject. A rule that
  silently stops matching passes forever.
- Wire it where it runs anyway: the staged pre-commit planner
  (`scripts/dev/relevant-check-policy.ts`) for changed files, and the matching
  CI lane. Do not add a new CI job for it (see the `ci-change` skill).
- Once a rule enforces something, delete the tests that only checked the same
  thing per file.

### Lint engines, measured

Speed comes from caching and scoping, not from swapping linters (#3570,
#3580). Measured over the same ~9,600 files on four cores:

- Biome is the rule engine and formatter. Oxlint's native rules are 3.5x
  faster cold, but they lack 47 of Biome's recommended JS/TS rules and every
  CSS, GraphQL and JSON rule, and oxfmt would reformat 1,094 files Biome
  accepts.
- Oxlint runs only the native rules Biome lacks, plus the anti-slop JS plugin.
  The JS plugin costs about 3 to 5 s per process even with one rule, so add a
  rule to the existing plugin rather than starting another process.
- ast-grep (2.6 s for 3 patterns) suits structural patterns without scope
  analysis. Rules that need scope analysis go in the Oxlint plugin; ast-grep,
  GritQL and semgrep cannot express them.
- Rejected: ESLint with typescript-eslint (67 s; it stays only for the
  `lint:oracles` set), semgrep (13 s for one rule), deno lint (7.3 s).
- `pnpm run lint:all` caches each file's result by path and git blob, under a
  fingerprint of the linter version, config and plugin files. A warm full run
  takes about 0.25 s, against 39 s before. A new lint engine or check goes
  through that cache, or replays its last verdict while nothing it reads has
  changed (#3628).
- What is linted is defined once: the exclusions in `scripts/lib/lint-scope.mts`,
  which both engines import (#3594). Do not add a third list.
- Benchmark the alternatives on this repository before widening an engine,
  and treat cold-run time as its own target: a warm-cache win alone does not
  count.
- Oxlint does not repeat Biome: 78 of its 114 default rules duplicate Biome,
  so its `correctness` category is off and only the native rules Biome lacks
  are enabled one by one (#3580). The anti-slop engine runs with
  `--threads=1`: Oxlint reserves 2 GiB of address space per thread and panics
  on small runners, and the runner already starts one process per core.
- Upgrading Biome (2.5 to 2.6 halved cold time, #3580): fix every new finding
  by hand, keep the Markdown and YAML formatters off, and never run
  `biome migrate --write`, which rewrote 3,942 files.
- A rule that reads other files (import cycles, unresolved or undeclared
  imports, floating promises) invalidates a file's cached result when its
  imports change: key it on the import graph (`scripts/lib/lint-graph.mts`,
  #3628), not the file's blob alone. Type-aware Oxlint stays off until its
  type dependencies are covered by that key.
- A fact about one file's syntax or scope is a Biome or Oxlint rule; a fact
  about the package graph (boundaries, test dependencies, oracles) is a
  `scripts/checks` lane that replays its verdict.
- Fix every finding, including ones already on `main`. Never add a baseline
  or waiver; the Biome budget only goes down, and #3580 removes it.

## 6. Tools and languages

| Need | Use | Never |
| --- | --- | --- |
| Run TypeScript | `node` type stripping (Node 24); the oxc loader `scripts/lib/ts-loader.mts` when a file needs a transform (#3664) | `tsx` in any form (the pre-tool hook refuses it) |
| Type-check | `tsrs` (about 10x less CPU than `tsc`) | a second TypeScript compiler per package |
| Unit tests | Vitest; from Vitest 5 (#3585) exactly one copy, so `grep -cE "^  vitest@[0-9.]+\(" pnpm-lock.yaml` prints 1 after any dependency change | a second Vitest pulled in by a peer range (Vitest 5 then fails assertions, not the install) |
| Script tests | `node:test` | Vitest for `scripts/test` |
| Model checking | TLA+ through `scripts/lib/model-check.mts`: tla-next with `-workers 1`, tla-ts fallback, TLC only as the differential reference (#3650, #3658) | the TLC JVM on the PR path; `-workers` above 1 |
| SMT proofs | TypeScript building SMT-LIB (`scripts/checks/smt.mts`) for one native `z3 -in` per test file, push/pop per check; z3 pinned in `mise.toml` (#3662) | Python or `z3-solver` wheels at test time |
| Property tests | fast-check, or exhaustive loops for small domains | sampling a domain small enough to enumerate |
| Mutation | Stryker with the tsrs checker plugin; at least runner 10.1.1 (10.0.0 on Vitest 5 reported every mutant as survived) (#3585, #3625) | trusting a score before checking tests actually ran |
| Constraints | CUE, generated TypeScript parsers | hand-written TS rules beside a CUE file |
| Cloudflare | `cf` CLI | Wrangler (the pre-tool hook refuses it) |
| Native tools | binaries pinned in `mise.toml` and `mise.lock` | a new language runtime for one tool |

## 7. Changing a tool

Swap a test tool only for one already measured faster in this repository, and
show:

- CPU as user + sys over the whole process tree, the median of several
  interleaved rounds, A/B against the current tool on the same machine;
- equivalence: same verdicts, same state counts, same output on every case
  (examples: tla-next 720/720 verdicts; native z3 255 runs with no mismatch;
  oxc loader 158/158 skill runs; CUE codegen 85k verdicts against `cue vet`);
- cold-install and cache cost: it must fit the pnpm store, mise and turbo
  caches the runners already restore.

Put the numbers in the pull request body.
