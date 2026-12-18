---
type: Agent Tooling Reference
title: "Agent tooling"
description: "Third-party AI-coding tools plus repo-local repo, sdlc, and optimizexp skills are wired into this repo for Claude Code, Cursor, Codex, and GitHub Copilot CLI."
tags: [hobo, agent-tooling.md]
---

# Agent tooling

Every harness follows the repository rules in [`AGENTS.md`](../../AGENTS.md):
write self-documenting code, track outstanding work in HoBo Linear, and keep
planning and design documents outside the repository. Create and retain
them in HoBo Linear or another authorized external tool.

At session start, Codex, Claude Code, Gemini and Cursor load the Bindles
and Yards section of [the repository rules](../../AGENTS.md#bindles-and-yards).
The hook accepts LF and CRLF checkouts. Copilot reads the same rule in
its repository instructions. A Bindle is an application package. A Yard
represents a cloud hosting provider. Local hosting is the only exception.
For a deployment claim, check the Bindle, selected Yard, deployment
record and running application together.

Agent edit hooks, the shared pre-commit hook, and CI run the
common `source:guard` ([`scripts/checks/source-policy.mts`](../../scripts/checks/source-policy.mts)) on new
comments (a comment whose text changed only in whitespace, as a formatter
re-indents it, is not new) and added or changed planning or design documents in the languages it
recognizes: JavaScript, TypeScript, shell, Python, CSS, and HTML; YAML, Rust,
Go, C, C++, Java, Kotlin, Ruby, Lua, and Swift through ast-grep; and the
contract languages — Prisma, CUE, Protobuf, WIT, SQL, and TOML — lexed by
[`scripts/lib/source-comment-lexer.mts`](../../scripts/lib/source-comment-lexer.mts), whose
dialect-aware lexer keeps triple-quoted strings and raw-string hash delimiters
out of the comment set. The languages and source templates listed in
[`AGENTS.md`](../../AGENTS.md) — Astro included — complete the coverage list.
Tool directives such as `oxlint-disable-next-line <rule>` are allowed, but an
ESLint or Oxlint disable or enable directive that carries a `-- <reason>`
explanation is refused like any other explanatory comment. Commit checks read staged content, CI checks the PR diff, and the worktree
check also finds ignored agent planning artifacts; it does not inspect other
languages or unchanged content. For renamed files, it compares against the
original path so existing comments remain allowed while newly added comments
are checked. During a staged merge it compares against every parent, so content
inherited unchanged from either side is not treated as a new merge edit. A
multiline comment assembled from changes on both sides is still checked. The
PR check still examines the full diff against its base. An edit to an existing
planning or design document passes when it only removes lines or repoints
existing links, with their text unchanged, to Linear or to a commit-pinned
`https://github.com/Hobo-Labs/HoBo/blob/<sha>/` URL; repointing a link to any
other target is refused. A Markdown file counts as a planning or design
document when it sits under a `design(s)`, `plans`, `roadmaps`,
`architecture(s)`, `adr(s)`, `rfc(s)` or `proposals` directory; when it is named
`design`, `roadmap` or `plan`, ends in `-design`, `-roadmap`, `-plan`,
`-architecture`, `-adr`, `-rfc` or `-proposal` (or the `_` forms), or is named
`architecture`, `adr`, `rfc` or `proposal` with an optional `-` or `_` suffix;
or when its front matter `type` names a plan, design, roadmap, architecture,
RFC or proposal.

The anti-slop installer leaves its comment-required assertion rule disabled so
the lint configuration follows the same source policy.

Third-party AI-coding tools are wired into this repo for **Claude Code**, **Cursor**, **Codex**, and **GitHub Copilot**. Install binaries with [`../../scripts/agent/setup-tools.sh`](../../scripts/agent/setup-tools.sh). The checked-in `repo`, `sdlc`, `alchemy-domain`, `gh-stack`, and `optimizexp` skills follow the common rules in [`../../AGENTS.md`](../../AGENTS.md).

For EffectTS and Alchemy v2 work, [`tsconfig.base.json`](../../tsconfig.base.json) enables `@effect/language-service` through `@effect/tsgo` (`pnpm run typecheck:effect -- --staged` checks only impacted Effect/Alchemy packages; changes to the checker, `tools/effect-tsgo/package.json`, or either root TypeScript config run diagnostics across every Effect and Alchemy workspace; `--packages=<pkg>` accepts short or workspace-relative names and fails closed if none match; a git listing failure exits `2`), [`oxlint.config.ts`](../../oxlint.config.ts) enables the vendored `anti-slop-effect` rule on Effect/Alchemy domain, cluster, and IaC paths, and `pnpm run lint:domain-boundaries` verifies that every `@alchemy.run/domain` model stays free of raw I/O, `../host` layer escapes, case-sensitive secret-shaped fields, and ships both `await Effect.runPromise(story())` and `@alchemy.run/domain/Story` BDD story tests while treating `rivetkit` and `@alchemy.run/*` as domain-pure imports. Session hooks in [`scripts/agent/session-policy.mts`](../../scripts/agent/session-policy.mts) also refuse unfiltered `turbo run build test` alongside other broad test sweeps unless `HOBO_ALLOW_BROAD_TESTS=1` is set. Agents look up Alchemy docs from `https://alchemy.run/llms.txt` (fetching `https://alchemy.run/llms-full.txt` only for specific per-resource API references) and read version-matched Effect v4 docs in `node_modules/effect/AGENTS.md`.

Run `bash scripts/agent/setup-tools.sh --help` to inspect the zero-key setup path. The optional gbrain MCP launcher refuses to start without a configured embedding provider and reports how to configure local Ollama.

The full workspace install provides the pinned Effect diagnostic binary in
`tools/effect-tsgo`. Run `pnpm run typecheck:effect` from the repository root.

OptimizeXP native captures persist the replay command's exit code, mark nonzero runs degraded, and promote only media created or changed by that command; a stale or generated image/video alone is not successful evidence.

The `verify-*` checks under `.agents/skills/` pair implementation tests with TLA+
models and, where applicable, mathematical proofs of abstractions. See the
[state-machine verification index](../reference/state-machines.md) for covered behavior,
the audit queue, assumptions, and `pnpm run verify:state-machines`. Agents find
them through one `formal-verification` skill, whose index maps covered code to
each check; one listed skill found the right check in 85% of eval runs against
75% for 86 separately listed skills. These checks
do not by themselves prove implementation refinement or external effects. The
budget-routing Z3 proof treats settled cost above the reserved hold as outside
its inductive cap, aligned with truthful overrun recording at confirmation.

The `verify-broker-budget-authority` check's BrokerBudget model keeps unused-release evidence and final settlement evidence mutually exclusive, so a reservation cannot be claimed after unused evidence is recorded, cannot carry both evidence kinds, and cannot be released once final evidence exists.

Generated command tests use the caller's environment. For pnpm scripts, select the checkout's pinned pnpm version and a writable package store.

Agent post-tool hooks run `scripts/agent/source-policy.mts` against the worktree and, when available, `origin/main`. The hook requires the repository dependencies to be installed. A nested git checkout under the worktree, such as an isolated agent worktree in `.claude/worktrees/`, is a separate repository: git lists it as one directory entry, and the guard skips it instead of reading it as a file.

Project exploration and generation, capture, doctor, initialization, surveys, evidence posting, and review workflows check their implicit `.optimizexp` write scopes for links and other unsafe entries. Evidence posting validates all scenario files before posting any comment, including in dry runs, and formats paths and transcripts as literal evidence. It refers to videos and larger files by their committed paths; it does not upload or compress them. When a feature ID exists in multiple projects, select one with `--project` before posting. These checks assume paths stay stable during the operation; explicitly selected output destinations and commands the operator asks the harness to run remain the operator's responsibility.

Explore can opt into `--primary-bin-only` when a package has other executables that the catalog cannot assess. Its output and doctor report identify the narrower scope, and catalog validation rejects other surfaces. Doctor repair creates missing maps and catalogs without running binaries; it reports malformed saved records and preserves existing observations and catalogs for inspection. Doctor check, repair, and snapshot all apply an explicitly supplied surface confirmation to their reports.

Feature planning and scaffolding preserve existing drafts unless `--force` is given. Catalog generation plans pending drafts before requiring their rubber-duck review; `--force-low-quality` explicitly permits an unreviewed scaffold. Project catalog commands run in the selected project. Evidence posting reports failure if any requested comment fails, and named missing features fail validation.

Capture records the command's selected working directory and respects the caller's tool path. Artifact validation compares the manifest, metadata and current file digest; pending evidence may be posted for review, but only an accepted, matching review can support scoring.

CLI output is bounded to 8 MiB per stream; truncated or interrupted captures are marked degraded and cannot support a complete review. A deliberate negative review revokes acceptance, while invalid inputs and artifact mismatches leave the previous review intact. Terminal replay uses recorded event times and safely embeds captured output.

> **Note:** this is *tooling* config, not part of the HoBo product. It was added on request to make the agents productive in this repo.

The [default dev container](../../.devcontainer/devcontainer.json) installs **mise** (pinned Node, pnpm, cue, betterleaks, turbo from [`../../mise.toml`](../../mise.toml)) on a **digest-pinned** Node 24 Bookworm base (see
[`.devcontainer/Dockerfile`](../../.devcontainer/Dockerfile)), plus GitHub CLI, Docker in Docker, native Actions runner dependencies and pinned act. Personal dotfiles install via [`../../scripts/dev/bootstrap.sh`](../../scripts/dev/bootstrap.sh) (see [`dev-env/mise.md`](mise.md)).

The local CI runner controller and its `HOBO_CI_LOCAL_*` settings are gone. To
run CI work on a development machine, enroll it as a `PERSONAL` fleet device
and run `hobo fleet run` (the [fleet quick start](../runbooks/fleet/quick-start.md)); only HoBo's reserved JIT runners use
`hobo`.

## Cursor Cloud T3 Code bootstrap

HoBo cloud agents must do implementation work through **T3 Code** (grok-build and related providers). If bot babysit bootstrap fails while the bot store is mounted, stop and fix vendor/auth — do not code through another harness.

[`.cursor/install.sh`](../../.cursor/install.sh) treats `/cursor/stores/bot/t3-babysit` as mounted only when that path is a directory (`cursor_bot_store_mounted`). Two contexts:

**Image build / install (store not mounted).** Cursor Cloud builds [`.cursor/Dockerfile`](../../.cursor/Dockerfile) before the agent store is attached, then runs `install`. The bot store is absent, so a missing `bootstrap.sh` is not a failure. The script logs that it is on the image-build path and skips t3-babysit bootstrap. It installs the T3 **runtime** from the prefetched tarball at `~/vendor-cache/v0.1.15/` (`t3-0.1.15-linux-x64.tar.gz` on x86_64, `t3-0.1.15-linux-arm64.tar.gz` on aarch64), checks sha256 against the Dockerfile pins (x64 `ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4`, arm64 `e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015`), and seeds `~/.t3/runtime/versions/0.1.15` (`.install-complete` plus a working `t3` binary, same layout as the bot `seed_t3_runtime_from_vendor`). The npm package `t3@0.1.15` is installed to `~/.local` when the vendor `t3-0.1.15.tgz` is not in the image, so `t3` 0.1.15 is on `PATH`. A missing tarball, sha256 mismatch, seed failure, or CLI install failure exits non-zero. Skipping bootstrap itself does not. No health-check runs here: auth and the babysit scripts live on the store mount.

**Agent runtime (store mounted).** The directory exists, so install fails closed. `bootstrap.sh` must be present and executable; otherwise install exits 1. After mise, dependency, and sjq steps, `bootstrap.sh --install-only` must succeed. That path installs the pinned T3 CLI/runtime from the bot vendor cache (`vendor/t3-0.1.15.tgz` plus the host-arch runtime under `~/vendor-cache/v0.1.15/`, verified against `/cursor/stores/bot/t3-babysit/vendor/MANIFEST.json`), seeds Grok/Muse/OpenCode auth when configured, and runs `health-check.sh` (runtime layout, grok-build auth, and a trivial grok thread round-trip). A bootstrap failure exits 1. The babysit daemon is not started.

The Dockerfile prefetches the verified runtime tarball for Docker `TARGETARCH` (`amd64` or `arm64`) into the image layer and fails the build on any other architecture, because the agent store mount cannot hold the full release artifact.

Run `node --experimental-strip-types --test scripts/test/cursor-bootstrap.test.ts` to check both supported image architectures, missing or corrupt archives, and mounted-store bootstrap failures. The test uses temporary fixtures and does not require a real bot store.

## Completion review

The outcome-based completion rule in [`AGENTS.md`](../../AGENTS.md) applies to
every harness, including ones without hooks. It requires continued action when
essential work remains and a safe, authorized next step is available. It also
preserves explicit stops and scope changes, real approval and safety boundaries,
and honest reports of actual blockers.

[`scripts/agent/completion-hook.mts`](../../scripts/agent/completion-hook.mts)
reviews completed responses in Claude Code, Codex, Cursor, and Copilot. It runs
on Node's TypeScript type stripping, so the hooks need no Python. During
that review, an agent that identifies a safe, authorized next action records it
as ready before acting. A stop with that record still present requests another
continuation. The agent clears the record once no such action remains, the user
explicitly stops or changes scope, or a genuine external blocker prevents
further useful work. Status questions do not cancel an active task.

A human status message resets the retry allowance without erasing ready work.
The prompt hook recognizes common, explicit English requests to stop the whole
task or an activity such as monitoring PRs, clears the record, and allows the
response without forcing a continuation. Negated, quoted, and deferred stop
phrases retain the record. It handles these phrases conservatively: ambiguous
wording and scope changes
still require the agent to follow the human's instructions and clear an obsolete
record. An interruption or Cursor abort clears pending state; a Cursor error
preserves ready work for a later turn.

A ready record can cause three additional reviews followed by one final
continuation asking the agent to report unresolved work. After repeated stops
without progress, the guard pauses automatic continuation and retains the
record; a new human message resets the allowance. This circuit breaker does not
mean the task is complete. Host-specific limits may apply, and some hosts may
not display the final hook warning.

Cursor uses native `beforeSubmitPrompt` and `stop` events and a
per-conversation counter; its imported Claude handler is skipped to avoid
duplicate reviews. Claude Code and Codex use `UserPromptSubmit` and `Stop`;
Codex also handles `Interrupt`. Copilot uses `userPromptSubmitted` and
`agentStop`. Codex requires project-hook trust and review through `/hooks`.

The record is an empty, session-scoped file named by a hash under the OS
temporary directory; it contains no task text. The hook reads the current
prompt to recognize explicit stops but does not store it or inspect transcripts.
Its update command carries the hook's state directory so a different shell
temporary directory cannot silently write elsewhere. Hook events for the same
session must share that state directory. Updates fail visibly if it is
unavailable. If state storage is unavailable, the initial review is still
requested when the harness identifies a first stop; later stops are allowed and
a warning is emitted where the harness supports it. Events without a usable
session identity fall back to one review.

The guard enforces a recorded ready action, but it is not an independent proof
of completion: an agent can fail to record an action or clear the record
incorrectly. The review asks the agent to act on evidence and never to clear the
record merely to end a turn. The hook does not call a model or use the network.
It adds a continuation to reviewed responses, including simple answers.

Every configured hook, including Copilot's on Windows, runs the script with
`node --experimental-strip-types`.
Other harnesses can pass compatible prompt and stop events as JSON on standard
input and use the returned `decision` and `reason`, or adapt Cursor's
`followup_message` format. A compatible harness needs a reliable continuation
marker and session identifier.

## Owner session and pull request guardrails

The pre-tool hook [`scripts/agent/secret-policy.mts`](../../scripts/agent/secret-policy.mts),
wired the same way in Claude Code, Codex, Cursor, Gemini and Copilot, also applies
[`scripts/agent/session-policy.mts`](../../scripts/agent/session-policy.mts):

- It refuses a shell command that stops HoBo's MCP server or owner page
  driver: `kill`, `pkill`, `killall` or `taskkill` aimed at `hobo-mcp`,
  `hobo mcp`, `hobo.js mcp` or the owner page, including through `pgrep … |
  xargs kill`, and `pkill`/`killall` of every `node` process. The
  server keeps an open owner form and the owner's answer only in memory, so
  no file says whether a form is open; the hook therefore refuses these
  commands outright and tells the agent to let the form finish.
  A `kill <pid>` with a bare number cannot be attributed and is not refused.
- It records pull request creation (the GitHub MCP `create_pull_request`
  tool, `gh pr create`, and `gh api …/pulls` with `POST` or `-f`/`-F`
  fields) without limiting the number of open pull requests. A session is the head branch without its last `-<suffix>`
  (`claude/<slug>-<id>-grounding` belongs to `claude/<slug>-<id>`). The hook
  records each creation offline in
  `$(git rev-parse --git-common-dir)/hobo-agent/pull-requests.json`, shared
  by every worktree, and an entry clears once its head commit is on
  `origin/main` after a fetch. Recreating a pull request for the same head is
  allowed. Each workstream is one package layer or one repository-only change. Land dependencies first.
- It refuses unfiltered repo-wide test and verification sweeps (`pnpm test`,
  `pnpm run test:unit`, `pnpm run test:all`, `pnpm run check:all`,
  `pnpm run verify:full`, `pnpm run verify:extended`, `pnpm run validate:final`,
  `mise run test:unit`, unfiltered `turbo run test`, unfiltered
  `turbo run build test`, and unfiltered root `vitest run`) so agents run
  only tests related to their changes (`pnpm --filter <pkg> exec vitest run <file>`,
  `pnpm --filter <pkg> test`, `pnpm exec turbo run test --filter=./packages/internal/<family>/<member>`,
  `pnpm run test:changed`, `pnpm run test:affected`, or
  `pnpm run agent:check -- --staged`). Prefixing the command with
  `HOBO_ALLOW_BROAD_TESTS=1` opts in when the user explicitly requests a full
  sweep. During an in-progress merge (`MERGE_HEAD`), `scripts/dev/run-relevant-checks.ts --staged`
  also intersects staged diffs across merge parents (`scripts/lib/staged-merge-files.mts`)
  so merging `origin/main` checks only conflict-resolved or merge-introduced files
  instead of unrelated upstream commits.
- It refuses running the toolchains HoBo replaced: TypeScript through `tsx`
  (`tsx <file>`, `npx`/`pnpm exec`/`pnpm dlx`/`mise exec` `tsx`, and `node`
  with `--import`, `--loader` or `-r` `tsx`, including through
  `NODE_OPTIONS`), and Cloudflare through `wrangler`. The refusal names the
  replacement: `node --experimental-strip-types` to run TypeScript, tsrs to
  type-check it, and Cloudflare's `cf` CLI. Package scripts that still start
  `tsx` internally are not refused; heredoc bodies and search commands that
  only mention the names are not refused either. Commands split into
  statements at `;`, `|`, `&` and newlines outside quotes only, so a quoted
  pattern such as `grep -E 'jsx|tsx'` stays one statement. The broad-test-sweep
  refusal recommends the same native strip-types invocation, so no refusal
  message names a refused command as its remedy.

[`scripts/test/agent-session-policy.test.ts`](../../scripts/test/agent-session-policy.test.ts)
and [`scripts/test/staged-merge-files.test.ts`](../../scripts/test/staged-merge-files.test.ts)
cover each refusal, the allowed cases, merge-commit scoping, and the ledger.

A second Stop hook, [`scripts/agent/owner-ask-hook.mts`](../../scripts/agent/owner-ask-hook.mts),
runs beside the completion review in Claude Code (`Stop`), Codex (`Stop`),
Cursor (`stop`) and Copilot (`agentStop`). It blocks ending a turn whose final
assistant message asks the owner to sign in again, re-submit a form, or test
by hand, and tells the agent to verify the result itself. The phrases are the
exported `OWNER_RETEST_PHRASES`; text in code spans, code blocks and quotes is
ignored. The ask is allowed only when the transcript shows, after the human's
latest message, an owner-session result with status `sign-in-needed` and a
`reason`. The hook reads the harness's `last_assistant_message`, or else the
last assistant text in `transcript_path`; it calls no model and no network,
and allows the stop when neither is available.
[`scripts/test/agent-owner-ask-hook.test.ts`](../../scripts/test/agent-owner-ask-hook.test.ts)
covers the phrases, the exception and each harness's answer.

## Product implementation guardrails

Agents implementing HoBo code must follow the canonical architecture rules in [`../../AGENTS.md`](../../AGENTS.md): every service boundary is pinned by PACT contracts; records, messages, data shapes, and objects are defined in protobuf with CUE constraints; runtime code parses into derived types instead of validating broad values in place; and flows use CQRS, event stores, materialized views, and actors. Actors consume commands, emit events, and coordinate durable state. Query paths use rx-style projections with cached current snapshots and persisted historical snapshots in a read store.

The fail-fast check is `pnpm run architecture:guard` (`architecture:guard:staged` when the pre-commit gate selects it). It scans changed `packages/`, `apps/`, and `tools/` implementation packages for PACT, protobuf, CUE, parse-don't-validate, and event-architecture evidence before the slower test and CI gates run. Evidence comes only from code, read with the TypeScript scanner so comments, strings, template text, and regex literals never count; Markdown prose is ignored. A package that takes raw input (`unknown`, `JSON.parse`, `.json()`) must declare its own parse or decode function, method, or const, or a branded or derived type (`& { readonly __brand }`, `Brand<>`, `unique symbol`, `z.infer<>`, `Schema.Type<>`); calls to `parseInt`, `Date.parse`, `TextDecoder`, zod `.parse`, and similar built-in or library parsers do not count. A package that names an event store must declare an event or command type and a read side named as a projection, materialized view, read model, fold, reducer, or snapshot store. Known gaps are listed per check in [`../../scripts/checks/architecture-guardrails-baseline.json`](../../scripts/checks/architecture-guardrails-baseline.json), which may only shrink: every run evaluates each listed package and fails with `missing-baseline-root` when it no longer has implementation files, `stale-guardrail-baseline` when its check now passes, and `invalid-guardrail-baseline` when the file is not valid JSON mapping known check codes to package roots.

The full compatibility gate is `pnpm run validate:final`, which runs standards and the same `test:unit` graph as `check:all`. [`../../scripts/dev/run-unit-tests.ts`](../../scripts/dev/run-unit-tests.ts) asks turbo for exactly the root `test/` Vitest set: four root shards selected by stable path hash. It does not run production `packages/**` suites (Workspace tests owns them) or `scripts/test/` (`test:scripts` owns them). Every shard uses [`../../scripts/dev/run-tests.ts`](../../scripts/dev/run-tests.ts) with the canonical root settings, and a shared turbo dependency supplies the builds the root tests import. The runner identifies `node:test` imports from parsed source, so quoted fixtures do not change which test runner executes a file. The coverage guard requires exact set equality, rejecting missing, extra, and duplicate files. It reads turbo's `--dry=json` plan of those tasks with a 512 MiB buffer, since the plan exceeds 120 MiB on the full workspace. Turbo parallelism follows `HOBO_TURBO_CONCURRENCY` (default `100%`); root runners honor `HOBO_TEST_MAX_WORKERS`, then `HOBO_RELEVANT_CHECK_CONCURRENCY` (default `4`). Package-scoped runs stay on `pnpm exec turbo run test --filter=./<workspace>`.

Agent edit loops should not use Node test suites for discovery or broad diagnostics. Use `pnpm run search <text>` for exact indexed search, `pnpm run search:structure --filter <rule>` or `pnpm exec ast-grep run -p <pattern> -l ts` for AST search, then the narrowest compatible test command: `pnpm run test:smoke <file>` when Bun can run it, `pnpm run test:file <file>` or `pnpm run test:name <name> <file>` for normal local feedback, `HOBO_CHECK_BASE=origin/main pnpm run test:changed` for changed-scope validation, and `pnpm run validate:final` only after implementation is complete. `scripts/dev/run-tests.ts` refuses broad agent edit-loop categories when `CI_AGENT`, `CODEX`, `CLAUDECODE`, or `CURSOR_AGENT` is set unless `--final` is passed, and `scripts/dev/run-relevant-checks.ts` refuses broad root unit/contract scripts unless the caller explicitly passes `--final` or `--all`. Root `pnpm run lint:code` runs the cached `biome check` over the whole repository; keep every tree lint- and format-clean.

Tests run on Vitest 5. Vitest 5 does not look for a config in parent directories, so each package with no `vitest.config.ts` of its own passes the root config in its `test` script (`vitest run --config ../../../vitest.config.ts`). A test process must load one copy of `vitest`, because Vitest 5 keeps its runner and `expect` state inside that package. The root `pnpm.overrides` for `@types/node` and `yaml`, and a single esbuild line, keep pnpm from creating a separate copy per peer combination. After a dependency change, `grep -cE "^  vitest@5\.1\.2\(" pnpm-lock.yaml` should still print 1. Vitest 5 caches transformed modules on disk by default and reads `fsModuleCache` as a top-level `test` option, so no config sets `experimental.fsModuleCache`; under `defineConfig` that old key fails `typecheck:skills`. A package that arrives from main with a Vitest 4 range, as `@hobo/data-wasm-sqlite` did, moves to `^5.1.2` in the merge, so no `vitest@4` entry stays in the lockfile. The distribution builder pins runtime imports to the installed versions. Stryker's Vitest runner must be 10.1.1 or later under Vitest 5: 10.0.0 ran each mutant with no tests and reported it as survived. The cd mutation lane (`pnpm run test:mutation:cd`, settings in `test/mutation/stryker.cd.json`) runs in place, because in Stryker's sandbox the `@hobo/*` packages resolve to the original checkout while relative imports resolve to the sandbox copy, and the placement determinism test then fails the dry run. `disableTypeChecks` is off so only the mutated files change, static mutants are skipped, and results are kept in `reports/mutation/cd-incremental.json`, so a rerun tests only mutants whose code or tests changed. Its Vitest config leaves out the CUE agreement tests and the resolver-component conformance, pact and wit-and-build files: a run without bail showed that every mutant they kill is also killed by a unit test. The lane keeps each Vitest worker and the modules it loaded between mutants instead of starting a new worker for every mutant. Two pnpm patches (`patches/`, which every sparse CI and release checkout includes, since `pnpm install` reads them) make that work: Vitest keeps an idle `isolate: false` worker when `HOBO_VITEST_KEEP_IDLE_WORKERS=1`, and Stryker's Vitest runner passes each mutant's test filter on the run instead of on the worker's config, and stops a mutant's run at its first failing test inside the worker, because Vitest's own bail cancels the run and waits for the worker to exit. A mutant then costs its tests' time, not a worker start: the whole lane went from 400 s to 120 s on four CPUs with the same results. `HOBO_MUTATION_SHARD=1`, `2` or `3` runs a third of the lane in under a minute on four CPUs, with its own incremental file; two shards must not run at the same time in one checkout, because the lane edits files in place. `HOBO_MUTATION_TYPECHECK=1` adds a type checker over `test/mutation/tsconfig.cd.json`, which rejects a mutant that does not compile before any test runs, so a value typed as a literal union, such as an `EventStoreErrorCode` instead of a `string`, removes its mutants from the lane rather than leaving them to survive. The checker is `test/mutation/tsrs-checker.mts`, a Stryker checker plugin that type-checks up to 64 mutants in one `tsrs` run: it copies the program's sources, before Stryker instruments them in place, to `.stryker-tmp/tsrs-<pid>/` with each package's `package.json` and a link to its `node_modules`, writes each mutant into its own copy of the mutated file and of every file that imports it, and maps each error back to its mutant by file name. Nothing is written beside the real sources, so a checker that Stryker kills cannot leave files a build picks up; the next run deletes mirrors whose process is gone. On all three shards it rejects exactly the mutants Stryker's TypeScript checker rejects, and a shard with it takes 33 to 38 s on four CPUs, against 137 to 202 s with Stryker's checker and about the same as with no checker; `HOBO_MUTATION_TYPECHECK=typescript` still selects Stryker's checker for comparison. The CI lane still runs the checker only daily, because removing type-invalid mutants lowers shard 2's score below the lane's break threshold of 60. Later runs reuse the checker's results for unchanged code through the incremental file. In CI, the advisory `cd-mutation` lane (`scripts/ci/lanes/cd-mutation.*`) runs its three shards one after another in a lane bucket on pull requests that change the lane's modules, tests or config, and daily on main with the checker. A Stryker failure prints a warning and the lane still passes, so it is not part of the PR impact gate.

`pnpm run lint:test-deps` (`scripts/checks/test-workspace-deps.mts`) reports a test that imports a workspace package its own package does not declare. It reads the tracked files with `git ls-files`, including those in checked-out submodules. Its git calls drop the repository-locating `GIT_*` variables that git exports to hooks, so a pre-commit run lists each submodule's own index, not the superproject's.

Script tests pass every input a function would otherwise default from the environment, such as a GitHub token. CI runners and cloud sessions set `GITHUB_TOKEN`, so a test that relies on it being unset passes only on some machines.

Local selection follows imports through workspace `src/bin/*.ts` entrypoints. A test in that workspace that names the source path or the corresponding `dist/bin/*.js` path (including joined path segments) also runs when the entrypoint is affected. Keep subprocess paths explicit so selection works before a build. The CLI HTTPS and SQLite test runs under its own `vitest.ci-e2e.config.ts` because the default suite excludes it.

`pnpm run test:changed` selects test files from the working tree's changes (or `--staged`, or `--base=<ref>` / `HOBO_CHECK_BASE`). During an in-progress merge, `--staged` lists only paths that differ from every parent, the same set `agent:check` uses, so an upstream-only root input such as `mise.toml` does not select every workspace. [`scripts/dev/test-selection.mts`](../../scripts/dev/test-selection.mts) plans the run and the [Sovra](https://www.npmjs.com/package/sovra) import graph answers which tests a change reaches. A `src/` edit is also traced through its `dist/` counterpart, so dependent packages that import the built output are selected too. Each package runs only its selected files, with its own `test` script's flags and exclusions. A package runs whole in these cases:

- one of its non-code inputs changes: manifest, Vitest config, a file its Vitest config imports, test setup or data files;
- a file in it is deleted;
- its `test` script is not a plain `vitest run`;
- it has a `posttest` script, or a `pretest` script other than ensure-built, because a subset run would skip them.

A test whose own imports Sovra cannot resolve (a dynamic template-literal `import()`, or a module that is not installed) runs whenever its package changes. A root or document change selects the root tests (`scripts/`, `test/`) that name the file: by its path for a document inside a package, by its file name otherwise. Repository-wide inputs (lockfile, root configs, `test/setup/`) affect every workspace. They run `turbo run test --affected` only when `HOBO_ALLOW_BROAD_TESTS=1` or `CI` is set; otherwise only the changed workspaces' suites run. A platform without a Sovra binding falls back the same way. `--explain` prints the plan without running it and `--json` prints it as JSON. `pnpm run agent:check` uses the same selection for workspace tests, and runs it when a workspace's source, tests, manifest, `tsconfig`, or `vitest.config.ts` / `vite.config.ts` changes. `pnpm run test:watch` starts one `vitest watch` per selected package, plus `turbo watch build` for the packages whose `dist/` the selection crosses, so later edits rerun through Vitest's own module graph.

## The tools

### superpowers — `obra/Superpowers` (MIT)
A **plugin** (skills library + methodology), v6.0.3, from the `obra/superpowers-marketplace`. Adds a structured development workflow — **brainstorming** (design refinement via questions), **writing-plans**, **test-driven-development**, **systematic-debugging**, **subagent-driven-development**, **requesting/receiving-code-review**, **using-git-worktrees**, **verification-before-completion**, **dispatching-parallel-agents**, **finishing-a-development-branch**, `using-superpowers`, `writing-skills` (14 skills total). **No API keys** (optional `SUPERPOWERS_DISABLE_TELEMETRY=1`). A `SessionStart` hook loads the skills, so **enable, then start a fresh session**.
- **Install (per agent):** Claude Code is wired repo-portably via [`../../.claude/settings.json`](../../.claude/settings.json) (`extraKnownMarketplaces` + `enabledPlugins`) — opening the repo auto-enables it. Codex / Copilot install per-machine: `<agent> plugin marketplace add obra/superpowers-marketplace && <agent> plugin install superpowers@superpowers-marketplace` (the setup script runs these when those CLIs are present). Unlike the skills tools, this is a **global plugin**, not committed skill files.

### mattpocock/skills — `mattpocock/skills` (MIT)
A checked-in collection of engineering skills lives in `.claude/skills/` and `.agents/skills/`. The skills cover domain modeling, code structure, diagnosis, testing, and implementation while following the common repository policy. They require no API keys. Keep planning and design documents in HoBo Linear or another authorized external tool. The `triage` skill records rejected requests in Linear and searches Linear for earlier rejections, instead of keeping an `.out-of-scope/` folder in the repository.

### impeccable — `pbakaus/impeccable` (Apache-2.0)
A **design skill** for AI harnesses (npm `impeccable`, homepage
[impeccable.style](https://impeccable.style)). The checked-in skill supports
visual review and implementation across Claude Code, Codex, Cursor, and Copilot.
**Standing duty on visual work** (TUI, dashboard, Evidence and `apps/site/`): run
`critique` then `audit` (and `polish` on P0/P1) and `pnpm run design:lint`
without being asked. `design:lint` invokes `scripts/checks/visual-tokens.mts`;
the root `test/visual-tokens.test.ts` suite pins that wiring. Rendered-surface
design lint lives beside each owning package:
`apps/mcp/test/secret-capture-design-lint.test.ts`,
`packages/internal/ui/connect/test/connect-ui-design-lint.test.ts`, and
`packages/internal/observability/status-page/test/status-page-design-lint.test.ts`. See `AGENTS.md`
“Visual quality”.

Its context command uses existing source and does not contact the network. The
image generator and concept-seed helper make network requests only when
explicitly invoked. The common source-policy hooks apply to every harness.
Surface-brief and critique-file writers reject writes; visual work uses the
implemented styles and components instead. New-work, typeset and visualize treat the
implemented source as the visual authority: they keep comps temporary unless
requested as deliverables and record no direction contract, approval record,
prompt sidecar or `DESIGN.md`. Do not invoke commands that write
planning or design documents into the repository.

Live preview sessions recover browser checkpoints after a reload or when local
browser storage is missing, provided the live server is still running. Browser
checkpoints and publication progress are tracked independently.

- **Hooks (ON by default):** the install writes `PostToolUse` manifests to
  `.codex/hooks.json`, `.cursor/hooks.json` and `.github/hooks/`, which run the
  design detector after **every** `Edit`/`Write`/`apply_patch`. Each is guarded
  (`[ ! -f <script> ] || node <script>`) so it no-ops when the skill is absent.
  Claude Code does not install the impeccable visual hook; its repository
  settings include the shared source-policy hook. The Codex, Cursor, and
  Copilot hook manifests also run the same source-policy guard after edits.
- **Install:** `npx impeccable install` from the repo root; it auto-detects
  harnesses and compiles **per harness** into `.claude`, `.agents`, `.cursor`
  and `.github`. `npx impeccable check` reports drift, `npx impeccable update`
  applies it. Committed, like the other skills. Upstream installs or updates can
  replace repository-specific skill rules. Check those rules and run the agent
  policy tests after updating the skill.
- **Mirror-gate exemption:** impeccable is listed in `VENDORED_SKILLS` in
  [`../../scripts/agent/check-skill-mirrors.ts`](../../scripts/agent/check-skill-mirrors.ts). Skills
  this repo authors live once in `.agents/skills` with `.claude/skills/<name>`
  symlinked to them; impeccable deliberately writes different files per harness
  (command prefix, provider id, Codex-only `agents/*.toml`), so it stays a real
  directory in each tree. Identical detector, live editor and browser assets link
  to `.agents/skills/impeccable`. Keep the Node entry points and provider settings
  in each harness so relative imports use the correct command prefix. Recheck
  shared links after an upstream update.

### Higgsfield MCP — `mcp.higgsfield.ai` (hosted, official)
The **official hosted** MCP connector for Higgsfield AI image/video generation
(30+ models). Registered in [`../../.mcp.json`](../../.mcp.json) as an HTTP server at
`https://mcp.higgsfield.ai/mcp`.
- **Auth:** account **OAuth**, not an API key — **no credential is stored in
  this repo**. Sign in via `/mcp` in Claude Code.
- **Approval:** project-scoped MCP servers start as *pending approval*; a human
  must approve the server before it can be used. That is deliberate and cannot
  be done on your behalf.
- **Risk:** generation requests and any prompt content are sent to Higgsfield.
  Treat it like the other network-egress tools in this table.

### HoBo relay MCP — `hobo-relay` (hosted)

Every harness's repo-level config registers `hobo-relay`, an HTTP MCP server at
HoBo's general relay, `relay.origin` in [`.hobo/hobo.json`](../../.hobo/hobo.json),
plus `/mcp` (today `https://hobo-ci.vercel.app/mcp`, the production origin the
HoBo CD pipeline deploys the relay to): `.mcp.json` (Claude Code),
`.cursor/mcp.json` (Cursor), `.vscode/mcp.json` (VS Code and GitHub Copilot)
and `.codex/config.toml` (Codex). The client signs the owner in once through
the relay's standard MCP OAuth flow and keeps the relay-issued tokens itself,
so the session lives with the relay and the client, not with one agent session,
and no pasted token is involved. `node scripts/ci/harness-mcp.mts`
rewrites the four entries from `.hobo/hobo.json` and `--check` fails when any of
them points elsewhere; `scripts/test/harness-mcp.test.ts` runs that check. The
local `hobo` server stays registered beside it for the CLI verbs.

### higgsfield-auth — repo-local skill
Mints and rotates the Higgsfield MCP token. **The standard OAuth flow cannot
complete here**: Higgsfield chooses between two flows `client_capability_based`,
Claude Code is listed under `authorization_code_pkce`, and that path needs
`http://localhost:<port>/callback` pre-registered with their Clerk tenant — it
is not, so `clerk.higgsfield.ai` *and* Higgsfield's own `/oauth2/authorize`
proxy both reject it with `redirect_uri does not match…`. Running `/mcp`
reproduces the error rather than fixing it.

The skill uses their **`device_code`** flow instead (endpoints published in no
`.well-known` path — only in the service's OpenAPI doc) and installs the result
as a plain `Authorization: Bearer` header.

```sh
node .claude/skills/higgsfield-auth/scripts/hf-auth.mjs ensure   # refresh only if needed
node .claude/skills/higgsfield-auth/scripts/hf-auth.mjs status   # 0 healthy / 2 due / 1 none
node .claude/skills/higgsfield-auth/scripts/hf-auth.mjs login    # device flow, needs the user
```

- **Access tokens last one hour**, refresh tokens 7 days — and each refresh
  rolls that window, so a running daemon makes one `login` effectively
  permanent. `ensure` refreshes if due *and* starts the background refresher.
- The daemon is **single-instance via an O_EXCL lock**, because two loops would
  consume each other's rotated tokens and break the chain. It logs to
  `~/.higgsfield/daemon.log` and exits rather than spinning when the refresh
  token is dead.
- The daemon **re-verifies its claim every iteration**, not just at startup, and
  exits when it has lost it. Claiming once is not enough: a machine suspended
  past the staleness window has already been taken over by whoever ran `start`
  on wake, and a heartbeat that silently no-ops would leave two loops consuming
  each other's rotated tokens. `stop` deliberately ignores the staleness filter,
  since "no daemon running" while one is running is the one answer it must never
  give.
- The lock holds a **uid and is heartbeated**, not just a pid. Pids are
  recycled, so a dead daemon's pid reappearing as an unrelated process would
  make `kill(pid, 0)` report it live forever and wedge `start` until a manual
  `stop`; `EPERM` did the same. A lock idle past 45 minutes is therefore
  abandoned regardless of its pid — safe, since a live holder never sleeps more
  than 15. Takeover is confirmed by re-reading the uid, so two starters
  recovering from the same abandoned lock cannot both claim it.
- **Refresh tokens rotate on every use** and the old one dies immediately.
  Never call `/refresh` with curl during a session — that consumes the stored
  token and the next `ensure` fails. The store is written atomically at `0600`,
  and the response is **merged over** it rather than replacing it: a refresh
  that returns no new `refresh_token` (the ordinary non-rotating shape) would
  otherwise erase the stored one and force an interactive login.
- Credentials live in `~/.higgsfield/token.json` and `~/.claude.json`, **never**
  in the committed `.mcp.json`.
- Restart Claude Code after `login` or a header-changing `refresh`.

### ponytail — `DietrichGebert/ponytail` (MIT)
A **minimalist-coding skill**: channels a senior dev who pushes the laziest solution that works — YAGNI (does this need to exist?), standard library before custom code, native platform features before dependencies, one line before fifty. Commands: `/ponytail [lite|full|ultra]`, `/ponytail-review` (review a diff for over-engineering), `/ponytail-audit` (whole-repo bloat scan), `/ponytail-debt` (harvest `ponytail:` shortcut comments into a ledger), `/ponytail-gain`, `/ponytail-help`. **No API keys; no third-party data transmission.** Installed (6 skills) to `.claude/skills/ponytail*` (Claude Code) and `.agents/skills/ponytail*` (Cursor + Codex).
- **Invocation-based here, not always-on.** Run `/ponytail` to activate it for a session. (Upstream also supports an always-on plugin install via `/plugin marketplace add DietrichGebert/ponytail` → `/plugin install ponytail@ponytail` in Claude Code; we use the skills route to keep it opt-in and committable.) Optional global config: `~/.config/ponytail/config.json` or `PONYTAIL_DEFAULT_MODE`.


### tgrep — `microsoft/tgrep` (MIT)
A **trigram-indexed grep** for fast exact/regex search in large local checkouts. It is a local binary with no keys and no data egress. Use `pnpm run search <pattern>` before tests or semantic search. The setup script installs it in the common/devcontainer layer when possible: existing `tgrep` wins; otherwise it tries a GitHub release download through `gh`, then `cargo install --git https://github.com/microsoft/tgrep.git --locked tgrep-cli`, then a curl/python GitHub API release download for common Linux/macOS architectures.

### ast-grep — `ast-grep/ast-grep` (MIT)
A **structural search and rewrite** tool for AST-shaped queries. The repo pins `@ast-grep/cli` as a dev dependency, allows its postinstall in `pnpm-workspace.yaml`, commits `tools/ast-grep/sgconfig.yml`, and exposes `pnpm run search:structure` for configured scans. Use ad hoc patterns with `pnpm exec ast-grep run -p '<pattern>' -l ts` when you do not need a committed rule. The devcontainer recommends the VS Code ast-grep extension.

### Serena — `oraios/serena` (MIT)
A **semantic-code MCP server**: it gives coding agents IDE-like symbol search, reference lookup, and safer symbol-aware edits/refactors through language servers. It is agent/harness agnostic because it speaks MCP; this repo exposes one shared launcher, [`../../scripts/agent/mcp-serena.sh`](../../scripts/agent/mcp-serena.sh) (fails closed with setup remediation when the binary is missing), which is opt-in: no committed MCP config starts it, because evals on Claude Sonnet 5.5 showed no gain and about 11% more cost per task. Add the wrapper to your own MCP config to use it. The launcher keeps runtime state under the gitignored checkout `.serena/runtime` and disables Serena's optional dashboard windows so read-only homes and port-restricted agent sandboxes can still start the stdio server; an explicit `SERENA_HOME` or trailing launcher arguments override those defaults. The setup script runs the idempotent `serena init` even when the binary is already installed. Codex gives local MCP servers 30 seconds to initialize because Serena's first project scan can exceed Codex's 10-second default. The Vitest agent-tooling test guards the launcher environment and dashboard flag; Protobuf, CUE, and PACT are not involved in this local shell boundary. No API keys. Serena may install/use language-server dependencies for the languages in the checkout.

### RTK — `rtk-ai/rtk` (Apache-2.0)
A **Rust Token Killer command proxy** that compresses noisy shell-command output before it reaches coding agents. It is local, uses no API keys, and supports direct use (`rtk git status`, `rtk pnpm test:file <file>`, `rtk gain`) plus hook initialization for Claude Code/Copilot (`rtk init -g`), Codex (`rtk init -g --codex`), and Cursor (`rtk init -g --agent cursor`). The setup script installs it in the common/devcontainer layer when possible (existing `rtk`, Homebrew, Cargo, then upstream install script) and initializes hooks only in the selected agent-specific layer.

### hobo — HoBo's own MCP server (this repo)

After the canonical text below changes, re-extract
`hobo-setup/references/agent-tooling.md` in the repo skill mirrors and portable
plugin so `agent-plugin:check` stays green.

`.mcp.json`, `.codex/config.toml`, and `.cursor/mcp.json` register the server from source without keys. The host must start the launcher within its intended trusted HoBo checkout: the launcher cannot identify which sibling checkout the host trusted. The Codex and Cursor launchers resolve that Git worktree root and refuse an ambiguous nested Git checkout. For a HoBo checkout nested inside another repository, configure the host to run `node --import ./scripts/lib/ts-loader.mts apps/cli/src/bin/hobo-mcp.ts` with its working directory set to the HoBo checkout's absolute root. Install the workspace dependencies before starting an agent session in a fresh checkout. The source launcher answers `initialize` at once, then runs `turbo run build --filter=@hobo/cli^...` before it loads the full server and answers `tools/list`: about a second when the build is cached, about two minutes cold. `.claude/settings.json` sets `MCP_TIMEOUT` to ten minutes so Claude Code waits for a cold build instead of listing no tools; `pnpm --filter @hobo/cli test:live` proves it against the installed Claude Code from an unbuilt worktree with an empty turbo cache. Codex loads the project configuration in a trusted project when the session starts. Registration alone does not establish that the host supports a private owner form. The server exposes the CLI verbs and secret capture used by the **hobo-deploy** skill. The SDK interoperability evaluation runs the store picker through the MCP client and Apps host bridge and checks that its private form calls reach HoBo without exposing store settings to the model. A frozen workspace install supplies the pinned SDK dependencies and the preview2 shim needed by componentized fixtures. `pnpm run eval:hand-off-transcript <transcript.jsonl>` audits an agent transcript without printing owner settings; it accepts transcript paths only and rejects operator flags that would weaken the audit.

`apps/agent-plugin/` is the portable Agent Plugins v1.0.0 plugin, not the monorepo checkout root. In a HoBo checkout, `pnpm run agent-plugin:build` bundles the MCP server with esbuild into the gitignored `apps/agent-plugin/bin/hobo-mcp.mjs`; outside GitHub Actions it requires `HOBO_AGENT_PLUGIN_LOCAL_BUILD=1`, a clean working tree (including untracked files outside gitignore), and a matching reviewed commit for non-publishing PR builds. `pnpm run agent-plugin:check` requires `HOBO_AGENT_PLUGIN_LOCAL_CHECK=1` outside CI, checks plugin conformance, skill sync, applies `@hobo/agent-skills` strict frontmatter rules to repo-owned skills (every `.agents/skills` directory with a `SKILL.md` that is not listed in `skills-lock.json`), and drifts against this `agent-tooling.md` extract (mirrored under `hobo-setup/references/agent-tooling.md` in the repo skill, Claude mirror, and portable plugin). On `refs/heads/main`, checks require the per-job `GITHUB_TOKEN` for the verification step and `pnpm run agent-plugin:check -- --verify-attestation`; attestation verification pins repository, workflow, ref, and GitHub OIDC issuer identity, and PR and merge-group bundles are marked non-publishing and never accepted as main provenance. CI validates the plugin in dedicated steps: PR and merge-group jobs run `agent-plugin:build` and unflagged `agent-plugin:check`, while main's `agent-plugin-provenance` job publishes bundle provenance and `main-gate`'s attestation step runs `agent-plugin:build` and `agent-plugin:check -- --verify-attestation` with the GitHub Actions job `GITHUB_TOKEN`; `check:all` and `verify:full` do not run the plugin check. Main-gate sparse checkout includes `plugins` so the main-gate checks can read plugin sources. See `apps/agent-plugin/README.md` for the plugin layout and usage.

Use the [HoBo setup skill](../../.agents/skills/hobo-setup/SKILL.md) to connect the
server and establish an owner-store session independently of a deployment.
The initial MCP handshake describes this separation; it does not itself
authenticate a store. For a linked worktree, Codex may check trust against the
primary checkout; its effective-configuration diagnostics identify a disabled
project layer and the checkout whose trust it requires.

If the active host has no HoBo tools, try its supported discovery or reload,
then diagnose the server independently. From the checkout root, the following
isolated test initializes HoBo and lists tools using the Cursor-registered
launcher and synthetic temporary state:

```sh
pnpm --filter @hobo/cli exec vitest run test/mcp-cold-start.test.ts -t 'serves MCP through the registered launcher from a nested directory'
```

This checks that launcher with synthetic state; it does not verify the active
host's registration or actual environment, or an owner session. A separate MCP
client may also perform authorized non-sensitive work when the host cannot
attach the server. Report which client worked and which connection or private
session step remains unverified; do not infer the cause of a missing host tool
without evidence.

Connecting an agent includes connecting the owner's secret store: call
**`choose_secret_store`** with the target project directory as `cwd` (no store
settings in its arguments). It reuses an established owner store session, or
asks the owner privately: through MCP form elicitation (a store picker, then
only that store's non-secret IDs) when the host declares
`capabilities.elicitation` form mode, or through HoBo's store picker widget
(`ui://hobo/store-choice`, whose app-only `submit_store_choice` the model does
not call) when the host renders MCP Apps; that tool accepts the answer only
with the picker's 10-minute ticket and only while the selection revision is
unchanged. A host with neither gets `secure-form-unavailable` (reason
`no-private-owner-form`); nothing is asked or saved. Without a verified, scoped
owner session for that project `cwd` and family, the tool refuses with
`secure-form-unavailable` (reason `owner-setup-unavailable`). The choice is
kept in that owner session, which reads an earlier choice from the owner's
locator outside the repository
(`~/.config/hobo/projects/<project>-<hash>/secret-store.json`), and HoBo then
signs in through the owner channel (the sign-in link inside a host form, the
Infisical session, 1Password or Bitwarden hand-offs) and keeps the store's
sign-in in the server's memory. The sign-in completes inside the call on a
remote box whose host shows form elicitation; elsewhere the result is
`sign-in-needed`. Every result the agent sees carries only a
status (`established`, `sign-in-needed` with a code, `shown`,
`decline`, `invalid`, `secure-form-unavailable`) and the store's name, never project or
vault IDs, hosts, or references. Once established, `store_owner_entries` asks the owner, in one private host form per entry, for the Hostinger entries and HoBo CI relay credential HoBo needs (`HOSTINGER_API_TOKEN`, `HOSTINGER_ARC_KUBECONFIG` as one base64 line, `HOBO_CI_ACCOUNT_TOKEN`) and writes each straight into the connected store; it keeps entries already there unless `replace: true`, and returns entry names only. Once established, `hobo deploy` resolves
credential locators `owner://<NAME>` (`env://<NAME>` is refused) from that session's CD location (Infisical folder `/hobo-cd`), so provider resolvers such as Hostinger's get
`HOSTINGER_API_TOKEN` from the owner's store without the value reaching the
agent; `hobo ci fleet status|restart|start` (the `ci` tool with
`args: ["fleet", ...]`) reads the same `owner://HOSTINGER_API_TOKEN` to list and
power-cycle the CI fleet's Hostinger VPS, or, for an Infisical store without
that entry, calls Hostinger through Infisical Agent Vault: HoBo runs the
`infisical agent-vault proxy` itself on loopback for the owner's one Agent
Vault project whose `http` service covers `developers.hostinger.com` (the
signed-in identity must be an Agent Vault admin there or hold an access
bundle with the service), so the token stays in Agent Vault; it refuses with
`HOBO_CI_FLEET_CREDENTIAL_UNAVAILABLE` until one of the two is in place, and
with `HOBO_AGENT_VAULT_PROJECT_AMBIGUOUS` when the identity reaches several
Agent Vault projects;
`hobo ci fleet caches --plan|--apply|--status` (`args: ["fleet", "caches", ...]`)
reads the ARC cluster's kubeconfig as `owner://HOSTINGER_ARC_KUBECONFIG` the
same way to mount and prewarm the scale sets' node pnpm store and image cache;
`doctor` reports `ownerStoreSession` as `established` and the store's
name only. Re-run `choose_secret_store` with `reselect: true` to choose a
different store. Follow the **hobo-deploy** skill's privacy verification
before using any owner form.
When a handed-off `hobo ci up` or `hobo cd up` needs the store's own sign-in
(an Infisical access token, a 1Password Connect token, or Bitwarden's
personal API key), the `ci` or `cd` tool opens HoBo's secret capture form, or
refuses with a `HOBO_OWNER_CAPTURE name=<NAME> guide=<url>` line for the agent
to answer with `capture_secret`. The value goes to the waiting run in the
server's memory only. A shell run has no owner channel and names the HoBo MCP
route instead. Agents never use `request_credential` or another credential
store of their own: the repository's pre-tool hook denies it and
`eval:hand-off-transcript` reports it as `agent-stored-credential`.
Treat a status outside that vocabulary, an error, or a missing tool as a
stop condition. Before opening any owner form for store selection, capture, or
the lifecycle itself, apply the hobo-deploy skill's owner-channel privacy
verification. If that fails, do not open the form; report the missing secure
hand-off. A rendered form alone does not establish privacy.
The relay's existing capture adapter reads a separately configured Infisical
binding; a generic owner-store session is not yet wired to that adapter.
Its `connected` status indicates that the binding was read; it does not verify
owner authentication. `writable` reflects an active writer session. The
adapter accepts a writer identifier in tool arguments, so it is not the
private owner setup described by the setup skill. Capture results carry no
store references.

### headroom — `chopratejas/headroom` (Apache-2.0)
A **token-compression MCP server** (also a CLI/proxy) that shrinks the **context fed to the model** — tool outputs, logs, file dumps — reversibly (`headroom_retrieve` fetches originals). Local-first, **no API keys**. MCP tools surface as `mcp__headroom__headroom_compress`, `mcp__headroom__headroom_retrieve`, and `mcp__headroom__headroom_stats`. It is opt-in for the same reason as Serena; add [`../../scripts/agent/mcp-headroom.sh`](../../scripts/agent/mcp-headroom.sh) to your own MCP config to use it (fails closed with setup remediation when the binary is missing). For automatic compression of *all* traffic you can also run the proxy with `headroom proxy --port 8787`, then launch Claude with:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 claude
```

This is optional; see `headroom mcp --help`.

### gbrain — `garrytan/gbrain` (MIT)
A **knowledge-graph memory MCP server** (+ CLI) on the **Bun** runtime: `gbrain capture` ingests notes, `gbrain search`/`query` does hybrid retrieval + synthesis. Repo MCP configs launch via the shared fail-closed wrapper [`../../scripts/agent/mcp-gbrain.sh`](../../scripts/agent/mcp-gbrain.sh) (not bare `gbrain serve`) so a missing binary or initialized provider prints remediation pointing at [`../../AUTH.md`](../../AUTH.md) instead of a host "command not found". The wrapper also reaps PGLite locks whose recorded PID resolves to a non-gbrain process in the current agent PID namespace while preserving real live gbrain holders; the agent-tooling Vitest covers this namespace-crossing case. Run `gbrain init --pglite` once; local Ollama is the zero-key/local-data path.
- ⚠️ **Optional keys + data egress + cost:** remote providers read exactly one of `OPENAI_API_KEY` / `ZEROENTROPY_API_KEY` / `VOYAGE_API_KEY` from gbrain's environment and receive embedding/query text; agents never store such a key (AGENTS.md), so use local Ollama. Don't point them at content you don't want shared. Local Ollama keeps embeddings local. The PGLite store is gitignored. To disable gbrain entirely, decline its MCP server or run setup with `--no-gbrain`.


### SkillOpt — `microsoft/SkillOpt` (MIT)
A **skill optimization research harness**, not a runtime MCP server. SkillOpt treats a markdown skill as trainable external state for a frozen agent: it runs scored rollouts, proposes bounded add/delete/replace edits, accepts only validation-improving candidates, and exports a compact `best_skill.md`. It currently targets direct chat plus Codex CLI and Claude Code CLI harnesses. Use it offline when the repo has scored tasks or benchmark suites worth optimizing against; do not put it in always-on agent instructions. The setup script installs it directly from Git:

```text
git+https://github.com/microsoft/SkillOpt.git
```

It verifies `skillopt-train` and `skillopt-sleep`, and exposes [`../../scripts/agent/skillopt-sleep.sh`](../../scripts/agent/skillopt-sleep.sh) as the repo-local runner. Use the default mock backend for no-spend dry runs, then opt in to `--backend codex` or `--backend claude` when you want real replay on your own budget.

### anti-slop — `dmmulroy/anti-slop` (MIT)
**Opinionated Oxlint rules** that reject low-evidence/low-signal TypeScript patterns (chained type assertions, `unknown` parameters/returns, ad hoc `typeof` narrowing, module mocking, unjustified `as` casts, …). The plugin is **vendored, not an npm dependency**: it lives at [`../../tools/oxlint/anti-slop/`](../../tools/oxlint/anti-slop/) and is wired into [`../../oxlint.config.ts`](../../oxlint.config.ts) with every generic rule at `error` except `require-safety-comment-for-type-assertion`, which stays off; the source policy rejects `SAFETY:` notes on type assertions like any other explanatory comment. Full-repo `pnpm run lint:slop` stays opt-in because of a large pre-existing backlog. Pre-commit and `agent:check` instead run `pnpm run lint:all -- --staged` (or `--base=<ref>`), both engines over the files a commit or PR actually touches, with warnings denied, so new violations cannot land. `pnpm run lint:slop:changed` (`scripts/checks/lint-slop-changed.mts`) remains for the anti-slop engine alone. Tests and `examples/` apps are linted too: a test reading JSON or HTTP output parses it with a schema instead of an `as` cast. The lane fails closed (exit 2) when git cannot list the changed files (an unfetched or unknown `--base`, no repository), rather than reading that as an empty diff and reporting itself clean ([`scripts/test/lint-slop-changed.test.ts`](../../scripts/test/lint-slop-changed.test.ts)). **Where it actually runs:** hosted Actions are off (see the README's CI section), and the preserved `pr-gate` job only reaches the lane through `agent:check`, so on this repository the pre-commit hook is the one automatic run. The hook is installed by the root `prepare` script; a checkout installed without lifecycle scripts, or a worktree sharing another checkout's `node_modules`, never runs it, and `git commit` is then ungated. Agent sessions close that gap themselves: [`scripts/dev/ensure-hooks-path.sh`](../../scripts/dev/ensure-hooks-path.sh) sets `core.hooksPath` to `.githooks` in the repository's common git config (`git rev-parse --git-common-dir`, so every worktree shares it) when it is unset. It never replaces a value someone chose, acts only on this checkout's own repository (a copy with no `.git` of its own leaves an enclosing repository alone), ignores a `GIT_DIR` or `GIT_COMMON_DIR` it inherits (git exports one to hooks in a linked worktree), prints nothing, always exits 0, and is skipped when `HOBO_SKIP_HOOKS` or `CI` is `1`, `true`, `yes` or `on` (not `0` or `false`), as `scripts/dev/install-hooks.mts` is. It also writes the `hobo-error-catalog` merge driver that `.gitattributes` names (`scripts/ci/merge-driver.mts`), so merging parallel branches regenerates `docs/ci/errors.md` instead of conflicting; `scripts/dev/install-hooks.mts` runs the same script for a human install, and [`scripts/test/merge-driver.test.ts`](../../scripts/test/merge-driver.test.ts) merges two branches that each added an error code. **Branches older than this hook path:** a branch whose `.githooks/pre-commit` predates `6c957806` still runs `pnpm run …` from it, so once any session has set `core.hooksPath`, a commit on such a branch needs a usable pnpm. Merge `main` into the older branch before committing on it. Setting `HOBO_SKIP_HOOKS=1` before a session starts keeps that session from setting the path, but an old hook already in effect does not read it. Every agent this repo configures runs it at session start, each through its own documented event: Claude Code `SessionStart` ([`../../.claude/settings.json`](../../.claude/settings.json)), Codex `SessionStart` with matcher `startup|resume` ([`../../.codex/hooks.json`](../../.codex/hooks.json); project hooks load only once the project `.codex/` layer is trusted and the hook is reviewed with `/hooks`), Cursor `sessionStart` ([`../../.cursor/hooks.json`](../../.cursor/hooks.json)), and Copilot CLI and cloud agent `sessionStart` ([`../../.github/hooks/git-hooks-path.json`](../../.github/hooks/git-hooks-path.json)). [`scripts/test/session-start-hooks-path.test.ts`](../../scripts/test/session-start-hooks-path.test.ts) runs the script and each configured command. Any other tool, or a Codex project that is not trusted, runs `sh scripts/dev/ensure-hooks-path.sh` once per clone. Elsewhere, check with `git config core.hooksPath` (it must print `.githooks`; set it with `pnpm run prepare-hooks`), and run `pnpm run lint:slop:changed -- --base=origin/main` before opening a PR. That gap is how 34 of the 72 TS/JS files changed by the 30 squash-merges after Actions were disabled (#1552–#1581) reached `main` failing this lane; they were cleared afterwards, file by file. The selector in `scripts/dev/relevant-check-policy.ts` chooses that lane for source, automation, `oxlint.config.ts`, `tools/oxlint/`, or `biome.json` changes. The bundled `install-anti-slop` skill (mirrored in `.agents/skills/` and `.claude/skills/` via `npx skills add dmmulroy/anti-slop`, covering Claude Code, Cursor, Codex, and GitHub Copilot) handles reinstall/refresh. Each of the three copies (`tools/oxlint/anti-slop` and both skill assets) carries a `MANIFEST.sha256`, and [`scripts/test/anti-slop-vendor.test.ts`](../../scripts/test/anti-slop-vendor.test.ts) (in `test:scripts`, and selected by pre-commit and `agent:check` when a copy changes) fails when a copy drifts from its manifest or from the others. Local, no keys, no egress.

## PR package scope

Follow [One package per PR](../../CONTRIBUTING.md#one-package-per-pr). Name
the package, purpose and immediate base before editing. Check the staged work
with `node scripts/checks/pr-scope.mts --staged --base=origin/main`. For a
stack, substitute the parent branch and set `HOBO_ARCHITECTURE_BASE` to that
branch for the commit hook. Review committed work with
`pnpm agent:check -- --base=<parent>`.

The pre-commit hook runs `lint:pr-scope` through the relevant checks. It checks
the staged changes and the whole proposed PR against the merge base. The PR
gate checks the committed diff. Both count package paths from the workspace
globs and manifests, including deletions and both sides of moves. Changes
outside packages do not add a package. Reviewers still check that shared edits
are necessary and the change is small enough to review and revert on its own.
A push to trunk or a merge group can include multiple reviewed PRs, so CI
applies this limit to individual PRs.

## Repo-local skills

The **repo** skill lives in `.agents/skills/repo`; `.claude/skills/repo` links to it. Use it for setup, cleanup, search, implementation iteration, validation, commits, PRs, deployment, and final handoff. It encodes the repo's performance-first loop: search before validate, validate changed scope before package scope, validate package scope before repo scope, use fast approximate tools first, and leave exact or slow compatibility tools for final proof. Search defaults to local hybrid retrieval: OKF `index.md` files, `tgrep` when available, `rg`, `fd`, `ast-grep`, `git grep`, and memory or semantic tooling only after exact or structural search narrows the target. It does not use Google ingestion or query products by default; LlamaIndex Index v2 is documented as an optional beta/cloud path, not the default.

The **sdlc** skill coordinates implementation, validation, incremental commits, and stacked pull requests. It keeps planning state and design documents outside the repository. Every cross-package feature requires a stack of small PRs. Squash-merge each layer bottom up. Merge the current base into pushed branches. Never rebase or force-push them. Verify the changes on `main` after each squash. The coordinating agent has standing permission to review its own assigned work and squash-merge each layer without asking again. Resolve feedback and wait for all required checks and independent approvals. Respect any request to hold. **`/sdlc --finish`** resumes this process and is optional. Deployment, publication and live trials each require separate authorization. A merge is pushed only when `git merge-tree --write-tree origin/main HEAD` is clean, because GitHub runs no pull request checks on a conflicting head or on one moved by the update-branch API; agents sharing a machine commit with `HOBO_TURBO_CONCURRENCY=1` and `HOBO_RELEVANT_CHECK_CONCURRENCY=1` so the pre-commit checks run serially.

Its landing rules also cover this repository's merge queue: list the session's workstreams first, merge groups test from a detached checkout without `GITHUB_HEAD_REF`, a group past the queue's time limit is re-queued rather than rerun, the supersession workflow reports candidates for review and keeps distinct stack layers open, the merge driver regenerates the error catalog, and merged pull requests are checked against the `PRODUCT.md` delivery goal. The **hobo-setup** skill's "Working with the owner" section shows owner forms through the channel that displays them, verifies results without asking the owner to retest, never stops the process that holds an open form, and checks existing mechanisms and hard constraints before building.

The **gh-stack** skill lives in `.agents/skills/gh-stack`; `.claude/skills/gh-stack` links to it. Non-interactive CLI rules for `github/gh-stack` (`gh stack init|add|submit|sync|merge|view --json`). Install: `gh extension install github/gh-stack` (also `scripts/agent/setup-tools.sh` common layer). Docs: https://gh.io/stacks

The **optimizexp** skill reviews actual UX, DX, and AX behavior, implements improvements, and verifies them with relevant evidence. It uses source code as the visual authority and does not create planning artifacts. Its legacy feature and persona commands retain validation and project inspection, but reject synthetic scaffolds, generated review plans, and backlogs. Doctor repairs do not fabricate persona or experience documents. The design-council classifier requires council review only for visual or interactive surfaces, design-related acceptance tags, explicit requests, or a prior council cycle; other changes record a `no-visual-design-change` exemption. `test/designer-council-sdlc.test.ts` checks both sides: visual paths still require the council, and nonvisual CLI, SDK, docs and example paths are exempt only with a justification.

The **skill-creator-plus** initializer requires a complete description and
instructions. It creates only the requested `SKILL.md`, without placeholder
scripts or unfinished reference files. Its initializer and validator are
TypeScript scripts that Node runs directly (`init-skill.mts`,
`quick-validate.mts`), so creating or checking a skill needs no Python.

Repo-local skills keep Codex-valid `SKILL.md` frontmatter. `pnpm run docs:okf` validates the docs and the `repo` reference bundles.

## Progressive setup

Start with the common layer, then add one supported agent shim only when you need it:

```bash
bash scripts/agent/setup-tools.sh --help                 # flags only (no install)
bash scripts/agent/setup-tools.sh --common-only --no-gbrain
pnpm run doctor                                          # Node/pnpm + agent-tooling (AUTH/MCP/setup/PATH)
pnpm run tools:doctor                                    # pnpm doctor, biome migrate and cue fmt drift (also part of check:all)
# doctor: missing gbrain is a zero-key warn with pasteable --no-gbrain remediation (see AUTH.md)
# later, choose one supported client:
bash scripts/agent/setup-tools.sh --agent claude-code --no-gbrain
bash scripts/agent/setup-tools.sh --agent cursor --no-gbrain
bash scripts/agent/setup-tools.sh --agent codex --no-gbrain
bash scripts/agent/setup-tools.sh --agent copilot --no-gbrain
```

The setup command stops if it cannot enter the checkout before making changes.

The common layer installs agent-agnostic runtimes (`tgrep`, repo-pinned `ast-grep`, `rtk`, `serena`, `headroom`, `skillopt-train`, `skillopt-sleep`, and the **`github/gh-stack`** GitHub CLI extension for stacked PRs) and leaves per-agent plugin/skill registration alone. Agent-specific layers only install shims for the selected supported client. Devcontainers run the common layer by default through [`.devcontainer/post-create.sh`](../../.devcontainer/post-create.sh), avoiding prompts, global CLI mutations, and optional gbrain setup during container creation.

## Per-agent wiring
| | MCP servers (hobo, hobo-relay, gbrain, Higgsfield; Serena and headroom opt-in) | Skills (mattpocock, ponytail, impeccable) | Plugin / optimizer |
|---|---|---|---|
| **Claude Code** | `.mcp.json` (auto-discovered) | `.claude/skills/` (incl. mattpocock) | `.claude/settings.json` for Superpowers; SkillOpt can run offline |
| **Cursor** | `.cursor/mcp.json` | `.agents/skills/` + `.cursor/rules/` | — (no plugin support) |
| **Codex** | trusted-project `.codex/config.toml`; copy to `~/.codex/config.toml` or use `codex mcp add …` for a global fallback | `.agents/skills/` + `AGENTS.md` | `codex plugin marketplace add/install` (per-machine); SkillOpt can run offline |
| **GitHub Copilot CLI** | `.vscode/mcp.json` (`hobo-relay`) | — | `copilot plugin marketplace add/install` (per-machine) |

Committed so a clone is wired up: `.mcp.json`, `.cursor/`, `.vscode/mcp.json`, `.codex/config.toml`, `.claude/skills/`, `.agents/skills/`, shared MCP wrapper scripts, `AGENTS.md`, `CLAUDE.md`, `skills-lock.json`. Opening the repo in Claude Code/Cursor will prompt to start the `hobo` + `serena` + `headroom` + `gbrain` MCP servers — decline if unwanted.

## Install
```bash
bash scripts/agent/setup-tools.sh --help        # flags only (no install)
bash scripts/agent/setup-tools.sh --common-only --no-gbrain # common/devcontainer-safe layer
bash scripts/agent/setup-tools.sh --agent codex --no-gbrain # add one supported agent shim
bash scripts/agent/setup-tools.sh              # common + all supported shims
bash scripts/agent/setup-tools.sh --no-skillopt # skip microsoft/SkillOpt install
```
Requires: Node ≥18 (`npx`/`pnpm`) for ast-grep and skills, Python ≥3.10 (`pip`) for headroom/SkillOpt, `uv` (or Python to install `uv`) for Serena, GitHub CLI, Cargo, or curl/python/tar for tgrep, Homebrew/Cargo/curl for RTK, and Bun for gbrain. Put `$HOME/.local/bin` (RTK, headroom, Serena fallback, SkillOpt CLIs) and `$HOME/.bun/bin` (gbrain) on your `PATH`.

## Trust / provenance
- `mattpocock/skills`, `ponytail`, `superpowers`, `Serena`, `headroom`, `RTK`, and `anti-slop` are local with no egress (superpowers has optional, disable-able telemetry). `gbrain` is the only always-configured MCP tool with third-party data egress + cost; SkillOpt may call whatever model/backend you configure for offline training or sleep runs; its default sleep `mock` backend is no-spend and deterministic.
- `npx skills add … --copy` writes real files (not symlinks) so they're committable and reviewable. `skills-lock.json` pins versions.
- Review skill files before trusting them — they run with full agent permissions.


## Maintenance gates

Agent-tooling changes count as repo behavior changes. Prefer cross-agent config first: shared wrapper scripts under `scripts/`, devcontainer/common-layer setup, shared skills under `.agents/skills/` where supported, then minimal Claude/Cursor/Codex/Copilot shims. When changing one supported agent config (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`, `.claude/settings.json`, or setup scripts), check and update the peer configs in the same PR. Update `AGENTS.md`, this file, or another relevant README in the same change when editing `.agents/`, `.claude/`, `.codex/`, `.cursor/`, `.mcp.json`, or setup scripts. The `architecture:guard`, `docs:freshness`, CI, and `.githooks/pre-commit` gates enforce architecture evidence and documentation freshness before merge. The pre-commit hook auto-installs on `pnpm install` through a `prepare` lifecycle script (`scripts/dev/install-hooks.mts` and `scripts/dev/ensure-ts-autocode-links.mts`, which fail-closed checks that `ts-autocode-grounding` is linked under `packages/internal/runtime/core/node_modules` and the training cone is present — it never runs nested `pnpm install`, so prepare cannot recurse); it is skipped when `CI` or `HOBO_SKIP_HOOKS` is `1`, `true`, `yes` or `on`, and `pnpm run prepare-hooks` still wires `core.hooksPath` manually. After `pnpm run pins:fetch`, run a normal root `pnpm install` if the check fails. The hook itself is skipped under the same `HOBO_SKIP_HOOKS` values. Each agent's session-start hook (Claude Code `.claude/settings.json`, Codex `.codex/hooks.json`, Cursor `.cursor/hooks.json`, Copilot `.github/hooks/git-hooks-path.json`) runs the one shared `scripts/dev/ensure-hooks-path.sh`, so a change to that behaviour is a change to the script, not to four configs; see the anti-slop section below.

## PR impact classification (shadow)

`scripts/ci/impact-classifier.mts` classifies changed paths as meaningful or inert (identical bytes, canonical-JSON equality, whitespace-only markdown, or an unchanged TypeScript token stream once trivia is dropped; directive comments, JSDoc, shebangs and ASI-significant newlines stay meaningful). Added or deleted files, unparsable input, a missing base or tokenizer, and a change set of more than 300 paths are always meaningful. The PR impact gate runs it in shadow mode by default (`HOBO_IMPACT_GATE=shadow` repo variable): it only reports the lanes inert paths would drop, and execution is unchanged. `HOBO_IMPACT_GATE=enforce` is currently an alias for shadow — no wiring consumes the classification in any mode. Nothing consumes the meaningful-paths file yet — raw-text-scanning tests (design lint, redaction walks) and known scanner false-inert classes (regex literals, JSX text, newlines inside block comments) make inert enforcement inside `packages/**` unsafe until scan roots are modeled and the tokenizer is parser-driven, so shadow counts are optimistic and are not enforcement evidence; `off` disables classification, and a change to the classifier itself always classifies every path meaningful. The classifier is Node-builtins-only and fail-closed — without a loadable `typescript` package (the pre-install path) code files stay meaningful, and the tokenizer bails to meaningful whenever a scan stops advancing or either side fails to parse (per-extension script kind: TS/TSX/JS/JSX). `scripts/ci/dependent-tests.mts` accepts `--base=` so its root `package.json`/`turbo.json` scoping matches the workflow's `affected-lanes` decision; scripts-only manifest edits no longer widen merge-group workspace tests to the whole workspace. Tests: `scripts/test/impact-classifier.test.ts`, `scripts/test/dependent-tests.test.ts`; the latter lists by name every suite whose vitest config merges the root config, so adding such a package (for example `provider-agent37`) means adding it to that list.

## Code formatting with Biome

`biome.json` drives one repo-wide linter and formatter. What gets linted is defined once, in [`scripts/lib/lint-scope.mts`](../../scripts/lib/lint-scope.mts): everything the repository authors and maintains, wherever it lives (including `.github/actions/`, `deploy/` and root configuration files), and nothing else. It leaves out agent-tool copies of installed skills (`.agents/`, `.claude/`, `.cursor/`, `.github/skills/` and the other agent directories), tool state (`.hobo/`, `.optimizexp/`, `.impeccable/`), vendored code (`external/`, `tools/oxlint/anti-slop/`), third-party data (`apps/ci/src/eff-long-wordlist.ts`, the EFF word list), build output, generated trees (`_generated/`, `generated/`, contract API snapshots, `*.snap`; the relay's `_generated-assets/` stay linted, because their generators format them with Biome and CI rebuilds them to check the tree is clean), the `fleet-vocabulary` checker corpus (deliberately rule-breaking, never-compiled input), and every `**/*.json` file. Gitignored files are never linted: `lint:all` lists files through git, and `biome.json` turns on Biome's git integration (`vcs.useIgnoreFile`), so running Biome directly, as `lint:code:fix` and editors do, skips them too; before that, a direct run checked the gitignored `apps/site/public/examples/runtime/station.js` bundle and reported 479 errors in it. JSON is excluded on purpose: the repo pins byte-exact golden manifests, Pact fixtures, and the lockfile, and a formatter pass would break their hashes. `oxlint.config.ts` imports the same list, `lint:all` passes an engine only the files it selects, and [`scripts/test/lint-scope.test.ts`](../../scripts/test/lint-scope.test.ts) fails if `biome.json`, Oxlint or the lane disagree, checked against the files Biome actually processes. Before the audit the lane handed the engines 12,011 and 10,062 candidates, of which Biome ignored 3,926 and Oxlint linted 61 generated WIT bindings Biome skipped; now each engine receives about 7,920 files and processes all of them. The root `vitest.config.ts` keeps its two-space indentation through a formatter override, and `packages/internal/ui/connect/` no longer carries a nested `biome.json`: the root configuration now covers it with the same settings. Linting covers the same files as formatting, HTML-ish files (`.astro`, `.vue`, `.svelte`) included, and Tailwind directives parse in CSS. There is no lint budget or baseline: every finding is fixed, and warnings fail. That includes Biome's `noAdjacentSpacesInRegex`: write a run of literal spaces in a regular expression as a counted quantifier, such as `/^ {2}x/`. A file that reaches `main` with a finding through a pull request that did not run the whole-repo lint, as `scripts/test/release-integration-job.test.ts` did with an unsorted import block, fails the next whole-repo run, and that run's pull request fixes it. Run `pnpm run lint:code` to check and `pnpm run lint:code:fix` to apply safe fixes. In CI, the `pr-gate-validation` lane ([`scripts/ci/lanes/pr-gate-validation.sh`](../../scripts/ci/lanes/pr-gate-validation.sh)) runs `lint:all` (both engines, whole repository), which seeds its cache from `refs/hobo/lint-cache` as described below, so a PR lints only the files whose content no earlier run has seen. A fix to an inline `<script>` in an HTML page also changes that script's `sha256-` source in the page's Content-Security-Policy, as for `apps/site/public/github-app/index.html`; otherwise the browser blocks the script.

## Cached linting

`pnpm run lint:all` runs every code linter through one runner, [`scripts/checks/lint.mts`](../../scripts/checks/lint.mts), with a per-file result cache ([`scripts/lib/lint-cache.mts`](../../scripts/lib/lint-cache.mts)). It has two engines ([`scripts/lib/lint-engines.mts`](../../scripts/lib/lint-engines.mts)): `slop` (Oxlint with the anti-slop JS plugin, warnings denied, over every JS/TS/Astro file Oxlint would walk from the root) and `biome` (`biome check --error-on-warnings`, lint, format and import order, over every file Biome reads: JS/TS, JSON, CSS, GraphQL, HTML, Astro, Vue, Svelte and SVG in `packages/`, `apps/`, `tools/`, `scripts/`, `test/` and `examples/`). `lint:slop` and `lint:code` are those engines alone, and `lint:slop:changed` uses the same cache, running one Oxlint process at a time over batches of at most eight files. Every package's `lint` script is the `biome` engine scoped to that package (`lint.mts --engine=biome --here`), so a package lint reads and fills the same cache, and turbo's `lint` task hashes the root `biome.json` and the runner. Pass `--engine=<name,...>` to pick engines, `--base=<ref>` or `--staged` to lint changed files only, `--here` to lint the current directory only, and `--no-cache` to bypass the cache. A result is keyed on the file's path and git blob id, which is exact for rules that read one file at a time, as every rule now enabled does. An engine whose rules read across files (Biome's project rules such as `noImportCycles`, `noUnresolvedImports` or `noUndeclaredDependencies`; `lint-engines.mts` marks Biome `crossFile` as soon as `biome.json` enables one) is keyed instead on a dependency key from [`scripts/lib/lint-graph.mts`](../../scripts/lib/lint-graph.mts): a hash over the file and everything it reaches through its imports. Each import cycle is hashed as one unit. A file's reach also includes its nearest `package.json` and `tsconfig.json`, `pnpm-lock.yaml` when it imports an installed package, and the text of any import that resolves to nothing, so creating or deleting the target changes the key. Workspace packages resolve through their `exports` map, with `dist/<x>` mapped back to `src/<x>`. An import that names neither a workspace package nor an installed one, such as a path alias, depends on every source file of the owning package. Import lists are cached per blob id in `imports.cache`, and the keys in `keys.cache` under a digest of every tracked path and blob id, so a run with nothing changed skips the graph. With `--staged` or `--base`, such an engine lints the changed files plus every file that reaches a changed or deleted one; editing `packages/internal/core/patterns/src/yard-merge.ts` re-lints the 502 files that import it through `@hobo/patterns`, while editing a leaf test re-lints that test alone. `--cross-file` forces this mode on any engine; on this repository a warm full run in it takes about 270 ms, against about 225 ms for blob-only keys.

**Lint efficiency rubric.** `pnpm run lint:bench` ([`scripts/checks/lint-bench.mts`](../../scripts/checks/lint-bench.mts)) prints the metrics lint changes are judged on, each the median of three runs against a scratch cache directory: `cold` (full `lint:all` with an empty cache and no seed), `seededCold` (the same, seeded from `refs/hobo/lint-cache`), `warm` (full `lint:all` with nothing changed), `oneEdit` (full `lint:all` after one file changes), `precommit` (the pre-commit lane, `lint:all --staged`, with one staged file), `packageLint` (one package's `lint` script), `cacheBytes`, and `packageLintScripts`. Two rule metrics sit beside them: rules enforced by more than one engine (target zero) and linter processes per commit (target one). The rules follow from that: a rule the formatter, the import organizer or the compiler already enforces does not also run as a lint rule, so Oxlint's default `correctness` category is off in `oxlint.config.ts` and only the 27 native rules Biome has no equivalent for are enabled beside the anti-slop plugin, while type-aware Oxlint rules stay off because the lane does not run the type checker. Formatting and import order belong to Biome's formatter and its `organizeImports` assist, not to lint rules. That assist sorts relative imports by path, so `../checks/` sorts before `../ci/`; `biome check --write` applies the order. Biome's `useImportType` stays on beside `verbatimModuleSyntax` because not every TypeScript file reaches a type-checked project, and it autofixes. Measured on a 4-core container:

| Metric | Before | After |
|---|---:|---:|
| `cold` wall / CPU | 21,548 ms / 84,415 ms | 20,118 ms / 78,886 ms |
| `warm` | 309 ms | 225 ms |
| `oneEdit` | 476 ms | 367 ms |
| `precommit` | 1,315 ms (two processes) | 375 ms (one process) |
| `packageLint` | 745 ms (through pnpm) | 201 ms |
| Oxlint native rules / duplicated in Biome | 114 / 78 | 27 / 0 |
| CI `pr_affected` package `lint` tasks | uncached | replay the restored lint cache |
| `warm`, verdict replay and leaner change detection | 225 ms | 152 ms |
| First full run in a new worktree of a warm clone | 18.5 s | 0.4 s |
| First full run in a fresh clone (`seededCold`) | 20.1 s | 0.29 s |
| `cold` wall / CPU after Biome 2.5.2 → 2.6.10 | 20,118 ms / 78,886 ms | 14,004 ms / 51,456 ms |
| `cold` wall / CPU after Oxlint 1.79 → 1.96 | 14,004 ms / 51,456 ms | 13,064 ms / 50,914 ms |
| Files handed to Biome / Oxlint (lint scope audit) | 12,011 / 10,062 | 7,925 / 7,913 |
| `cold` wall / CPU after the scope audit | 13,064 ms / 50,914 ms | 11,315 ms / 43,853 ms |
| Anti-slop engine cold on 9,194 files after Oxlint 1.96 → 1.98 (four processes, interleaved runs on one machine) | 8,805 ms | 7,775 ms |
| One-file Biome check through the platform binary instead of the Node launcher (mean of ten runs) | 89 ms | 47 ms |
| `lint:all`, nothing changed, after the lint scope became one compiled pattern (17,093 tracked paths: 23 ms → 2 ms) | 237–242 ms | 199–225 ms |
| One-file Oxlint run started with the running Node binary instead of the `node_modules/.bin` shell launcher (ten runs) / `lint:all` after one edited file (interleaved, median) | 182 ms / 440 ms | 160 ms / 432 ms |
| `lint:test-deps`, nothing changed | 11,645 ms | 287 ms (653 ms through `pnpm run`) |
| `lint:boundaries` (runs in every `build:packages`), nothing changed | 5,010 ms | 257 ms (454 ms through `pnpm run`) |
| `lint:oracles` (ESLint), nothing changed | 4,456 ms | 240–305 ms (519–614 ms through `pnpm run`) |
| `lint:domain-boundaries`, nothing changed | 748 ms | 260–300 ms |
| `lint:shell:changed`, nothing changed (Node type stripping instead of `tsx`) | 243 ms | 108–127 ms |
| `pnpm run lint:lanes`: all seven lint lanes, nothing changed | 23 s (seven `pnpm run` calls) | 266–293 ms |
| `lint:all` with the compile cache set before Node starts and passed to Oxlint, nothing changed / one edited file (interleaved runs) | 231 ms / 495 ms | 190 ms / 436 ms |

The other lint lanes replay the same way. `lint:test-deps` and `lint:boundaries` parse every source file with the TypeScript compiler to read its imports; [`scripts/lib/module-facts-cache.mts`](../../scripts/lib/module-facts-cache.mts) keeps each file's parsed imports in `.git/hobo-lint/module-facts.json`, keyed by path and content under a fingerprint of the parser and the TypeScript version, so only new or edited files are parsed again, and `lint:test-deps` finds each file's package by walking up its directories instead of scanning every package, loading TypeScript with `require` so Node does not scan the compiler for ES module exports; `lint:boundaries` and `lint:domain-boundaries` read the same parse cache and load TypeScript only when a file needs parsing. [`scripts/lib/check-verdict.mts`](../../scripts/lib/check-verdict.mts) then keys each lane's whole result by a digest of every tracked and untracked file's blob id, checked-out submodule state, the Node version, the lane's own inputs outside git and its arguments, and replays the last 16 results without loading the checker or TypeScript; a run whose digest matches none of them computes and stores a new one, so reverting an edit replays at once. `lint:boundaries` still prints the current commit as `workspace_rev`, and the PR off-path lane reruns `build:packages` when the package-boundary checker in `scripts/checks/` or `scripts/lib/` changes. `lint:domain-boundaries`, `lint:oracles` and `lint:docs --all` (run from the repository root) replay the same way; on a miss `lint:oracles` runs ESLint with its own content cache under `node_modules/.cache/hobo-lint/`, and stores only a finished verdict, never a crash. [`scripts/checks/lint-lanes.mts`](../../scripts/checks/lint-lanes.mts) (`pnpm run lint:lanes`) digests the tree once and looks up the stored verdicts of `lint:test-deps`, `lint:boundaries`, `lint:oracles`, `lint:domain-boundaries` and `lint:docs` in its own process while the other lanes start, using the lane keys in [`scripts/lib/lane-verdicts.mts`](../../scripts/lib/lane-verdicts.mts) that the lanes themselves use; it starts only the lanes without a passing stored verdict, all at once from their `package.json` commands, without a `pnpm run` per lane, prints each lane's time and shows the output only of lanes that fail. `lint:all`, `lint:code` and `lint:slop` set `NODE_COMPILE_CACHE` (under `node_modules/.cache/`) before Node starts, so a warm run reuses the compiled runner instead of starting the TypeScript stripper, and the runner passes the cache directory on to the Oxlint processes it starts. [`scripts/test/check-verdict.test.ts`](../../scripts/test/check-verdict.test.ts) covers replay, the in-process verdict lookup, edits, new files, inputs outside git, reverts, arguments and the parse cache.

The cold run is bounded by the engines themselves (Biome 2.6 parses, formats and lints about 8,000 files, in half the CPU time 2.5 took, and the anti-slop JS plugin costs about 3 s a process to receive each file's AST), and a warm run by process start, TypeScript stripping and `git status`, about 50 ms each. On a GitHub-hosted runner with no restored cache, the first `lint:all` gate took 35 s and still caught an import-order finding that a merge from `main` had brought in. Biome runs with `--error-on-warnings`, so a warning fails the gate and a notice does not. A file whose bytes match `main` is still rewritten when this branch's `biome.json` would reformat it. The cache is what moves the everyday cases: a commit or PR pays only for the files whose content no earlier run has seen.

No machine has to pay the cold run. On every push to `main`, the `Main build cache` job runs `lint:all`, seeded from the previous publication, and publishes each engine's result file as a commit on `refs/hobo/lint-cache` ([`scripts/ci/lint-cache-seed.mts`](../../scripts/ci/lint-cache-seed.mts)). Its relay pins the same `relayrunner/actions` commit as the other Fabric relays (v1.4.0). Only that trusted main-branch job writes the ref; pull requests never do. The lint step is capped at 5 minutes and the publication at 3, and a lint failure there never fails the job. When an engine's local cache is missing or was made under another fingerprint, `lint:all` copies the matching result file from the local `refs/hobo/lint-cache`, and fetches the ref from `origin` once (20 s timeout, no prompt) if the local copy is absent or does not match. Results are keyed by content and fingerprint, so a seed made under different rules, linter versions or config is never used, and a seed entry only answers for a file whose path and blob id are identical. A fresh clone's first full run then lints only the files that differ from `main`: 0.29 s instead of 20 s on the 4-core container. `HOBO_LINT_SEED=0` turns seeding off. [`scripts/test/lint-seed.test.ts`](../../scripts/test/lint-seed.test.ts) covers seeding from the local ref, refusing a seed made under another config, fetching from a remote, and the publication calls.

A file's result is keyed by its path and git blob id (from `git ls-files -s`, and `git hash-object` for edited and untracked files), under a fingerprint of the engine's inputs: the linter's `package.json` version, `oxlint.config.ts`, every tracked file under `tools/oxlint/`, every `biome.json`, `.editorconfig` and `.gitignore`. A changed fingerprint drops the engine's whole cache, and in changed-file mode a changed fingerprint file widens that engine to the whole repository. Clean results and findings are both cached, so an unchanged file never reaches the linter again and its findings are replayed. Nothing from a linter process that did not finish normally is cached: exit 0, or exit 1 with the linter's own summary line, is required. A finding is keyed by the file it names; an absolute path, as newer Biome releases print in their GitHub reporter, is made relative to the repository root first. Every enabled rule is per-file, which is what makes the cache exact. Biome's project and type domain rules read other files, so a Biome config that enables `domains` or one of those rules switches Biome to the dependency keys described below. The cache lives in the repository's git common directory, `.git/hobo-lint/` (override with `HOBO_LINT_CACHE_DIR`), so every worktree of a clone shares it; results are content-addressed, so a branch replays any file another worktree already linted, and a new worktree's first full run took 0.4 s instead of 18.5 s. There is one result file per engine. A full run keeps the current tree's entries first and older ones up to three times that count, so switching branches does not throw away the other branch's results. Each engine also records a verdict: a digest of its fingerprint and every selected file's key, with the result. A run whose digest matches replays the verdict without reading the per-file cache. Misses are split across one Oxlint process per CPU, because Oxlint runs JS plugins on a single thread, and each process runs with `--threads=1`: Oxlint reserves a 2 GiB block of address space per thread up front, and a process per CPU each with a thread per CPU panicked in `oxc_allocator` on runners with a few GiB of memory. The runner reads the working tree with two git commands run in parallel (`ls-files -s` and `status --porcelain --untracked-files=normal` with `core.untrackedCache`, expanding any untracked directory with `ls-files -o`), and derives each engine's config file list from that same listing and opens a child's stdin only when it sends input (`hash-object --stdin-paths`). A git command that exits before reading therefore cannot raise `EPIPE`, which on a loaded runner failed every cache test. [`scripts/test/lint-cache.test.ts`](../../scripts/test/lint-cache.test.ts) covers replay, edits, config invalidation, crashed runs and deletions.

Measured on a 4-CPU cloud container over 9,600 files: the commands this replaces take about 39 s (`oxlint .` 9.4 s, `turbo run lint` across 177 packages 28 s, `biome format scripts/ test/` 0.7 s). A cold `lint:all` takes 16 s, a warm one 0.26 s (about 150x), and a warm run after editing one file about 0.5 s. Findings match `oxlint --deny-warnings .` exactly, and injected violations in a package, an app and a script are reported identically to the original commands.

Replacing the engines was measured too, on the same machine. With any anti-slop JS rule enabled, Oxlint costs about 5 s of fixed JS-plugin overhead (native rules alone take 1.2 s). ast-grep with three of the patterns took 2.6 s, `deno lint` 7.3 s and semgrep with one rule 13 s. None of them has the scope analysis that `no-module-mocking` and the `Reflect` rules use, so a port would lose checks. Biome was also weighed against Oxlint's native rules before widening it to the whole repository, over the same 8,030 JS/TS files: Oxlint ran in 3.0 s and Biome lint in 10.6 s cold. Oxlint has an equivalent for 181 of Biome's 228 stable recommended JS, TS and JSX rules, and for none of its CSS, GraphQL or JSON rules; among the missing ones are `noUnusedImports`, `noUnusedFunctionParameters`, `noGlobalIsNan` and `noOctalEscape`, and the mapped rules' defaults differ enough to report 20,367 new findings. Swapping would drop checks, so Biome stays the rule source and the cache removes the cold-run difference (a warm full `lint:all` takes 0.11 s). `oxfmt` formats in 0.8 s against Biome's 5.2 s, but even configured for tabs it would reformat 1,094 files Biome already accepts, so Biome stays the formatter. The cache gets the speed-up without changing a rule.

## Fast local checks with Turborepo

The portable MCP bundle targets Node.js. Alchemy's alternate Bun platform modules and Sigil's optional React DevTools remain runtime imports.

Pre-commit checks now route through `check:relevant:staged`, which discovers staged files and runs only the gates tied to those paths. Edits under Alchemy Domain packages (`packages/{economics/broker,cd/core,ci/core,providers/ci/gh-actions,economics/dispatcher,core/stations,economics/backend-routing}/src/domain/`, matching `*-domain.test.ts`, `scripts/checks/domain-boundaries.mts`, or `scripts/lib/ci-neutral-import-boundary.mts` with `scripts/test/ci-neutral-import-boundary.test.ts`) also select `pnpm run lint:domain-boundaries`; that gate scans quoted JSON secret-shaped keys (`"token":`, `"api_key":`, …) and `../host` / `../../ci-gh-actions` escapes, not only camelCase schema fields; TypeScript changes in those workspaces select impact-scoped `pnpm run typecheck:effect -- --staged`; and edits under `packages/internal/providers/ci/gh-actions/src/relay-checks/` select the package-local `test/relay-checks.test.ts` vitest lane. Before it, the hook runs its guards on the staged files themselves: `generated:guard`, `plans:guard --staged`, `secrets:staged` (Betterleaks), `secrets:guard --staged` (agents never store secrets: no added Actions secret or variable references beyond the per-job `GITHUB_TOKEN`, secret files, environment credential reads, `env://` locators, secret-storing commands, or committed store coordinates such as real-looking project, identity, team or deploy project ids under binding keys, which live only in the owner's secret store), and `source:guard --staged`, which refuses new explanatory comments and planning or design documents (AGENTS.md, "Plans are not committed"); `scripts/test/pre-commit-hook.test.ts` pins that order. Neither the hook nor that runner needs a package manager for root-script gates. Both start root scripts through [`scripts/dev/run-script.mts`](../../scripts/dev/run-script.mts) (Node 22, which `engines` requires), which runs a package.json script from the repository root with `node_modules/.bin` first on PATH, as pnpm does, and hands it its arguments as positional parameters (`sh -c '<script> "$@"'`), never as shell text: `node --run` escapes `'` wrongly, so a base branch whose name held `'` and `;` could corrupt the base or run a command ([`scripts/test/run-script.test.ts`](../../scripts/test/run-script.test.ts), [`scripts/test/pre-commit-hook.test.ts`](../../scripts/test/pre-commit-hook.test.ts)). The runner starts each `pnpm run <script>` gate the policy names that way and each `pnpm exec <bin>` gate from `node_modules/.bin` (`withoutPackageManager` in `scripts/lib/env.ts`, tested in `scripts/test/without-package-manager.test.ts`); an exec of anything but a plain binary name that is installed (an option such as `--filter`, a path, `node`) is refused rather than guessed at, and a gate that cannot start fails with its reason ([`scripts/test/run-relevant-checks-start.test.ts`](../../scripts/test/run-relevant-checks-start.test.ts)). Installs, scripts with `pre`/`post` scripts (which the launcher does not run), root scripts that call pnpm themselves (`install:check`, `test:schema`, `test:property`, `test:contract:*`), Windows, and the `turbo` package-test lanes (turbo runs each package's script through the package manager, so any commit touching a workspace package needs it) still need pnpm; without it those gates fail and the commit is refused. Before any gate, the hook checks that the base is a commit (`git rev-parse --verify`); when `fetch:pr-base` fails it shows the fetch's own error and names `HOBO_ARCHITECTURE_BASE=<ref>`, which skips the fetch; and with no `node_modules` it stops with one line naming the install step and `HOBO_SKIP_HOOKS=1`. No-arg `pnpm agent:check` defaults to `HEAD~1`, so a small committed rebase repair validates that latest change instead of replaying every package touched by the whole PR; pass `--base=origin/main` when intentionally validating the full branch against the PR base. Every gate is chosen from that changed-file list, so when git cannot produce it (an unknown or unfetched `--base`, `HEAD~1` in a depth-1 clone, no repository) `agent:check` exits 2 and names the base, instead of reading the failure as an empty scope and printing `ok` ([`scripts/test/run-relevant-checks-git-failure.test.ts`](../../scripts/test/run-relevant-checks-git-failure.test.ts)); in a shallow clone it names `git fetch --deepen=1` for a `HEAD~n` base, and in staged mode a `--base` it is given must be a commit, since the gates receive it. `lint:docs:changed` and `lint:docs:staged` fail closed the same way ([`scripts/test/run-linters-git-failure.test.ts`](../../scripts/test/run-linters-git-failure.test.ts)). A file list is only as good as the buffer that reads it: Node stops a child whose captured output passes 1 MiB (`ENOBUFS`), and main's `git ls-files` passed that, so `lint:docs` (`--all`) failed with "git could not list the tracked files" while the PR lane (`--base=origin/main`) still passed. The gates that capture a git file list without a bound of their own (`run-linters.ts`, `check-docs-freshness.ts`, `check-technical-standards.ts`) read it with `GIT_OUTPUT_MAX_BUFFER` (64 MiB, `scripts/lib/git-output.ts`), and [`scripts/test/git-output-bound.test.ts`](../../scripts/test/git-output-bound.test.ts) feeds each a repository whose tracked and staged lists exceed the default. Workspace packages under `packages/`, `apps/`, `tools/`, and `examples/` are tested through their own pnpm workspaces when package-test-relevant content changes under `src/`, `test/`, `tests/`, `type-tests/`, `features/`, `contracts/`, `simulation/`, `scripts/`, package metadata, protobuf, CUE, or Pact fixtures. The router batches all touched workspaces into one `pnpm exec turbo run test --filter=./<workspace> …` invocation: `turbo.json` runs with `envMode: "strict"` (so harness-injected `NODE_OPTIONS` never reaches test processes and cannot poison cache keys), task hashes cover only declared inputs (markdown excluded), and unchanged workspaces replay from `.turbo/cache` instead of re-executing. Move-only taxonomy churn and README-only edits still flow through architecture, docs, and standards gates, but they do not schedule every moved package. Protobuf/CUE edits inside a package stay on that isolated workspace path; CUE-backed data-model folders must live inside the owning project/package, and root contract/schema edits outside a package run repository `test:schema` by default. Broad root unit and consumer/provider contract sweeps are final/all-validation lanes only: pass `--final` or `--all` when intentionally paying for that breadth. Root/shared Pact changes mark contract scope, but default relevant checks stay on architecture, docs, root-test, and schema lanes available from the touched paths; broad consumer/provider verification requires explicit final/all validation. Draft-local Pact changes are covered by the owning workspace test instead of escalating to the global `test:contract` sweep. Root scripts and tests are also type-checked: `pnpm exec turbo run typecheck:root` (root `tsc --noEmit` over `scripts/` and `test/`, with `turbo.json` building `@hobo/manifest-bindings`, `@hobo/bindles`, `@hobo/ci-core`, `@hobo/claims`, `@hobo/fleet-connectivity`, `@hobo/core`, `@hobo/economics-dispatcher`, and `@hobo/data-kv` first so imports resolve (the list must cover every workspace package root `scripts/`/`test/` type imports reach — clean ephemeral runners have no leftover `dist/` to mask a missing entry)) runs whenever those paths change. Independent relevant checks run after any package-install guard with bounded concurrency of four by default; set `HOBO_RELEVANT_CHECK_CONCURRENCY` when a CI worker can safely run more or less. Expensive global validators stay impact-scoped: agent evals run only for eval/prompt paths. Root `package.json` changes that only add or update scripts, lockfile importer-only updates, and root task-graph metadata still run install, root-test, standards, docs, architecture guards, and touched workspace tests, but they do not force the all-package `turbo run build typecheck test --filter=[HEAD^...HEAD]` lane (with `lint:all -- --engine=biome --base=HEAD^` in place of the package `lint` tasks; changed `examples/` still run their own `lint` scripts) unless the caller passes `--build` explicitly. A staged test-only change runs the changed test files directly in their package; a file a package's `test/support/release-integration-test-files.ts` lists runs under that package's `vitest.release-integration.config.ts`, because its default config excludes it and would otherwise report no test files ([`scripts/test/script-test-runners.test.ts`](../../scripts/test/script-test-runners.test.ts)). The selector lives in `scripts/dev/relevant-check-policy.ts` so root tests can assert gate choice without executing those gates. The runner has a second guardrail: if selector output includes broad root unit or contract scripts without `--final` or `--all`, it exits before launching them. The relevant-check path also runs `pnpm run case:check` (Windows case-collision preflight), and one `pnpm run lint:all -- --staged` (Biome and anti-slop Oxlint on the changed files through the lint cache, warnings denied; a changed engine config widens it to the whole repository) for source or automation changes; tracked paths that differ only by case should be handled as separate Windows hygiene work instead of being folded into unrelated cleanup. The architecture guard enforces a single-lockfile rule on every run: it scans all tracked paths (not only the diff) and fails when any nested `package-lock.json`, `yarn.lock`, or `pnpm-lock.yaml` exists — only the root `pnpm-lock.yaml` is allowed (`single-lockfile`), because per-package npm installs drift from the workspace resolution pnpm actually uses. The workspace likewise carries one TypeScript: the root `typescript` devDependency. Package scripts call plain `tsc` (the root `.bin` is on `PATH` under pnpm), and tests that compile TypeScript consumers spawn `node` with the `typescript/bin/tsc` script under the repo's `node_modules` — never `npx`/`npm exec` with a pinned `typescript@x.y.z`, which fetched a second compiler from the network at test time. Turborepo stores cache entries under `.turbo/` and reuses them across Windows, macOS, Linux, and devcontainer runs when inputs are unchanged.

On Windows, `scripts/dev/run-relevant-checks.ts` invokes nested pnpm commands through `cmd.exe /d /c pnpm.cmd`.
This keeps the staged hook path usable in shells where `pnpm` is not directly executable from
`child_process.spawnSync(..., { shell: false })`.

Use these commands when working locally or as an agent:

Use `pnpm run check:changed:build -- --base=<ref>` only when you intentionally need the broad package graph build/typecheck/lint/test lane; the default changed-file agent check stays on impact-scoped install, root tests, docs, standards, and architecture gates.

`standards:check` accepts `--base=<ref>` and falls back to `HEAD~1` when that ref is unavailable in a sandbox checkout without remotes; normal clones should still pass `origin/main` or the PR base.

- `node --experimental-strip-types scripts/dev/run-script.mts check:relevant:staged` (or `pnpm run check:relevant:staged`) before commit; this is the hook path and should stay fast.
- `pnpm run agent:check` after committing a focused fix; it compares the latest commit with `HEAD~1`. A planned step that cannot start, such as a `pnpm exec turbo` step with turbo not installed, fails with its reason rather than a stack trace.
- `pnpm run check:relevant -- --base=origin/main` when intentionally validating the whole branch against the PR base.
- `pnpm run test:fast` for root test-runner smoke checks; it is root-only, quiet, and writes no runner log artifacts.
- `pnpm run test:unit:quiet` when the full unit lane is needed without heartbeat/pass spam or runner log artifacts.
- `pnpm run test:all` only for full-repo verification or before merging large cross-cutting changes.

The non-staged relevant-check runner forwards its selected `--base` into
`docs:freshness` so PR impact checks evaluate the same merge-base file set even
after install or generated-contract steps touch the local working tree.
It also forwards `--staged` to `standards:check` only for staged validation;
latest-commit and PR-base checks use standards' worktree/base mode.
`docs:freshness` ignores every path under `node_modules`, including the
deps-layer symlinks a CI job links into each workspace package.

When merging `origin/main` into an active branch, recently merged
workspaces may require fresh `pnpm-lock.yaml` importer entries. Keep those
lockfile updates with the merge repair and rerun the normal relevant check path
instead of treating them as unrelated churn.
A text merge can also leave an importer naming a snapshot the other side
removed (for example a `vitest@…(tsx@<old>)` peer string after a tsx bump), and
`pnpm install --lockfile-only` does not notice it; `pnpm install
--frozen-lockfile` reports `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`. Point the
importer at the snapshot the workspace resolves, or run
`pnpm install --lockfile-only --fix-lockfile`, and confirm with a frozen install.
After dependency bumps, run `pnpm dedupe` so transitive packages that several
ranges can share collapse onto one version; a plain install keeps whatever
older versions the lockfile already holds.
Check what a dedupe moves before keeping it: a dependency can change generated
output across minor versions. For example, zod 4.6 emits the provider union under
`$defs.Provider`, while zod 4.4 emitted it at the root. Regenerate and verify
`@hobo/ci-gh-actions`' shipped provider schema when its zod version changes.
A dedupe cannot merge versions a dependent pins exactly. Root `pnpm.overrides`
entries such as `vercel>esbuild` move those pins onto a version already in the
tree, reducing the number of native esbuild binaries in an install.

Agents should prefer the narrowest command that covers the changed files, and should avoid running `pnpm test` or `pnpm run test:all` after edits that touch only one isolated package unless a shared script, root dependency, or contract generator changed. Search first (`pnpm run search <text>`, then ast-grep for code shape), run single-file Bun/Vitest feedback during implementation, and reserve the turbo-backed `pnpm run validate:final` for final validation.

### Tooling choice: pnpm + Turborepo

Research pass, 2026-06-29: Bun has the fastest headline installer and is worth revisiting for Bun-runtime packages, but this repo remains Node-based and needs strict monorepo filtering, workspace linking, lockfile auditability, and CI-compatible security gates. pnpm is the best package-manager fit for HoBo because it combines a content-addressable store, strict dependency graph, strong workspace filtering, and mature Node compatibility. Turborepo remains the task runner because it adds cross-package task caching on top of whichever package manager owns installs, without requiring the repo to adopt Vite or Bun as a runtime.

Chosen stack:

- Package manager: `pnpm@10.33.4` via `packageManager` and `pnpm-lock.yaml`.
- Task runner/cache: `turbo@2.11.10` via `pnpm exec turbo`, pinned in both
  `package.json` and `mise.toml`.
- Runtime for checks: Node >=24, matching `package.json` engines.
- Bundler/dev server: none by default; add Vite only for runnable browser apps, not for docs/proof packages where it would add startup and dependency cost without serving a hot-reload UI.
- Bun: not default. Use only for isolated proof packages that deliberately target Bun APIs or can prove Node-compatibility parity and faster measured gates.

Build-script security is configured through `allowBuilds` in `pnpm-workspace.yaml`: only `@ast-grep/cli`, `@bufbuild/buf`, `esbuild` and `protobufjs` may run install-time build scripts. Workspace packages pin one `esbuild` version (0.28.2) so installs and the bundled CLI image use the same build of esbuild.

### Isolated test temp/log directories

`scripts/dev/run-tests.ts` creates one isolated directory per invocation under the OS temp root, scoped by workspace hash and worker id: `<os-tmp>/hobo-design-tests/<workspace-hash>/<worker-id>/run-*`. Each batch receives its own child temp directory through `TMPDIR`, `TMP`, and `TEMP`, so parallel workers do not share global temp logs or unrelated temp context. Set `HOBO_TEST_TMPDIR` only when a worker needs a different temp base; the runner still creates isolated run and batch children beneath it.

Tests that create Git repositories must clear inherited `GIT_*` variables before supplying fixture-specific overrides. Variables such as `GIT_DIR`, `GIT_INDEX_FILE`, and `GIT_CONFIG` can direct `git init` or `git config` at an unrelated repository or configuration file. Git exports repository-location variables to hooks, so the merge-group test exercises these inherited values.

The runner does not write batch logs for passing tests. Failed batches keep a bounded output tail in memory; normal runs persist that failure tail to the isolated batch directory, while `--quiet` or `--no-artifacts` keep it off disk and print it only on failure. Use `pnpm run test:fast` for a quiet, no-artifact root smoke lane. Use `pnpm run test:unit:quiet` for the legacy root/draft unit graph with turbo output limited to errors.

### Fast docs linting

Docs linting follows the same rule as tests: local hooks lint only changed markdown. `pnpm run lint:docs:staged` reads staged paths, skips immediately when no markdown changed, and passes only relevant files into the CLI/design doc linters. It automatically falls back to a full design-doc scan when a shared catalog changes (`docs/reference/cli-verbs.md`, glossary, ADR index, event-family catalog, or traceability), because those files can invalidate references outside the touched file set. Full lint remains available with `pnpm run lint:docs` for CI or broad documentation refactors.

### EffectTS, Alchemy Domain, and Rivet hosting & testing

The optional `@hobo/iac-alchemy` adapter separates pure `@alchemy.run/domain` models under `src/domain/` from portable runtime hosts under `src/host/` (both covered by `anti-slop-effect/no-service-constructor-imports` in `oxlint.config.ts`). Package `typecheck` scripts run both `tsconfig.json` and `tsconfig.domain-tests.json` so compile-time `@ts-expect-error` negative proofs are checked alongside `@effect/tsgo` (`pnpm run typecheck:effect`). Host packages compose `Domain.InMemory`, `@hobo/iac-alchemy/host/sqlite` (`createSqliteDomainPlatform`), and `@alchemy.run/domain/Rivet` (`DomainRivet.layerDurableObjects`) plus RivetKit SQLite actors (`rivetkit` / `rivetkit/db`), declaring `@alchemy.run/rivet` and `rivetkit` as optional `peerDependencies` and `devDependencies` on publishable packages. Domain and host suites verify `await Effect.runPromise(story())`, `Story.make` BDD specs, shared `ExternalSystem` adapter conformance and `ExternalSystemSchemaError` drift rejection, `Api.clientInProcess` plus real HTTP round-trips (`NodeHttpServer.layerTest` + `Domain.protocolHttp("")`), SQLite restart durability, and live `rivetkit/test` (`setupTest`) actors with `vi.waitFor` broadcasts and bounded `expect.poll` schedule checks. The CI and CD Domain models live in `@hobo/iac-alchemy/domain/ci` and `@hobo/iac-alchemy/domain/cd`. The station routing Domain model lives in `@hobo/iac-alchemy/domain/stations`. The backend routing and dispatcher Domain models live in the optional `@hobo/iac-alchemy/domain/backend-routing` and `@hobo/iac-alchemy/domain/dispatcher` adapters. See `.agents/skills/alchemy-domain/SKILL.md` for full details.
