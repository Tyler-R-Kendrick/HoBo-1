# Repository rules for every agent

These rules apply to every agent, plugin, skill, and harness and take precedence
over conflicting repository workflow guidance.

## Bindles and Yards

A Bindle is an application package. A Yard represents a cloud hosting
provider. Local hosting is the only exception. Use `hobo up` to deploy a
Bindle. For local deployments, `hobo up` sets up hosting automatically.
Use `hobo doctor` to diagnose hosting issues. Keep application names,
configuration and service graphs in the Bindle. Keep CLI commands,
provider selection, platform types and global flags application-independent.
Use the term Bindle for the complete application, even if the request calls
it a bundle. A Station registers eligible Yards. HoBo CD is optional.
Before claiming a deployment, verify the Bindle, the selected hosting target,
the deployment record from HoBo and the running application. Starting the
application directly proves only that the application runs.

## Working rules

- Do not create GitHub blobs directly, including through the Git Data API or
  blob-creation tools. Use local Git commits and `git push` for repository changes.
- Write self-documenting code. Do not add explanatory comments, commented-out
  code, TODOs, FIXMEs, or other deferred-work markers. Refactor names, types,
  and functions to make intent clear. Retain only required license notices and
  directives consumed by compilers or tools, such as `/* @vite-ignore */` for
  dynamic imports. Required `domain-view:` and `parallel-type-allowed:` markers
  and TypeScript directives must contain no explanatory text. Preserve comments
  used as input
  by comment-driven training and its executable fixtures. Independent
  submodules follow their own rules unless their work is explicitly requested.
- Treat TODOs and other deferred markers as flags. Resolve a small in-scope
  task directly or record genuinely unfinished work in the HoBo Linear team,
  using an existing issue when possible, before removing its marker. Do not
  invent feature work or change behavior merely to remove a comment.
- Keep each PR small, independently testable and scoped to at most one pnpm
  workspace package. Split unrelated work. Include shared files only when the
  change requires them. Base a PR on `main` unless it depends on work that
  has not landed; stack only real dependencies. For a vertical feature
  crossing packages, use a PR stack with a branch and PR per package layer,
  dependencies first. Review each diff against its immediate parent and land
  the stack as one unit with `pnpm run stack:land`. Follow
  [One package per PR](CONTRIBUTING.md#one-package-per-pr).
- The coordinating agent has standing permission to review its own work
  and merge each assigned PR without asking again. Review each diff
  against its immediate base, resolve actionable feedback, and wait for all
  required checks and independent approvals. Land green stacks as one unit
  with `pnpm run stack:land -- --apply` unless the user asks to hold them. This permission does not authorize
  deployment, publication, or live trials. Each requires separate authorization.
- Follow [PR evidence](.agents/skills/sdlc/pr-evidence.md) from draft through merge.
  Capture acceptance and regression checks during development. Publish a sanitized
  report for the tested commit to each PR’s Artifacts tab and link it in the body.
  Use the documented fallback if unavailable. Refresh after fixes or restacks and
  inspect current results before ready, approval or merge.

- Do not run GitHub Actions validation on draft pull requests. The first routing
  job on every `pull_request` workflow skips draft events, so no Fabric runners
  start until the pull request is marked ready for review. Review and validate
  work locally while it stays draft. Use offline checks and fixture transports.
  Never require live accounts, deployments, pilot data or production
  observations to advance a draft. Report pending observations under the
  delivery rule below. As soon as that local review and
  validation pass, mark the pull request ready for review yourself; do not
  leave it in draft waiting for the owner to ask. Once a pull request is ready,
  keep it ready: never convert it back to draft, even when a gate fails. Agent
  sessions share the owner's GitHub account, so a draft conversion looks like
  the owner's and stops the pull request's CI. Fix a failed gate in place by
  pushing to the same branch; the push re-runs CI. Do not open a new pull
  request to fix that branch's failing gates. When every required gate is green,
  land it. While the merge queue or the runners are broken, land it through the
  admin bypass as the next rule says, not through the queue or auto-merge.
- When the merge queue is broken, or the runners (GitHub-hosted or not) cannot
  run GitHub Actions jobs, land the fix through the Repository-admin bypass on
  the main ruleset and push it to main. Do not wait for its pull request's CI or
  the merge queue, and do not ask first: the fix cannot pass through the
  pipeline it repairs, and that is the case the bypass exists for. Leaving such a
  fix on a pull request or in the queue is a policy violation. Run the fix's
  related checks locally, merge it with
  `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/merge -f merge_method=squash`,
  or, when the pull request is stuck in the merge queue, push a merge commit
  whose parents are `origin/main` and the pull request head. Commit under the
  agent's own identity with a matching `Signed-off-by`, never as the owner. Then
  merge main into the open pull requests so they pick up the fix.
- When a pull request moves or removes a workspace package, check the CI scope
  with `git diff --name-only origin/main...HEAD | node scripts/ci/affected-lanes.mts --base=origin/main`.
  An output of `--filter=*` selects every workspace for build, typecheck, lint,
  unit, schema, and consumer contract checks. The full command lives in the
  [CI Fabric workflow](.github/workflows/hobo-ci.yml).
- When changing a wire format or moving a provider package, check the formal
  fixtures that exercise it. Run
  `bash scripts/checks/state-machine.sh .agents/skills/verify-<name>` from the
  root. The `formal-verification` skill indexes every check by the code it
  covers; each check's `VERIFY.md` explains it.
- Before ending an action request, compare the current user goal with the
  actual result and evidence. Continue any known, safe, authorized action that
  advances essential unfinished work; a partial merge, a failed approach,
  passing subtask, or report of next steps is not completion. Consider available
  alternatives and independent work before reporting a blocker. Respect the
  latest explicit stop, pause, cancellation, scope change, and real permission
  or safety boundary; do not invent work or repeat futile attempts.
- Leave every file you touch better than you found it (the Boy Scout rule).
  A problem you find while working — a failing or flaky test, a lint or guard
  finding, a false positive, a stale doc, a broken workflow, an environment
  mismatch the code can handle — is yours to fix, whether or not your change
  caused it. Fix it in the same branch when it lies in the package that branch
  already changes; otherwise fix it in its own PR from `main`, and stack your
  branch on that PR if your change needs the fix, so every PR keeps to one
  package. Fix the root cause, add or adjust a test that
  proves it, and validate the fix. Do not hand the owner a list of problems
  you found; report what you fixed. Only a real permission, safety, or access
  boundary justifies leaving one unfixed, and then record it in Linear. Never
  weaken a test, guard, or hook to make a problem disappear.
- An action request is not done until the delivery goal in `PRODUCT.md` is met
  by the evidence it names; merged pull requests are not that evidence.
- Before adding a credential, flow or provider, search the code and ADRs for
  an existing mechanism and use it. List the hard constraints against the goal
  and report any contradiction before building. The `hobo-setup` skill covers
  owner interaction and the `sdlc` skill covers landing pull requests.
- Keep plans, roadmaps, design documents, architecture decision records,
  RFCs, and proposals outside the repository. Create and maintain these
  documents directly in HoBo Linear or another authorized external tool.
  Record outstanding implementation work in HoBo Linear. Preserve external
  documents and link the relevant issues to them.
- This storage rule applies to every agent, plugin, and skill. Never write
  these documents into the checkout, even as temporary, untracked, or
  ignored files. If the external tool is unavailable, report the blocker
  without creating a repository copy. Keep user and operator documentation
  of implemented behavior in the repository.
- When work needs an MCP server, check the active host's tools. If the server
  is absent, inspect its registration and try supported discovery or reload;
  where safe, also initialize and list tools through a separate client. Use
  that client for permitted non-sensitive work when practical. Report server
  availability, host attachment, and authenticated sessions as separate
  observations, and do not assert a cause without evidence. Follow the
  relevant setup skill before any private owner flow.
- Agents never store secrets, with no exceptions. Do not create environment
  variables holding secrets or store or deploy configuration, GitHub Actions
  secrets or variables, `.env` files (examples included), local secret or key
  files, secrets in the repository, or credential stores of your own. All
  secret management goes through the third-party secret store the owner
  configures with the HoBo CLI or HoBo MCP server (`choose_secret_store`);
  code reads each credential as `owner://<NAME>` through the owner store
  session's resolver (`apps/cli/src/owner-store-session.ts`), and HoBo
  refuses `env://<NAME>` locators. The only GitHub credential a workflow may
  name is the per-job `GITHUB_TOKEN` (`secrets.GITHUB_TOKEN` or
  `github.token`), which GitHub mints for each job and nobody stores. A change
  that adds an exception to this rule is rejected.
- HoBo reaches GitHub only through its own GitHub App, with no exceptions. The
  owner installs the App HoBo prefills (`hobo ci app create`), HoBo keeps the
  App code it is handed and the App's credentials in the owner's store, and
  HoBo mints short-lived installation tokens from them; a workflow may also
  use its per-job `GITHUB_TOKEN`. Agents never ask the owner for a GitHub
  token of their own, never use a person's `gh` sign-in, and never add store
  entries, capture forms, fixtures or docs for one. `secrets:guard` and the
  pre-tool hook reject such changes and commands, and a change that adds an
  exception is rejected.
- HoBo manages deployment of its CI relay. Its Vercel project is intentionally
  not Git-linked; do not reconnect it or treat the missing link as a defect.
- Always run only tests related to your changes — never full unrelated suites.
  Use file-scoped, package-scoped, or impact-scoped commands (`pnpm --filter <pkg> exec vitest run <file>`,
  `pnpm --filter <pkg> test`, `pnpm exec turbo run test --filter=./packages/internal/<family>/<member>`,
  `pnpm run test:changed`, `pnpm run test:affected`, `node --test scripts/test/<file>.test.ts`,
  or `pnpm run agent:check -- --staged`). Never run `pnpm test`, `pnpm run test:unit`,
  `pnpm run test:all`, `pnpm run check:all`, `pnpm run verify:full`, `pnpm run validate:final`,
  unfiltered `turbo run test`, or unfiltered root `vitest run` unless the user explicitly
  requests a full-repo sweep (pass `HOBO_ALLOW_BROAD_TESTS=1` only when explicitly authorized).
- Before adding, changing or deleting a test, proof, model, mutant, property
  test or static rule, follow `.agents/skills/test-economy/SKILL.md`. In
  short: a check exists only when nothing cheaper proves the same thing. Make
  invalid values unrepresentable with a branded type and one constructor, put
  data rules in CUE and generate the TypeScript from it, and enforce code-shape
  rules with a static rule. In each case delete the tests that only re-proved
  the rule, without asking. Never write tests that compare hand-written code
  with CUE. Run code in process, share fixtures and use fake clocks. Run
  TypeScript with Node type stripping, never `tsx`. Type-check with `tsrs`,
  and add no Python or other new runtime for one tool. Swap a tool only with
  measured CPU and equivalence evidence.
- Before editing for performance, show the user a table with the measured
  baseline, numeric projected result and projected savings in both units and
  percent for every optimization. Keep forecasts in the final comparison.
  Never omit a projection or use a blank, null, dash, unknown or placeholder
  zero. Estimate a range from measured costs and state the assumptions when
  uncertain. Show predicted regressions as negative savings. Measure a missing
  baseline before editing. Identify the affected work,
  assumptions, risks and how to verify the forecast. When finished, report
  baseline, forecast, measured result and delta in a table, explain differences
  and label any unmeasured result. Compare equivalent inputs and cache states.
  Separate measured latency, resource cost and coverage from work counts.
  A change in shard, worker, command, package or test count alone proves
  neither savings nor a slowdown. Show actual concurrency, critical-path time
  and any lost coverage. Only actual effects may be marked unmeasured when comparable
  measurements are unavailable. Explain the gap and preserve the forecast. Never present summed concurrent durations as time saved.
  For CI, include end-to-end time, every job, its steps and the commands inside
  each step. Distinguish parallel work, waits and untimed commands.
- Before changing workflows, CI lanes, runner relays, caches or CI images,
  before diagnosing a slow or red run, and before landing a pull request,
  follow `.agents/skills/ci-change/SKILL.md`. In short: a new check is a lane
  of at most 480 s, sharded rather than trimmed, never a new workflow job.
  Update the tests that pin a workflow before editing it. A relay asks for
  `os: linux` with a `github: ubuntu-latest` fallback and never names a
  provider. Never delete the routing engine or disable a provider. Fix CI
  failures in the repository, not by handing the owner dashboard work.
- Before publishing or updating a CI change, validate the candidate locally
  against its actual base. Follow the clean replay and manual proof procedure
  in the ci-change skill. Repeat it for a changed candidate or base and add a
  regression for each missed hosted failure. Keep formal verification manual.
- When writing or modifying EffectTS or Alchemy v2 code, use the `@effect/tsgo`
  language service (`tsconfig.base.json` enables `@effect/language-service`; run
  impact-scoped `pnpm run typecheck:effect -- --staged` or `--packages=<pkg>`),
  consult version-matched `node_modules/effect/AGENTS.md`, fetch
  `https://alchemy.run/llms.txt` first to locate Alchemy guide/concept pages
  instead of guessing URLs (fetch `https://alchemy.run/llms-full.txt` only when
  a specific per-resource API reference is needed), and use Alchemy Domain BDD
  (`@alchemy.run/domain/Story` `Story.make` + `await Effect.runPromise(story())` +
  `pnpm run lint:domain-boundaries`) for stateful domain models — not just
  machine IaC.

Agent edit hooks run the common source policy for Claude Code, Codex, Cursor,
and Copilot. Standalone documentation comments follow the same rule. Run
`pnpm run source:guard -- --worktree` when checking manually, including ignored
agent artifacts in nested projects;
the pre-commit hook checks staged changes. The same edit hooks run
`secrets:guard` (`scripts/checks/secret-storage.mts`), which also checks
gitignored secret files but skips those inside a gitignored directory such as
`dist/`, because those are build output, and a pre-tool hook in
each harness (`scripts/agent/secret-policy.mts`) refuses commands that store
Actions secrets or variables, Vercel environment variables, `.env` writes,
edits to secret files, and credential-storing tools such as
`request_credential` before they run. The same hook refuses stopping HoBo's MCP
server or owner page driver, which holds the owner's open form, and refuses
unfiltered
full-repo test sweeps unless `HOBO_ALLOW_BROAD_TESTS=1` is explicitly set
(`scripts/agent/session-policy.mts`; see `docs/development/agent-tooling.md`). `secrets:guard` also runs in the
pre-commit hook and in `agent:check`, so CI checks each pull request's diff
against its base; it rejects added Actions secret and variable references
other than the per-job token, secret files, environment credential reads
(code such as `process.env` lookups and uppercase shell variables),
`env://` locators, and secret-storing commands. It also rejects committed store
coordinates: real-looking project, identity, team and deploy project ids under
binding keys, binding files holding them outside test fixtures, and any
`deploy/secret-store.binding.json`. They are the owner's private settings and
live only in the owner's secret store, read through the owner store session;
fixtures use synthetic values such as all-zero UUIDs. The source guard covers TypeScript, JavaScript, shell, Python,
CSS, HTML, Astro, YAML, TOML, CUE, Protobuf, WIT, Prisma, SQL, Rust, Go, C/C++, Java,
Kotlin, Ruby, Lua, and Swift, including source templates; the same rule applies to every other language.

# Agent tooling for this repo

HoBo is pre-release. When an internal API changes, update its producers,
consumers, fixtures, and documentation together. Remove the superseded input,
export, or routing path. The current contract is the source of truth.

For routing and budget changes, update the applicable `*.oracle.test.ts` law
alongside its producers. Base the expected decision on the documented
financial contract, exercise the public entry point, and inspect admission,
spend and held funds after retries. From the repository root,
`pnpm test:oracles --sample 5 --seed 4728` replays a small fixed sample.
`pnpm test:oracles` checks every mutation in the configured sources and
requires an owning law for each one. Run `pnpm lint:oracles` after editing an
oracle or the production code it covers. Read the installed
`@tanstack/oracles/skills/oracles-design/SKILL.md` when adding or changing a
law. Keep a reproducible case for every defect the oracle exposes.

This repo is wired for **Claude Code**, **Cursor**, and **Codex** (plus **GitHub Copilot CLI** for Superpowers) with the installable agent tools listed in the [`docs/development/agent-tooling.md`](docs/development/agent-tooling.md) table plus repo-local `repo`, `sdlc`, `alchemy-domain`, and `optimizexp` skills. Full reference + risks: [`docs/development/agent-tooling.md`](docs/development/agent-tooling.md). Auth/keys summary: [`AUTH.md`](AUTH.md). One-time binary install: [`scripts/agent/setup-tools.sh`](scripts/agent/setup-tools.sh). `pnpm run doctor` also checks agent-tooling (AUTH, MCP configs, setup `--help`, fail-closed launchers, optional PATH tools). In devcontainers, start with the common layer before agent-specific shims.

| Tool | Type | What it does | Invoke |
|---|---|---|---|
| **sdlc** (repo-local) | skill | Coordinates implementation and review across harnesses under the repository rules above. | `sdlc`, `/sdlc --finish` |
| **alchemy-domain** (repo-local) | skill | Guides EffectTS (`@effect/tsgo`), Alchemy v2 (`alchemy.run/llms.txt`), and `@alchemy.run/domain/Story` BDD modeling and verification. | automatic for Effect/Alchemy IaC or Domain BDD work |
| **hobo-setup** (repo-local) | skill | Guides HoBo MCP connection and private owner store setup independently of deployment. | automatic for HoBo MCP or owner-store setup |
| **gh-stack** (repo-local) | skill + CLI ext | Non-interactive rules for official `github/gh-stack` (`gh extension install github/gh-stack`). | `gh stack init\|add\|submit\|sync\|merge` |
| **@effect/tsgo** | CLI + TS plugin | Effect Language Service for TypeScript-Go (`tsconfig.base.json` plugin + impact-scoped `pnpm run typecheck:effect`). Local, no keys. | `pnpm run typecheck:effect -- --staged` |
| **superpowers** (`obra/Superpowers`) | plugin (skills library) | A development **methodology**: TDD, systematic debugging, and code-review workflows. Use authorized external tools for planning and design documents. No keys. | `requesting-code-review`, `systematic-debugging` |
| **impeccable** (`pbakaus/impeccable`) | skill (visual work) | Reviews and improves implemented visual surfaces using the source styles and components. The checked-in harness copies follow the repository policy and do not generate planning or design documents. | automatic on visual surfaces; `impeccable critique` / `audit` / `polish` |
| **Higgsfield MCP** (`mcp.higgsfield.ai`) | MCP (hosted, official) | Image/video generation across 30+ models. Account **OAuth**, no API key stored in-repo; project-scoped so it needs human approval before use. Sends prompts to Higgsfield. | `mcp__higgsfield__*` |
| **Engineering skills** | skills collection | Checked-in guidance for domain modeling, code structure, diagnosis, testing, and implementation under the repository rules. | `/ask-matt`, `/domain-modeling`, `/diagnosing-bugs`, `/tdd` |
| **ponytail** (`DietrichGebert/ponytail`) | skill | Pushes the **minimalist solution** — YAGNI, stdlib/native before dependencies, one line before fifty; reviews/audits for over-engineering. No keys. | `/ponytail [lite\|full\|ultra]`, `/ponytail-review`, `/ponytail-audit`, `/ponytail-debt`, `/ponytail-gain`, `/ponytail-help` |
| **tgrep** (`microsoft/tgrep`) | CLI | Fast trigram-indexed exact/regex search for repo discovery before tests or semantic search. Local, no keys. | `pnpm run search <pattern>` |
| **ast-grep** (`ast-grep/ast-grep`) | CLI | AST structural search/rewrite for code-shape queries; repo-pinned through `@ast-grep/cli` plus `tools/ast-grep/sgconfig.yml`. Local, no keys. | `pnpm run search:structure`, `pnpm exec ast-grep run -p <pattern> -l ts` |
| **Serena** (`oraios/serena`) | MCP server | IDE-like semantic code retrieval, symbol-aware editing/refactoring, and project memory through LSPs. Local-first, no keys. Fail-closed launcher when binary missing. | MCP tools after `serena init`; shared launcher `scripts/agent/mcp-serena.sh` |
| **headroom** (`chopratejas/headroom`) | MCP server | Compresses **context fed to the model** (tool outputs, logs, files); reversible via `headroom_retrieve`. Local-first, no keys. Fail-closed launcher `scripts/agent/mcp-headroom.sh`. | MCP tools `mcp__headroom__*`; optional proxy `headroom proxy` |
| **RTK** (`rtk-ai/rtk`) | CLI proxy/hooks | Rust Token Killer compresses noisy shell-command output before agents see it. Local, no keys. | installed by `scripts/agent/setup-tools.sh`; `rtk <cmd>`, `rtk gain` |
| **gbrain** (`garrytan/gbrain`) | MCP server | Knowledge-graph **memory**: capture notes, hybrid search + synthesis. Fail-closed launcher `scripts/agent/mcp-gbrain.sh` (AUTH.md remediation when binary/key missing). | MCP tools after `gbrain init` + embedding key; CLI `gbrain capture/search/query` |
| **SkillOpt** (`microsoft/SkillOpt`) | optimizer / research harness | Trains reusable markdown skills from scored rollouts and exports `best_skill.md` artifacts for multiple harnesses. Optional, not runtime config. | `skillopt-train`; `scripts/agent/skillopt-sleep.sh status|dry-run|run|adopt`; installed from microsoft/SkillOpt |
| **anti-slop** (`dmmulroy/anti-slop`) | vendored Oxlint plugin + skill | Opinionated lint rules rejecting low-evidence/low-signal TS patterns (chained assertions, `unknown` contracts, ad hoc `typeof`, module mocking, unjustified casts). Vendored at `tools/oxlint/anti-slop/`, configured in `oxlint.config.ts`. Local, no keys. Pre-commit / `agent:check` run one `lint:all -- --staged` (Biome and anti-slop) on touched files (warnings denied); the PR lint gate runs full-repo `lint:all` (Biome and anti-slop) with no backlog. Both run through the per-file lint cache (`pnpm run lint:all`; docs/development/agent-tooling.md, "Cached linting"). Each copy (tools + both skill assets) carries `MANIFEST.sha256`; `scripts/test/anti-slop-vendor.test.ts` is the drift gate (ADR-0173). | `pnpm run lint:slop:changed`; `pnpm run lint:slop`; reinstall/refresh via the `install-anti-slop` skill (all agents) |

How they fit together: **Serena** gives agents semantic code tools, **superpowers** and the checked-in engineering skills supply workflow and review techniques, **ponytail** keeps code minimal, **impeccable** and `pnpm run design:lint` support visual quality, **headroom** and **RTK** reduce token use, **gbrain** supplies memory, and **SkillOpt** supports offline improvement of reusable skills. All remain subject to the repository rules above.

## Repo-local repo skill

The repo-local **repo** skill lives in both `.agents/skills/repo` and `.claude/skills/repo`. Use it for repository lifecycle work: setup, cleanup, search, scoped implementation, validation, commits, PR handoff, deployment, and iteration. It encodes the performance-first loop:

```text
Search before validate.
Validate changed scope before package scope.
Validate package scope before repo scope.
Use fast approximate tools first.
Use exact/slow compatibility tools last.
```

The skill defaults to local hybrid retrieval: OKF `index.md` files, `tgrep` when available, `rg`, `fd`, `ast-grep`, `git grep`, and memory/semantic tools only after exact or structural search narrows the question. It does not use Google ingestion or querying products by default. It also repeats core repo rules: preserve user work, use `git mv` for tracked moves, avoid broad install/codegen/test commands as diagnostics, merge `origin/main` into the branch (never rebase a pushed branch or force-push), run the narrowest relevant `agent:check` scope, and open or update one squash-merge PR per package layer only after checks and comments are clean (never rebase-merge). No-arg `agent:check` validates the latest commit against `HEAD~1`; use `agent:check -- --staged` before committing staged fixes and `agent:check -- --base=origin/main` only when intentionally validating the whole PR branch. `agent:check` must stay impact-scoped: direct workspace tests use `pnpm --prefix <workspace> test`, broad root unit/contract sweeps are explicit final/all validation, and concurrent checks are bounded by `HOBO_RELEVANT_CHECK_CONCURRENCY`.

## Repo-local sdlc skill + implementer/reviewer subagents

The repo-local **sdlc** skill lives in `.agents/skills/sdlc`; `.claude/skills/sdlc` is a symlink to it. It coordinates implementation and review while following the repository rules above. Keep planning state and design documents outside the repository, even when an older skill reference requests a local file.

**Stacked PRs install:** `gh extension install github/gh-stack` (also via `scripts/agent/setup-tools.sh` common layer). Local git defaults `rerere.enabled=true` and `remote.pushDefault=origin` are applied by `scripts/dev/install-hooks.mts` / the setup script.

Repo-local skills keep Codex-valid `SKILL.md` frontmatter and store Open Knowledge Format concept metadata in their `references/` bundles. `pnpm.cmd run docs:okf` validates the docs OKF bundle plus the `repo` skill reference bundles in both agent mirrors. Each repo-local skill lives once, in `.agents/skills/<name>`; `.claude/skills/<name>` is a relative symlink to it (Claude Code loads symlinked skill folders), so edit the `.agents` copy and add a link with `ln -s ../../.agents/skills/<name> .claude/skills/<name>` for a new skill. `pnpm run skills:mirror-check` fails on a copied, misdirected or dangling `.claude/skills` entry (runs automatically via `agent:check` when skill files change). Vendored per-harness skills (impeccable) stay real directories.

## Repo-local optimizexp skill

The repo-local **optimizexp** skill reviews real UX, DX, and AX behavior, implements improvements, and verifies them with relevant evidence. It follows the external storage rule for planning and design documents.

## Parallel work rule

Only edit files directly related to the assigned task.

Name the package and base before editing. If `lint:pr-scope` flags multiple packages, split the PR. For upper layers use `HOBO_ARCHITECTURE_BASE=<parent>` when committing and `pnpm agent:check -- --base=<parent>` when reviewing.

### Connectivity, naming, multi-tenant foundations

- Hierarchical DNS-valid names are pure functions in `@hobo/core` (`getNamedEndpoint`, `sanitizeDnsLabel`). Never emit bare `.hobo`; use `.hobo.localhost` (local) or `.hobo.test` (overlay). See ADR-0130.
- Implementations for overlay (Tailscale/Netbird), pluggable DNS, tag/ACL `PolicyEngine`, metering sinks, and optional portless local named endpoints live in `@hobo/fleet-connectivity`.
- Local serve paths inject `namedEndpoints` / `primaryNamedUrl` when available; port-based behavior remains the default offline path when portless is absent (`HOBO_PORTLESS=0` forces off).
- Tenant context: `HOBO_TENANT` / `HOBO_PROJECT` / `HOBO_BRANCH` / `HOBO_ENV`. Soft multi-tenancy via IDs + PolicyEngine is the baseline; hard isolation is a later phase.

### Station occupancy (ADR-0131)

- **Station** is the hard control-plane isolation boundary a Conductor occupies — **not** app-topology containment (Bindle ⊂ Camp ⊂ Yard ⊂ Junction unchanged).
- Package `@hobo/stations`: `station()`, StationService, Rails (content-addressed), bootstrap Rail, local Station client under `HOBO_HOME/stations/`.
- Station owns Connections + Rails; Broker is pure Conductor (receipts pin `stationId` + `railHash`). Cross-Station Connection use fails closed without federation grant.
- Stations also host the **traffic-routing plane** (ADR-0143): the per-resource-class **offering registry**, the **closed routing control loop** (budget/health signal → re-dispatch → re-synthesize → re-apply, with StabilityPolicy cooldown/hysteresis/flip limit), and the **progressive cutover saga** (fail-closed preconditions, rollback hysteresis, refusal + `TtlLowered` ladder). The picker is `@hobo/economics-dispatcher` (ADR-0071, deterministic credit/budget selection; `dispatch.Decided`/`dispatch.Reservation*`); budget signals (`budget.ThresholdCrossed`/`Recovered`, exactly-once) come from `@hobo/economics-broker`.
- CLI: `hobo station init|up|down|status|rails *` is **ops/setup**, not a lifecycle verb. Missing Station fails closed (`hobo station init`).
- Profile: `defaultStation` / `activeRail` required for control-plane work; `defaultBrokerUri` is only a remote Conductor HTTP endpoint, not a setup path.
- **Station capabilities + localhost discovery (ADR-0155):** `StationCapability` (`hobo.station-capability/v1`, closed kind vocabulary, provenance `default|discovered|declared`) formalizes the "PAM/Replay/sidecars are Station capabilities" prose; matching against host evidence is fail-closed and persists `HOBO_HOME/stations/<id>/capabilities.json`. Never re-introduce ad-hoc Station init literals. Narrative: [`packages/internal/core/stations/README.md`](packages/internal/core/stations/README.md).

### Portable SQLite EventStore / durable actor journal (ADR-0135)

- SQLite is the **default durable engine** behind HoBo-owned ports — **not** the public portability boundary. Managed stores remain adapters.
- Package map: `@hobo/core` (`EventStore` / `DurableEventStore`, positions, fences, errors) · `@hobo/data-eventstore-sqlite` (current schema initialization, `SqliteJournal`, codecs) · `@hobo/runtime-local` (storage worker) · `@hobo/runtime-browser` (WASM/OPFS policy; fail-closed without real OPFS) · WIT `hobo:storage@0.1.0`.
- **No package imports `node:sqlite`.** Open databases with `openSqlite` from `@hobo/core/sqlite`; the bundled `@hobo/data-node-sqlite` plugin is installed by composition roots (bins, worker entries, the root Vitest setup) and can be replaced with `installSqliteProvider`. The oxlint `no-restricted-imports` rule enforces this outside tests.
- **One SQLite partition, one active writer.** Scale by partitions; never multi-writer WAL over shared NFS/SMB.
- Stream revision via **stream-head row** (not `COUNT(*)`); append CAS + `fenceToken`/`owner_epoch` inside one write transaction; database-local `global_position` for catch-up (not domain envelope identity).
- Durable commit can stage queue / actor-signal / timer / cron / outbox effects atomically with domain events; network I/O stays **outside** the SQLite transaction.
- Delivery: per-stream OCC, fenced single writer, at-least-once subscriptions/outbox, idempotent keys — **not** external exactly-once.
- Package ownership: [`docs/reference/package-namespaces.md`](docs/reference/package-namespaces.md).

### Contract effects + visible resiliency (ADR-0136)

- Optional `effects?: EffectSpec` and `resilience?: ResilienceProfile` on `BoundaryContract` in `@hobo/contracts` (protobuf + CUE + parse-don't-validate TS).
- **EffectSpec** (Verse-inspired): purity lattice `pure` ⊂ `varies` ⊂ `transacts` ⊂ `noRollback`; capabilities (`decides`, `suspends`, …); domain I/O (`network`, `storage`, …). Effect **widening** is a breaking compatibility reason (`effect-widened`) when effects are declared.
- **ResilienceProfile** is a **secondary** visible layer (retry / circuitBreaker / timeout / bulkhead / fallback / hedging). Thin `applyResilienceProfile` applicator emits facts; **never** retries `policy.Decided` deny, terminal, or cancellation — aligned with the [SDK resilience semantics](https://linear.app/quickdeploy-ai/document/dx-sdk-resilience-semantics-archived-112e69714185). Not a primary control-plane noun.
- Capture/export: `EffectManifest`, `EffectTracer` (`contract.EffectDeclared` / `contract.EffectInvoked`); Gatekeeper `effectSummaries` + `gate: "effects" | "resilience"`.
- Harness: `@hobo/contracts` `createEffectIsolation`, `mocksForEffects`, `runResilienceFaultInjection` — pure contracts isolate with zero infra (`@hobo/testing-contract-harness` itself stays dependency-free PACT infra).
- No public Effect-TS, Polly, or XState dependency. Design: [Effects and resilience ADR](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/adr/03-data-plane-effects-resiliency.md).

### Secretless-first config & secrets (ADR-0027)

- Prefer identity federation / `fromBinding` / ranked `bound-resource` over any stored secret. `hobo:secrets` and catalog `secret(name)` are **residual** Nitric-parity only.
- Authoring: `@hobo/bindles` `config({ ... })` with `env.string()` / `secret.string().source(...)` / `secretRef` / `fromBinding`. Dual surfaces: `env({...})` annotations + `env.string()` fields; `secret(name)` resource + `secret.string()` fields. Codegen: `generateCtxConfigSource`. Gate: `evaluateSecretlessConfigGate` (wired into Gatekeeper via `secretlessConfig`).
- Resolution: `@hobo/identity-core` `resolveConfigSchema` ladder (`bound-resource` → `provider-federation` → `camp-value` → `static-escape` ≤7d). The core Camp secret port supplies memory storage and accepts injected factories. Import the Vault JWT/OIDC, AWS Secrets Manager and Azure Key Vault factories from `@hobo/secrets-camp` at composition. Events `config.Resolved` / `secret.Accessed` are refs-only (never-compact CredentialAudit). Conformance: `requireNoPlaintextConformance`. Local non-sensitive overrides: `encryptLocalOverrides` / `decryptLocalOverrides`.
- Continuous Identity Migration: dual-path PrincipalRef continuity is Matching/policy-driven with **zero required Bindle config**; dual fixtures extend ADR-0070 offline; observe via `hobo identity status` / `hobo doctor`; never invent a parallel IdP or Bindle migration DSL.
- HoBo Trails (ADR-0134, `@hobo/trails`): app-owned continuous migration recipes (schema/data dual, junction rebind, cutover) that **compose** continuous identity as `identity.continuous`. Pure identity continuous still requires **zero Trail authoring**. Observe via `hobo trails status|plan|inspect`; progressive via existing Harness; do not invent parallel progressive/ETL planes.
- **Live migration executors** (`@hobo/trails`, upgrade-migration-engine): upgrade preflight/compatibility evidence (`upgrade-preflight.ts`, fail-closed scope-boundary guard), expand→backfill→contract over a real SQLite store (`migration-executor.ts`, snapshot-before-mutation, compat-gated destructive contract), pooled→siloed zero-loss tenant move (`tenant-move-port.ts`: fence → drain → export/import → checksum-gated reap), live CDC data-dual ports. Emit the `migration.*` event family only.
- **Event-body evolution gate** (`@hobo/data-events`): bumping any pinned event body (e.g. `migration.*`) **requires** a total upcaster plus an append-only entry in `packages/internal/data/events/corpus/golden-replay-baseline.json`; corpus coverage/purity/append-only violations fail the test lane and with it can-deploy. Never edit or delete pinned corpus entries.
- **Jurisdiction & residency**: legal geography is typed in `@hobo/core` (`ports/jurisdiction.ts`) — `evaluateResidency` is pure and **fail-closed** (unmapped region = conflict); tenants carry `residency` constraints; Gatekeeper reports a `residency` gate. Compliance rules ride `@hobo/policy` (residency pack, control→evidence packs). Never bypass with untyped region strings.
- Residual classical credentials: `@hobo/fleet-connectivity` secretless connector plugins (postgres/tcp/mysql/redis + registry); isolation tiers; workload dials named endpoints only — never receives material.
- WIT: `hobo:secrets@0.1.0` under `@hobo/runtime-wit` (experimental); bridge with `asHoboSecretsStore`.
- Agents / `hobo dev`: schemaOnlyView + contract-asserted fixtures; no plaintext in agent context, events, or IaC.
Avoid shared/global files unless the task explicitly requires them:

- `package.json`
- `pnpm-lock.yaml`
- `pnpm-workspace.yaml`
- `turbo.json`
- root `tsconfig*.json`
- `.github/workflows/**`
- `AGENTS.md`
- generated files
- shared fixtures
- central registry/barrel files

Do not hand-edit generated files. Avoid manual barrel-file edits; prefer direct imports or generated barrels. Split shared fixtures into scenario/domain-local files when a task needs fixture changes. Change `package.json` or lockfiles only for dependency-related tasks. After a merge that touches `pnpm-lock.yaml`, run `pnpm install --frozen-lockfile`; if it reports `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`, repair the merged lockfile with `pnpm install --lockfile-only --fix-lockfile`.

The generated-files pre-commit guard (`scripts/checks/generated-files.mts`) accepts generated-output changes only when the same commit also touches their driving sources: protobuf/CUE schemas, WIT interfaces, or a recognized generator (schema-tools, `packages/internal/runtime/wit` codegen + `wit-lock.json`). A regenerated `@hobo/relay` relay-assets snapshot or sandbox proxy bundle committed alone passes when its generator's `--check` confirms it matches its sources. Regenerate with the owning codegen command (`pnpm run codegen`, `pnpm --filter @hobo/runtime-wit run wit:gen`) rather than editing outputs.

## Generated-art rules

Keep generator output, prompts, provider payloads and working references outside
the repository. Review the art before committing it. Shipped parallax assets
belong in `apps/site/public/parallax/` and must pass the character lock and
sheet contract in `apps/site/public/parallax/README.md`.

### Visualise before promoting — and look at it

Generated art fails in ways gates cannot see. A checklist that passes CI and an
image with a mouth on a mouthless character are the same thing to `agent:check`.

- **Render it and actually look**, at the size it will ship. Read the file back;
  do not infer from the prompt you sent.
- **Play sequences, don't eyeball sheets.** A spritesheet flat tells you nothing
  about timing. Preview each sequence in the site at its real frame cadence.
- **Compare against the reference numerically**, not by vibe: silhouette
  overlap, grey/alpha level histograms, opaque-pixel counts, feet baseline. The
  measurable checks are what caught legs shipping at grey 41–82 against the
  reference's 0.
- **Composite in context** — a plate looks fine alone and wrong over the band.

### Reporting back

Every reply that produces or changes an asset ends with **somewhere the user can
look**, not a path they have to go find:

- Link to the deployed site when available. Otherwise provide the local preview and repository path.

State plainly what is **promoted** versus what is **sitting in a run for
review**, and if the output is off-model, say so and leave it in the run. An
asset the user cannot see is not delivered.

## Finishing a PR branch

Before finishing a whole PR branch:

```bash
git fetch origin
git merge origin/main
pnpm agent:check -- --base=origin/main
```

If there are conflicts, resolve them before finalizing.

## Technical standards for code and contracts

These rules are harness-neutral and apply to Claude Code, Cursor, Codex, Copilot CLI, and any other agent editing this repo:

- Prefer compile-time feedback over runtime error discovery. Treat typecheck, generated-contract, CUE, conformance, and PACT failures as design feedback, not cleanup.
- Use the latest stable TypeScript toolchain for new JavaScript-family implementation, executable contract, and proof code. Do not add new vanilla JavaScript modules when TypeScript can provide static feedback; convert existing JavaScript to TypeScript as you touch it when practical.
- Use Protobuf for data contracts at integration and persistence boundaries. Keep WIT, Protobuf, TypeScript, runtime guard, and documentation views generated from one source family or explicitly reconciled in proof fixtures.
- Use CUE for invariants and dependent constraints: ranges, formats, cross-field relationships, state transitions, capability predicates, policy obligations, and compatibility rules.
- Implement "Parse, don't validate": untrusted input crosses one parser boundary and becomes a refined/derivative object definition. Core functions should accept parsed/refined domain types, not raw DTOs plus repeated boolean checks.
- Require PACT-style consumer-driven contract tests for every integration boundary: SDK/runtime, runtime/provider, CLI/API, event/projection, generated plugin/host, and external service edges.
- HoBo does not use the `tsx` runner: no `tsx` dependency, and no `tsx` as an `--import` loader, through `npx` or `pnpm exec`, or as a binary. Run TypeScript with plain `node` (Node 24 type stripping) wherever the file has no enums, parameter properties or namespaces and imports `.ts` specifiers; otherwise use `node --import ./scripts/lib/ts-loader.mts` (oxc-transform; decorated files go through esbuild). Vitest runs tests with its own transform, and `tsrs` type-checks. `pnpm run standards:check` rejects a tracked `tsx` dependency or invocation.
- When changing code, automation, package metadata, CI, hooks, or agent tooling, update docs/proof notes to identify the TypeScript, Protobuf, CUE, and PACT gates that protect the change, or document the tracked gap.

Canonical detail lives in [the implementation architecture rules](#hobo-implementation-architecture-rules).

## Visual quality

Use the owning surface's implemented tokens and shared components. For visual
changes, run `pnpm run design:lint`, the affected package's rendered-surface
tests, and the applicable visual review. The gate checks contrast in the site
and connection UI palettes directly from their CSS. Status-page and secret
capture tests cover their rendered tokens and accessibility behavior.

Keep design documents in HoBo Linear or another authorized external tool.
Do not run plugin commands that write them into the repository.

## Lint: no budget, no baseline

`biome check` covers `packages/`, `apps/`, `tools/`, `scripts/`, `test/` and
`examples/` with warnings failing, and the backlog is cleared: fix every
finding. `pnpm run lint:all` runs it and the anti-slop Oxlint pass through a
per-file cache (see `docs/development/agent-tooling.md`, "Cached linting").

Do not mass-apply `--unsafe` fixes for `lint/style/noNonNullAssertion`. Biome
rewrites `x!.y` to `x?.y`, which turns a throw into an `undefined` — a silent
behaviour change. Narrow the value instead, and throw a descriptive error where
the invariant can fail.

## Building before a repo-wide test run

### CI performance and release gates

- Every CI path has one end-to-end target of **under five minutes**. Measure
  wall time from the triggering run's creation through the last required
  result, including runner queues, setup, retries, handoffs and any required
  downstream workflows. Count overlapping jobs once. Each scheduled promotion
  starts its own clock when triggered. Job timeouts are failure safeguards.
- Optimize cold single-worker runs to finish in under five minutes and
  workspace tests in under three. The 30x goal for the 19m 42s merge-group
  baseline is 39.4s. An overrun calls for reducing the critical path while
  preserving all required checks.
- Classify checks by the artifact and environment they protect. Integration
  gates affected product behavior, builds, types, contracts and security.
  Harness tests, workflow models, proofs and mutation sweeps run locally or on
  demand. Production qualification retains every check needed for the actual
  release, including checks moved off the PR path. Aggregate routine production
  releases on a schedule while retaining an authorized manual release path.
- Reuse compatible successful builds and verified checkpoints across lanes,
  shards and promotion stages. Bind evidence to the relevant inputs, tested
  tree, base, trust and runtime. Missing, incomplete or mismatched evidence
  fails closed to fresh work. A shared-build failure prevents all dependent
  tests from starting. Test that subset runs cannot reuse a whole-suite result.
- Before adding impact analysis or a dependency, check the current official
  documentation for built-in selection and caching. Preserve direct readers,
  configuration dependencies and conservative fallback for unknown inputs.
  Split packages only when usage, release cadence and enforced boundaries
  justify the split. Prefer fake clocks in deterministic timing tests.
- Reproduce recorded regressions locally with each attempt bounded to five
  minutes. Measure cold and warm cases, including checkout, setup and install,
  on equivalent inputs. Include before-and-after tables with revisions, worker
  counts, cache state, sample counts, P0, P50 and P95 when available, and the
  end-to-end critical path. Label censored and unmeasured values. Do not use
  GitHub workflow runs for benchmarking.
- Model scheduling, scope, stage eligibility, cache reuse and failure paths.
  Verify the model against production entry points and add each observed
  failure as a deterministic regression. State the model's assumptions and
  limits. Claim optimality only for the specified model and measured inputs.

`pnpm run build` covers `./packages/**`, `./apps/*` and `./tools/*` — every
library under `packages/` or `packages/internal/<family>/`, every deployable app and every internal
tool — in one compiler process (see "One compiler pass" below). `pnpm run test` / `test:unit` is one turbo graph over
exactly the root `test/` Vitest set: four root shards hashed by file, with a
shared turbo dependency on the builds the root tests import. Production `packages/**` suites stay in Workspace
tests, and `scripts/test/` stays in `test:scripts`. An unchanged unit run pays
only turbo's hashing and log replay.

### One compiler pass

Every package `build` script compiles with `tsrs -p <tsconfig>`: tsrs is the
Rust port of the TypeScript 7 compiler (Oxc project), type-checks like `tsc`,
and emits the same JavaScript byte for byte. `pnpm run build` does not start a
compiler per package. `scripts/dev/build-workspace.mts` reads the package graph
(workspace dependencies plus the explicit `<pkg>#build` edges in `turbo.json`),
writes one composite wrapper per build tsconfig under the package's
`node_modules/.cache/hobo-build/`, and runs a single `tsrs -b` over all of
them. Script steps around the compile run where the script puts them: a
generator before it (after its dependencies are compiled, including those
reached through a package with no build of its own, as `apps/site` reaches
`@hobo/cloud-browser-wasm` through `@hobo/example-try-site`), a bundler after,
plus any `prebuild` / `postbuild`. A `pnpm run <script>` step runs that
script's commands directly rather than starting pnpm again. A package with no
compile of its own (`apps/site`) runs its steps alongside the main compile once
its dependencies are built; `HOBO_BUILD_TIMINGS=1` prints each step's time.

On a four-core box, the `@hobo/cli` closure (141 tasks) measured: 329s for
the former `turbo run build --concurrency=1` with `tsc`; 36s through turbo
with `tsrs` per package, where pnpm and process start-up dominate; 6.7s for
`pnpm run build -- --filter @hobo/cli` cold, type-checked; about 2s when
nothing changed, nearly all of it the packages' own generator and bundler
steps (the compile alone is 0.3s). `--no-check` skips type checking for a dev
loop; `typecheck` remains the gate. `--clean` drops the incremental state.
A build whose output directory was deleted has its build info discarded first,
since `tsrs -b` otherwise trusts it and emits nothing.

All apps and their dependencies (147 tasks), cold, on the same box: 677s for
`turbo run build --filter './apps/*...' --concurrency=1` with `tsc` and tsx
4.22, 250s of it the site build; about 15s for `pnpm run build` (Astro 7 on
Vite 8, whose SSR bundle takes about 3s where Astro 5 on Vite 6 took 6s). The
site's examples catalog loads once: the site's
`astro build` builds the browser runtime from an `astro:build:start` hook, and
page generation reuses the same catalog through a process-wide cache. The
remaining time is mostly the site lane (catalog plus toolchain about 5s, the
SSR bundle about 3s); the 191 TypeScript projects compile, type-checked, in
about 6s. Astro 7 renders Markdown with its native processor unless told
otherwise; the site keeps `unified()` from `@astrojs/markdown-remark` so its
rehype plugins and generated HTML stay as they were.

tsrs reports declarations it cannot name portably (TS2883) that `tsc` and
`tsgo` emit silently with a path into another package's `node_modules`. Fix
the cause — two resolutions of one dependency, or a missing dependency — or
annotate the export with a type its package can name.


Builds emit no source maps (`"sourceMap": false` in `tsconfig.base.json`):
the emitted JavaScript keeps the source's names and line structure, and the
release images already dropped `*.map`. That took the workspace's `dist/`
trees from 113 MB to 87 MB. `turbo.json` evicts local cache entries older than
seven days and keeps the local cache under 100 MB (`cacheMaxAge`,
`cacheMaxSize`); a full `turbo run build` of every package caches 30 MB, where
the unbounded local cache had grown to 329 MB. CI keeps pruning its restored
cache with `scripts/ci/turbo-cache-prune.mts`.

### One build graph, not two

Turbo owns the per-package build graph and its cache. `tasks.build.dependsOn` is `["^build"]`, so a
package's workspace dependencies are already built — and cached — before its
own build runs, and `tasks.test.dependsOn` is `["build"]`, so a package's own
dist is there before its tests run.

Never build another workspace package from a package script. 47 packages used
to carry `"prebuild": "pnpm --filter @hobo/core build"` and 100 carried a
`pretest` that rebuilt themselves and their dependencies; those run *outside*
turbo, so they never hit the cache and a full sweep paid roughly 150 cold `tsc`
invocations underneath the cached graph it had just finished. `pnpm run
standards:check` fails the tree if one comes back.

A package that genuinely needs its own dist before tests — because someone runs
`pnpm --filter <pkg> test` directly, outside turbo — uses the shim:

```json
"pretest": "node --experimental-strip-types ../../scripts/dev/ensure-built.mts"
```

`scripts/dev/ensure-built.mts` exits immediately when `TURBO_HASH` is set (turbo
injects it into every task process, `envMode: "strict"` included) and otherwise
delegates to `turbo run build --filter=<self>`, so the standalone path is cached
too.

`tasks.build.inputs` excludes `test/**`, `contracts/**`, `**/*.test.ts`, and
`**/*.md`. Every package's build tsconfig compiles `src` only — `@hobo/ci-guard`
is the single exception and carries its own task override — so editing a test
can no longer invalidate 124 builds and everything downstream of them.

Turbo invocations default to `--concurrency=100%` — one task per logical CPU —
and CI overrides that through `HOBO_TURBO_CONCURRENCY`. Root test shards honor
`HOBO_TEST_MAX_WORKERS`, then `HOBO_RELEVANT_CHECK_CONCURRENCY`; package configs
keep their own `maxWorkers` / `fileParallelism` limits. This is a **memory**
limit, not a speed one, and the difference
matters: on a fixed 224-task set, turbo's default of 10 and a cap of 4 finish
within noise of each other (5m49s vs 5m36s on a four-core box), so capping costs
nothing. What it buys is that a fully-cold 902-task sweep at the default OOM-kills
`@hobo/example-self-host-yard` — exit 137, `SIGKILL`, not an assertion — because
each turbo task is a `pnpm` plus a vitest plus its worker pool, and ten of those
do not fit in 16 GB. Percentage rather than a fixed number so the cap scales with
whatever machine it lands on.


Generated output belongs to exactly one generator. A package's `src/_generated`
is the protobuf codegen pipeline's; any other generator writes to its own
directory. Two generators sharing a directory makes the drift check report the
other's output as unexpected.

## JavaScript-family implementation file policy

This repo requires new JavaScript-family implementation files to be TypeScript-family files.

Do not create new implementation files with these extensions:

- `.js`
- `.jsx`
- `.mjs`
- `.cjs`

Use one of these instead:

- `.ts` for normal TypeScript source
- `.tsx` for React/JSX TypeScript source
- `.mts` for TypeScript ESM files that should behave like `.mjs`
- `.cts` only when CommonJS semantics are explicitly required

Prefer `.ts` unless the file needs explicit ESM behavior independent of the nearest `package.json` `"type"` field. For ESM repo scripts that would previously have been written as `.mjs`, use `.mts`.

Examples:

```txt
scripts/checks/generated-files.mts
scripts/checks/package-boundaries.mts
scripts/dev/install-hooks.mts
```

Invoke TypeScript repo scripts with plain `node` (type stripping), or through the repo loader when the file needs a transform:

```bash
node scripts/checks/generated-files.mts
node --import ./scripts/lib/ts-loader.mts tools/schema-tools/src/cli.ts --check
```

Do not add `.mjs` repo scripts. If a non-TypeScript JavaScript-family implementation file is unavoidable because of a tooling limitation, record the exception in Linear before adding it. Sanctioned exceptions: committed platform entry files under `apps/cli/fixtures/deploy/<provider>/` that the target platform ingests verbatim (ADR-0126).

Before finalizing changes that add, rename, or modify implementation files, scripts, generated-file guards, package config, TypeScript config, Turbo config, or CI config, run:

```bash
pnpm run standards:check -- --base=origin/main
```

If this check fails, fix the violation rather than bypassing it.

## HoBo implementation architecture rules

All HoBo implementation work must preserve these architectural contracts:

- Keep internal thresholds and defaults private. Generate schema identifiers and enums from their contracts; give exported constants that are themselves contracts descriptive names.

- **Bindle + abstract ports is the path of least resistance for app authoring.** Declare resources with the provider-neutral bindle kinds (`data`, `bucket`, `queue`, `api`, …) and let Matching select providers; `assertNoBindleProviderSelection` rejects provider pins on Bindles by construction — provider-specific `.with(...)` options belong at Camp/Yard scope and are scored as lock-in by the PortabilityReport (ADR-0024). Before claiming a thin SaaS adapter (Convex-class) covers a capability, check its impedance boundaries (typed limits exported by the provider package + the competitor doc's "Impedance boundaries" section) — never over-claim fidelity (ADR-0144).
- **Station declarations import Yard objects.** Import an executable Yard from the provider package or from a local module that configures it. Provider packages use `configureYard` from `@hobo/iac-alchemy/yard` to supply Alchemy resource mappings and their provider layer. Station registration lives in `@hobo/stations/yard`. Pass the same Yard object through the budget decision to its deployment output. Third-party identifiers, runner labels, pricing, authentication rules, and vendor protocol implementations belong in the provider package. A delivery provider declares its coverage in its package manifest with `"hobo": { "delivery": "resolver" }` or `"refused"`.


- Enforce every service boundary with PACT contracts. A boundary is not implemented until consumer/provider expectations, headers, payloads, and error envelopes are executable.
- Define records, messages, data shapes, and domain objects in protobuf first. Runtime record types must be the **generated** ones: a package opts into codegen by adding `data-models/buf.yaml`, runs `pnpm run codegen` (`@hobo/schema-tools` → buf/protoc-gen-es), and imports its types from the checked-in `src/_generated/**_pb.ts` (reference consumer: `packages/internal/core/kernel`). Hand-declaring a TS interface that duplicates a proto message is a violation; derived types must be brands/narrowings **of** the generated types. `pnpm run codegen:check` is the drift gate.
- Attach CUE constraints for every protobuf type and keep them with the protobuf contract. Do not create a repository-wide `contracts/data-models` catalog; each project/package that defines a CUE-constrained type owns its own local `data-models/` folder.
- **What the CUE gate actually checks, and what it does not.** `pnpm test:schema` runs two separate things. `scripts/checks/cue-schemas.ts` is repo-wide: every `.cue` file must parse, resolve its references, and carry no type conflict that no data could satisfy (a list unified with a number, a func, or a struct). It groups files by directory and `package` clause, so a definition in a sibling file of the same package resolves. It deliberately ignores what `cue vet` says about a schema evaluated against *no* data — `invalid value [] (out of bound !=[])`, `some instances are incomplete`, and a hidden-field constraint reporting `conflicting values false and true` are artifacts of vetting a definition with no instance, not defects, and a check that reported them would flag hundreds of healthy files. `vetCueConstraints` in `@hobo/schema-tools` is the stronger check that evaluates constraints against real records — but it only runs for a package whose `data-models/` has both a `buf.yaml` and `fixtures/valid` + `fixtures/invalid` directories, which only a minority of `data-models` directories have. It vets a fixture against its schema file together with the sibling files that declare the same `package` (a second CUE package in the folder is vetted on its own), and a corpus under `fixtures/<schema-file-name>/` is checked only against that schema. **A green `test:schema` therefore means your constraints are well-formed, not that they have ever been tested against a record.** Ship fixtures if you want the latter.
- Parse, don't validate: do not pass broad primitive or DTO values after checking them. The constructors are generated from CUE: `pnpm run codegen` writes `src/_generated/cue/<package>/parse.ts`, whose `parse<Def>` returns the branded `Parsed<"Def", T>` from `@hobo/core/cue`. Take that branded type at the boundary so invalid values are unrepresentable beyond it, and state every rule in CUE: never hand-write a TS check for a rule a CUE file can state, and never add a test that compares a hand-written parser with CUE. TypeScript at the boundary keeps only what CUE cannot express (digests, canonical text, protobuf unknown fields, catalog lookups). A definition `tools/cue-ts` cannot lower is listed with its blocking constructs in `src/_generated/cue/coverage.json`; extend the generator rather than hand-coding its rules.
- Build flows on CQRS, event stores, materialized views, and actor models. Actors consume commands, emit events, and coordinate durable state; they do not mutate query read models directly.
- Keep query surfaces event-driven: expose rx-style projections over materialized views, use cached snapshots for current reads, and persist historical snapshots in a read store.
- For new behavior, name the command/event families, replay expectations, projection behavior, snapshot/read-store persistence, and the PACT/protobuf/CUE proof that pins the boundary.

Local and CI gates enforce this early with `pnpm run architecture:guard`. The canonical package layout these rules assume — each internal package pairing `package.json` and `tsconfig.json` with `src/`, `test/`, `contracts/`, and its own local `data-models/` folder — is additionally enforced structurally by [**konsistent**](https://www.npmjs.com/package/konsistent) (Vercel's structural linter for TypeScript codebases). The root [`konsistent.json`](konsistent.json) declares the `production-package-scaffolding` (`packages/internal/<family>/<member>`, and `packages/internal/providers/<kind>/<name>` for provider adapters) and `public-library-scaffolding` (the four library roots use `index.ts`), plus `app-and-tool-package-scaffolding` (`apps/<name>`, `tools/<name>`) conventions; run them with `pnpm run konsistent`. It is pinned as a dev dependency via pnpm, wired into `pnpm run check:all`, and selected by the narrow gate (`scripts/dev/relevant-check-policy.ts`) whenever packages, automation, or `konsistent.json` itself change. The staged pre-commit path runs `pnpm run fetch:pr-base` before `pnpm agent:check -- --staged` so PR-targeted checks use the latest base branch available from `origin`/the configured remote, then only relevant architecture/test/doc lanes run before CI.


## Validation failure policy

Failed validation is not an acceptable completion state. If a check fails, either fix the failing code/configuration in the same change or clearly stop and report that the task is blocked; do not commit or present the work as complete while required checks are failing.

Use the staged targeted path for pre-commit-sized work:

```bash
pnpm agent:check -- --staged
```

Use broader build-impacting checks only when intentionally validating a branch/root tooling change, not as a default staged hook substitute.

### Channels between deployed components need one production observation

This rule governs delivery after an authorized deployment. It does not
block review readiness. Link the relevant qualification issue while the
observation is pending. Keep the delivery claim open until verified.

**A change that adds or alters a channel between two deployed components is done only when one production observation of that channel carrying a value is linked.** A channel is anything one deployed component writes or serves and another reads: a relay route a workflow asks, a report a box sends the relay, a repository variable, an artifact a later run reads, an annotation a monitor reads. Tests on both sides are necessary and not enough: a signal can be built and unit-tested on both sides, never seen carrying a value in production, and failed into a default without telling anyone, as a capacity variable no worker wrote did when it was read through an API a job token is refused.

- Link the observation (a run, a log line, a status read showing a real value crossing the channel) in the pull request or in the finding that tracks the channel. Until it exists, the work is "built, not proven": say so, and name the step that will produce it.
- A consumer that falls back to a default when the channel carries nothing must leave a record something reads (a titled annotation, a log event a monitor counts), so a silent channel is raised instead of looking like a quiet one.

## Documentation maintenance rule

Whenever a change touches code, automation, package metadata, CI, hooks, or agent tooling, update the matching documentation in the same change. Check whether `README.md`, `docs/development/agent-tooling.md`, and the relevant proof/contract README still describe the current state. If no user-facing docs change is needed, add or update the closest maintenance note so reviewers can see that docs were considered.

Local and CI gates enforce this with `pnpm run docs:freshness`: code changes under `src/`, `scripts/`, `test/`, package metadata, workflows, or agent config must be accompanied by a docs change. The repo hook in `.githooks/pre-commit` runs `check:relevant:staged` through `scripts/dev/run-script.mts` (its root-script gates need no package manager; the turbo package-test lane a workspace-package change selects, and scripts that call pnpm themselves, still need pnpm and refuse the commit without it), which routes to the smallest relevant architecture, test, docs, traceability, and contract lanes; enable it with `pnpm run prepare-hooks` (the root `prepare` script does it on install, and the session-start hooks of Claude Code, Codex, Cursor and Copilot do it through `scripts/dev/ensure-hooks-path.sh` whenever `core.hooksPath` is unset; see `docs/development/agent-tooling.md`).

## Planning and design documents belong in external tools

Store planning and design documents directly in HoBo Linear or another
authorized external tool. Before retiring a legacy repository copy, verify
that the external document preserves the decisions and that Linear tracks
the outstanding work. Keep the external record.
`plans:guard` checks tracked plan documents. `source:guard` checks added or
changed planning and design documents (a change that only removes lines is
allowed, so existing ones can be retired) and new comments in the languages
listed above, including ignored `.sdlc` planning documents; the common rule
applies to every language.
Both run through the shared pre-commit and CI checks.

## Legal hygiene rules

These are cheap to honor and expensive to unwind.

- **Licence metadata is enforced.** Every workspace manifest declares `"license": "MIT"`, and every publishable package (no `"private": true`) ships a `LICENSE` listed in its `files` array. `pnpm run licenses:check` gates this, and also rejects a production dependency whose licence is not on the allowlist in `scripts/checks/licenses.ts`. Add a new licence there with a review note rather than working around the gate.
- **No third-party logos.** Naming a vendor is nominative fair use; reproducing its logo or brand mark is not. Do not add third-party logos or brand assets to the site, docs, or README without explicit review. Word marks in prose are fine.
- **Never imply endorsement.** Nothing in docs, site copy, or marketing may state or suggest that HoBo is affiliated with, endorsed by, sponsored by, or certified by any provider.
- **Third-party facts carry a source and a date.** Prices, free tiers, and vendor terms transcribed into this repo are *ranking input, never billing input*. Tag them with the source URL and the date a human checked them (`COST_SOURCE`, `PROVIDER_TERMS`); never fabricate an attestation field like `signedAt` that implies the vendor signed something.
- **Provider-terms invariants.** Registered providers are the operator's own accounts. Never pool, share, or resell free-tier headroom across tenants; never create provider accounts or rotate identities to reset a free tier. Rotation is *across providers*, never *across accounts within a provider*.
- **No unsupported compliance claims.** SOC 2, ISO 27001, GDPR, HIPAA, PCI, and similar certifications stay unclaimed until an owning evidence surface accepts them.

## Keys & risks (read before enabling gbrain)
- **gbrain needs an initialized embedding provider.** `gbrain init --pglite` can use local Ollama with no key or egress. Remote `OPENAI_API_KEY` / `ZEROENTROPY_API_KEY` / `VOYAGE_API_KEY` providers receive embedding/query text and may cost money; don't send them sensitive content. gbrain reads a remote key from its own process environment; agents never store one there or in a `.env` file, so use local Ollama.
- **Serena / headroom / RTK / ponytail / superpowers** need **no keys** and run locally; superpowers has optional telemetry (set `SUPERPOWERS_DISABLE_TELEMETRY=1` to disable).
- **SkillOpt** is installed from `microsoft/SkillOpt`; its default sleep mock backend is no-spend, but real `codex`, `claude`, OpenAI, Azure OpenAI, Qwen, or MiniMax backends use the credentials/budget you configure.
- Committing `.mcp.json` / `.cursor/mcp.json` means opening this repo in Claude Code or Cursor will prompt to launch the `hobo`, `hobo-relay`, and `gbrain` MCP servers. Decline if you don't want them.

## MCP wiring (per agent)
- **Claude Code** — `.mcp.json` (auto-discovered) defines `hobo`, `hobo-relay`, `gbrain` and `higgsfield`.
- **Cursor** — `.cursor/mcp.json` (`hobo`, `hobo-relay`, `gbrain`).
- **Serena and headroom are opt-in.** Evals on Claude Sonnet 5.5 showed no gain from them and about 11% more cost per task, so no committed config starts them. To use one, add its launcher (`scripts/agent/mcp-serena.sh` or `scripts/agent/mcp-headroom.sh`) to your own MCP config.
- **Codex** — trusted projects load `.codex/config.toml`; copy its `[mcp_servers.*]` tables into `~/.codex/config.toml`, or run `codex mcp add …`, only for a global fallback (see the setup script).

Progressive setup: run `bash scripts/agent/setup-tools.sh --common-only --no-gbrain` first (this is also the devcontainer default), then run `bash scripts/agent/setup-tools.sh --agent claude-code|cursor|codex|copilot --no-gbrain` only for the client you actually use. Shared MCP launchers should live in `scripts/` first (for example `scripts/agent/mcp-serena.sh`) and then be referenced by `.mcp.json`, `.cursor/mcp.json`, and `.codex/config.toml`. When one agent-specific config changes, update the other supported configs in the same commit or document why it does not apply. Skills (`repo`, `ponytail`) live in `.claude/skills/` (Claude Code) and `.agents/skills/` (Cursor + Codex). ponytail is invocation-based here (`/ponytail …`), not always-on — run `/ponytail` to activate it for a session (it can be made always-on via `/plugin install ponytail@ponytail` in Claude Code if you want that).

## Superpowers plugin (Claude Code · Codex · Copilot)
`superpowers` is a **plugin** (not a skills-dir install), from the `obra/superpowers-marketplace`. It's wired repo-portably for **Claude Code** via [`.claude/settings.json`](.claude/settings.json) (`extraKnownMarketplaces` + `enabledPlugins`), so it auto-enables when you open the repo. For **Codex** and **GitHub Copilot CLI**, install per-machine (the setup script runs these if those CLIs are present):
```
# Claude Code (also: handled by .claude/settings.json):
claude plugin marketplace add obra/superpowers-marketplace && claude plugin install superpowers@superpowers-marketplace
# Codex CLI:
codex plugin marketplace add obra/superpowers-marketplace && codex plugin install superpowers@superpowers-marketplace
# GitHub Copilot CLI:
copilot plugin marketplace add obra/superpowers-marketplace && copilot plugin install superpowers@superpowers-marketplace
```
Skills load at **session start** (a SessionStart hook). Every skill remains subject to the repository rules above.

## Performance-first command policy

Never use tests for discovery. Search first.

Use this ladder:

1. `pnpm run search "<exact text>"`
2. `pnpm run search:structure --filter <rule>` or `pnpm exec ast-grep run -p "<pattern>" -l ts`
3. `pnpm run test:smoke <single test file>`
4. `pnpm run test:file <single test file>`
5. `pnpm run test:name "<test name>" <single test file>`
6. `HOBO_CHECK_BASE=origin/main pnpm run test:changed`
7. `pnpm run test:affected`
8. `HOBO_CHECK_BASE=origin/main pnpm run validate:local`
9. `pnpm run validate:final`, only when the user explicitly asks for a full-repo sweep

Rules:

- Run `node --test` only on the repository script test you need (`node --test scripts/test/<file>.test.ts`), never over a glob or a directory.
- Do not run `scripts/dev/run-tests.ts --category=*` during implementation.
- Do not run `--test-concurrency=1` with more than one file.
- Do not run broad globs like `test/*.test.ts`.
- Do not run provider and consumer contract suites as diagnostics.
- Do not retry the same slow command after timeout.
- Do not run coverage, artifact generation, or full contract suites unless doing final validation.
- Prefer Vitest for normal local validation.
- Prefer Node only for final compatibility validation.

### Sibling consumption (pins)

Everything HoBo takes from a sibling repository is pinned in `tools/pins/siblings.json` and handled by one script, `scripts/dev/bootstrap-siblings.mts` (erasable TypeScript, node builtins only, so it runs before `pnpm install`; ADR-0169). A consumer takes the narrowest artifact: source linked into the workspace is a submodule, an executable is a hash-pinned release asset, a process boundary is a contract. Nothing is built from a sibling's source here.

- `pnpm run pins:fetch [name...]`: a git pin (`ts-autocode`) is a shallow `git submodule update` of exactly the gitlink (`-- --reference <local clone>` downloads nothing that clone has); an asset pin (`mirror`, `opensesame-kit`) is a release file, hashed while it streams and kept in `${XDG_CACHE_HOME:-~/.cache}/siblings/<sha256>/`. When the pin names an `archive` (a `.tar.gz` and the `member` in it), the archive is the file verified; only then is that one regular-file member unpacked to the pin's `entry`, always `0755` (the header's mode is not used: setuid bits are dropped, a `0644` member is still made executable; the parity with `tar` covers names and bytes, not modes). The archive is read once, every byte hashed against the pin before the entry is kept. No archive name ever becomes a path. Refused, so that the reader never names other bytes than `tar -xzf` would put at the member: a member that is not a regular file; two entries that are one file on a case-insensitive file system (`mirror` and `MIRROR`, NFC and NFD spellings, or one name twice), because macOS and Windows would let the second overwrite the first; a name holding a default-ignorable code point (`mi\u200drror`), which HFS+ and some Linux casefold kernels drop; any link, anywhere; a name tar would not extract exactly as written, or not find by that name (one that starts with `/`, has an empty, `.` or `..` segment or a backslash, or is a regular file ending in `/`); an entry under the member, or anything but a directory above it; any entry type but a regular file or a data-less `3` to `6`; a numeric header field in any form but octal digits between spaces and NULs (tar reads others differently: NBSP is no space to it); pax and GNU long-name headers; and any header but POSIX ustar, GNU-format ones included. The whole gzip stream is checked, CRC and trailer included, and what is inflated only to be skipped is bounded (ADR-0169, amended 2026-10-31). An asset with no release yet is `null`: point `MIRROR_BIN` / `HOBO_OPENSESAME_KIT` at a local build.
- `pnpm run pins:status [-- --online]`: offline drift check (gitlink against the checkout, a clean tree, `.gitmodules` against the manifest, cached bytes re-hashed); exit 1 prints what fixes each problem. Run it before trusting a lane that uses a sibling.
- Only `packages/grounding`, `packages/training` and `packages/rewrite` of the `ts-autocode` submodule are workspace members (ADR-0128), and they are its sparse cone in `tools/pins/siblings.json`, so `pins:fetch` checks out only them and the root files: a new import from another of its packages is a workspace, lock and cone change first. After a `ts-autocode` bump, `node --test scripts/test/ts-autocode-consumer-surface.test.ts` (`agent:check` selects it for the gitlink, `pnpm-workspace.yaml`, `tools/pins/siblings.json`, or a changed TypeScript file under `packages/` that names a `ts-autocode` module) checks every name HoBo's packages (sources and tests) import from a `ts-autocode-*` package against the pinned source, a value import against a value export, including subpath, dynamic and `import("…")` type references, and that every ts-autocode package those depend on is a workspace member too; it reads the submodule's source, so it needs the checkout, not a build. `agent:check` runs `scripts/test/ts-autocode-grounding-drift.test.ts` with it, which compiles `packages/internal/runtime/core/src/training/granular.ts` against the pinned grounding source as it is and with each upstream change its header lists: drifts it expects to fail (`methodRef` or `intent` renamed or made optional; `contract.ref` or `params` retyped; `methodRef`, `intent`, `contract.ref`, `params`' values, `contract.input`'s values, `contract.output`, a field description's `description`, the output or its `returns` retyped to `any`; a field description's `example` removed; a field added by name or by symbol to the options, the contract, the output or a field description; the output's `returns` or `params`' values typed as a field description with a field added; `params` or `contract.input` keyed by symbols too; a declared shape given a field that is not JSON, or a symbol key on the shape, on an object one field down, on one member of a union (the shape descriptor's or `contract.output`'s) or on the shape a type-alias shape descriptor holds of itself; a metadata parameter retyped), and changes that drop nothing, which it expects to compile (a shape field holding an array of a type-alias shape; a type-alias shape descriptor that holds itself in an array, beside `null` or through a second alias; a JSON field added to input shapes only; `returns` or `params`' values typed as a union with a field description that has no `example`); changes to `packages/internal/runtime/core/src/json.ts`, `packages/internal/runtime/core/src/training/types.ts`, `packages/internal/runtime/core/tsconfig.json` or `tsconfig.base.json` select both too.
- `pnpm run pins:bump <name> <ref>`: a git pin moves and stages its gitlink; an asset pin reads the release's `SHA256SUMS`, downloads each file to check it and rewrites only its entry. A release that ships Go-named archives (`<name>_<tag>_linux_amd64.tar.gz`) instead of `<name>-<target>` is pinned by the archive. The member is the one the pin already names, else the pin's `entry`; pass `--member <path>` for another. It refuses a repository the manifest did not name, an ambiguous `.gitmodules`, a submodule path that is not a repository of its own (or whose repository was made for another upstream, or is another section's), a commit the remote does not serve, and (unless `--force`) work committed inside the submodule; an asset bump refuses to drop a target without `--drop`. Never edit a pin by hand and never `git submodule update --remote`. `HOBO_PINS_NET_TIMEOUT_MS` (default 120000, at most 600000) bounds every network wait, a whole clone included. The pins run git without a terminal and without `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` and the other repository-locating variables (so they behave the same from a git hook): if your git config rewrites the https remotes to ssh, the key must be in ssh-agent and the host in `known_hosts`. A submodule path that is a symbolic link is refused. `MIRROR_BIN` / `HOBO_OPENSESAME_KIT` name a binary nobody verified: in CI (`CI`, `GITHUB_ACTIONS` or `TF_BUILD` set) `pins:status` and `pins:fetch` exit 1 while one is set, unless `HOBO_PINS_ALLOW_OVERRIDE=1`. Nothing else refuses them: a lane that reads the variable itself (the OpenSesame adapter's real-kit lane, landing separately, does) must run `pins:status` first to get the same refusal.

## Testing policy

This repo does not use traditional E2E tests. Do not add `test:e2e`, `e2e/`, or Playwright tests that require real downstream services.

Allowed browser-driven tests must use mocked service boundaries derived from Pact contracts, protobuf/CUE schema fixtures, or shared contract fixtures. Playwright may be used only as a browser driver, not as a full-stack E2E framework.

Use these lanes instead:

- `pnpm test:unit` for the root `test/` Vitest set (a broad sweep: run it only when the user explicitly asks; package suites run through their own `test` scripts).
- `pnpm test:types` for type-level checks.
- `pnpm test:schema` for protobuf/CUE/schema compatibility and generated contract checks.
- `pnpm test:contract:consumer` for consumer Pact-style contracts.
- `pnpm test:contract:provider` for provider verification against mocked dependencies.
- `pnpm test:dom` for DOM/rendered state tests.
- `pnpm test:component` for real-browser component behavior with mocked service boundaries.
- `pnpm test:behavior` for Gherkin/Cucumber or Playwright-driven behavior specs with Pact-derived mocks.
- `pnpm test:visual` for deterministic visual state regression.
- `pnpm test:chaos` for the resilience suites described under "Chaos lanes" below.
- `pnpm eval:agent:mock` for deterministic agent evals.
- `pnpm test:property` for fast-check control-plane oracles in `@hobo/fuzz` (simulators only).
- `pnpm test:fuzz` for Jazzer-shaped serialized-input smoke (does not start a long campaign).
- `pnpm test:fuzz:nightly` for the docker-gated RESTler/Toxiproxy/Testcontainers plan. Skip without Docker. Never live Azure/AWS/GCP/paid SaaS.
- `pnpm test:mutation` for the mutation-score gate. Scoped on purpose — see "Mutation testing" below.

### Fixture paths: never a made-up directory at the filesystem root

A test that hands code `hoboHome: "/nonexistent/..."` (or a `cwd`, `home` or
`HOBO_HOME` of that shape) only holds while the code reads the path. The session
store, event journal and one-time-action store create the directory they are
given, so a run as root, which every CI container is, makes `/nonexistent/...` on
the host and leaves it there; later suites that use `/nonexistent` to mean
"missing" then find a directory. Make the directory with
`mkdtempSync(join(tmpdir(), ...))` in `beforeAll` and remove it in `afterAll`
(`rmSync(dir, { recursive: true, force: true })`). The same goes for the other
names tests use for a root that is not there: `/nowhere`, `/no/such`,
`/definitely/not`, `/does-not-exist` and `/missing`. A path the code never
writes to (a PATH entry, an executable that must fail to launch) is listed in
`ALLOWANCES` in `test/fixture-paths-at-root.test.ts` with the line of source
that shows it, and that file scans every test source and fails on any other
such literal.

### A test run never uses the HoBo home it inherited

HoBo resolves its state directory as `HOBO_HOME`, else `.hobo` under the user's
home, and never a temporary directory, so a test that omits its home writes
wherever those point. The root config gives every test file a fresh `HOBO_HOME`
inside one root per run (`test/setup/hobo-test-homes.ts`,
`test/setup/isolate-hobo-home.ts`) and removes the root when the run ends. A
`HOBO_HOME` the runner exported is replaced like an unset one, wherever it
points: `$HOME/.hobo`, `$HOME/.local/state/hobo` and anything else may be
someone's real state. To run against one home on purpose, set
`HOBO_TEST_HOBO_HOME`; it is the only override.
`test/hobo-home-isolation.test.ts` holds the rule. A child process given an
environment with no `HOME` and no `HOBO_HOME` falls back to the account's home,
which this setup cannot see: pass the child the test's `HOBO_HOME`.

### Characterization (approval) tests — for generated artifacts

Rule-based tests assert *behaviour* ("an unknown category is rejected").
Characterization tests assert *output* — the exact bytes a generator emits.
Anything in this repo that **writes a committed file a human later reads** needs
one, because rule tests do not notice a changed column, a dropped separator, or
a re-ordered sort: they notice only what they were told to look for, and a
generator's whole surface is what it produced.

The repo's Verify/ApprovalTests equivalent is vitest's **`toMatchFileSnapshot`**,
with the approved artifact committed under a sibling `__snapshots__/` directory:

```ts
await expect(renderAzurePipeline(project, pipeline, source)).toMatchFileSnapshot(
    "__snapshots__/azure-pipelines.yml",
);
```

Non-negotiables, because approval testing dies the same way every time:

- **Approve a fixed fixture, never live data.** Snapshotting the real corpus
  repaints the approved file on every unrelated change and trains everyone to
  run `-u` without reading the diff. Build a small fixture that exercises the
  branches which vary the output.
- **Keep the snapshot in its own file, in its target format.** The approved
  artifact for a markdown generator is reviewable markdown. Inline snapshots
  bury it in a test file where nobody reads it as the thing it is.
- **The generator must be a pure function of its inputs.** A `Date.now()`,
  `Math.random()`, or filesystem read inside the renderer makes the output
  unapprovable — inject the clock or the data instead. If a snapshot needs
  regenerating on a schedule, the code under it has a testability defect.
- **`vitest -u` is a deliberate act.** A changed snapshot in a diff is a
  reviewer asking "did you mean to change what this generator emits?"

Reference implementation: `packages/internal/providers/ci/ado/test/ado.test.ts`.

### Mutation testing

`pnpm test:mutation` runs Stryker. Line coverage proves a test *executed* a
line; mutation score proves a test would **notice** if that line changed.

It is scoped deliberately, not aspirationally: each config names the specific
modules where a silently-passing test is most dangerous — parse boundaries that
guard credentials, transport reach, canonical ordering, and the validators that
gate other lanes. Mutating everything would take far longer than anyone will
wait, and a gate nobody runs is not a gate. Configs carry a `_baseline` comment
recording the measured score and the date; raise `thresholds.break` as the score
improves rather than setting a number nobody can pass.

### Chaos lanes, and which one proves what

Run them with `pnpm test:chaos`. The suites long predated that lane and until
recently had none — they executed only as a side effect of a package's broad
test run, so "is the chaos surface green?" was not a question anyone could ask
directly. The lane keys on the `chaos` marker already present in their filenames.

Two chaos suites exist and they are **not** interchangeable. Conflating them is
how a suite ends up proving neither half.

- **`tools/provider-conformance/test/chaos-conformance.test.ts` — breadth across providers.**
  Its worlds are hand-written, which is what lets it cover every provider's
  resolvers cheaply. What it cannot do is prove the provider actually answers
  that way; the fake answers the way its author believed.
- **`tools/provider-conformance/test/pact-chaos-conformance.test.ts` — depth against the
  contract.** It runs `runPactChaosMatrix` over `pactBackedTransport(pact, {
  lifecycle })`: every fault at every call index, plus a double-fault scenario
  and teardown-under-fault, driving the **shipped** driver rather than a
  pattern reproduced in the test file. It asserts two properties — convergence
  and fidelity — and both are computed from the pact.

**Both properties, or neither is worth much.** *Convergence* asks "did a retry
land exactly one resource?". *Fidelity* asks "was every request you sent on the
way there one the contract declares?" — recorded path, recorded body, recorded
headers. A driver recovering from a lost response takes a branch its happy path
never takes, and a convergence-only lane is blind to that branch talking
nonsense. Ship it and it is a 400 on the first real retry.

**A pact can prove convergence when the corpus records both states.** Judge the
whole document, not one interaction: the name-filtered lookup is recorded only
in its pre-create form (`result: []`), but `list all zone records` holds `rec1`,
so absent and present are both recorded and only the sequencing is missing. `PactLifecycle` supplies the
sequence by naming which **recorded interaction** answers which request in which
state, so no response body originates in the harness. Where a state
substitution could quietly lie — answering a filtered read with a collection
body — `assertFilterConsistency` refuses to build the world at all.

**Say "hand-authored", not "provider-verified".** These pacts are consumer
expectations written in this repo, reviewed and shared across every consumer of
a provider. That is a real upgrade over a private fake per test — being wrong
about the provider becomes visible to everybody at once — but no provider has
verified them, and they are not captured traffic. A chaos lane over a pact
proves the driver honours the contract the repo agreed on. It is not evidence
about the live API.

**Duplication rules only apply when the provider mints the id.** A `PactLifecycle`
declares `identity`. `provider-minted` (the default, and the stricter reading) is
the dangerous shape — a POST to a collection, where issuing the write twice
leaves two resources — and it is what every duplication rule in the matrix looks
for. `client-supplied` is a PUT to a path the caller already named: repeating it
after a lost response is not duplication, it is *the correct recovery*, and a
matrix that flagged it would fail a driver for behaving properly. Convergence is
still asserted there, by the observed result and the final state. Getting this
wrong in the permissive direction is the dangerous one, so a lifecycle that says
nothing gets the rules that can only produce false alarms.

**Both lanes ship a negative control.** Every assertion is of the form "no
violations", which a suite that quietly stopped checking also satisfies. The
pact lane runs a deliberately blind-writing subject and asserts it *is* reported,
plus the same subject relabelled `client-supplied` and asserts it is not — which
pins the identity gate in both directions.

Non-negotiables for either lane:

- Faults must be observed to fire (`fired` non-empty). A scenario whose fault
  never landed is a green test about a situation that never happened.
- `countUnmatched()` must be zero, and `fidelityViolations()` empty — otherwise
  a green run means the calls fell through to `PACT_NO_INTERACTION` and the
  suite tested the mock.
- The matrix's own scenario count is asserted. A matrix that silently ran zero
  scenarios satisfies "no violations".

### Which command is the repo-wide gate

`pnpm run test:all` runs every package suite the way its own package intends —
with that package's environment, setup files and process isolation. `pnpm run
test:unit` is the S0 lane for exactly the root `test/` Vitest set; it does
not run production package suites or `scripts/test/`. Per-package `test:unit`
scripts remain the narrower affected-PR lane where they exist.
`scripts/test/unit-test-coverage.test.ts` requires exact equality between the
root selection and the root shard union, rejecting extras as well as missing
files.

`test:smoke` and `test:file` share one command (`vitest run --no-isolate`) and
one root config. **They are single-target tools, not a full-repo gate.** Run bare
over the whole worktree, the root config puts every package's suites in one
process with `isolate: false`, so suites that pass alone interfere with each
other — `apps/site/src/lib/examples` and `packages/internal/runtime/componentize` both pass
under their own configs and fail in a shared run. A red bare-root run is not by itself evidence of a regression;
reproduce under the owning package before believing it.

The root config excludes `external/` (vendored third-party source —
`external/ts-autocode` is a git submodule with its own CI), `dist/` (build
output whose compiled tests duplicate source tests), and files under `**/e2e/**`
or matching `**/*.spec.ts`. The latter patterns keep other runners' suites out
of root Vitest; they do not show that those suites have run. For example,
Bombadil browser specs run through their evaluation harness when present. Before
these exclusions a bare root run reported ~40 failures on a clean tree, enough
noise to hide a real one.

Tests that require a binary or hardware **fail rather than skip** when it is
absent — `packages/internal/providers/runtime/celld/test/live-*.test.ts` says so in the
error text. That is deliberate: a live lane that silently passes without its
subject is worse than one that stops.

`turbo.json` runs `envMode: "strict"`, so a task sees only what
`globalPassThroughEnv` lists. Two consequences worth knowing before diagnosing a
lane as flaky:

- **TLS and proxy settings are passed through.** Behind a TLS-intercepting
  proxy the certificate chain terminates in the proxy's own root, so without
  `NODE_EXTRA_CA_CERTS` (and the `SSL_CERT_*` / `*_PROXY` family) every
  network-touching task fails `SELF_SIGNED_CERT_IN_CHAIN` while the identical
  command run outside turbo succeeds. That discrepancy reads as a flaky network
  test and is not one. `NODE_TLS_REJECT_UNAUTHORIZED` is deliberately **not**
  passed through: the fix for an untrusted chain is to trust the right root,
  never to stop checking.
- **A live lane's own configuration must be listed too.** `CELLD_BIN` and
  `CELLD_ESBUILD` are passed through, because the celld lane's README and its
  failure message both tell you to set `CELLD_BIN` — and under strict mode that
  instruction silently did nothing. If you add a live lane that reads an
  environment variable, add it here or the escape hatch you documented will not
  exist.

The request guard lives in `@hobo/core` — `guardTransport` for the wrapper,
`assertAllowedEndpoint` for the URL check, `encodesPathSeparator` for the one
rule the transports that cannot use the whole guard still need. Provider
transports delegate rather than reimplement.

Be precise about what the rule catches, because the obvious example is wrong:
WHATWG resolves dot segments during parsing and treats `%2e` as a dot, so
`/v9/projects/%2e%2e/user/tokens` arrives as `/v9/user/tokens` and an ordinary
prefix check refuses it unaided. What survives parsing is an encoded
*separator* — `%2f` and `%5c` — so `/v9/projects/%2f%2e%2e%2fv3/user/tokens`
keeps the prefix, passes `startsWith`, and is decoded only by the origin. That
is the gap the local copies had. Packages keep their own error
type by translating `TransportGuardError` at the boundary, so the thrown type
and code a call site matches on do not change.

On the shared guard: `provider-vercel`, `provider-netlify`, `provider-neon`,
`provider-ttl-sh`, plus `aws`/`azure`/`gcp`/`cloudflare`.

Four are deliberately **not**, and the count matters because "consolidate the
eight" is the wrong target — three of them hold a property core's policy does
not model, so migrating would drop a security property to hit a number:

- `provider-upstash` matches hosts by **suffix** (`.upstash.io`) for its
  per-database data-plane origins; core matches exact hosts only.
- `provider-kubernetes` carries `allowInsecureLoopback`, a deliberate dev
  affordance permitting http on the loopback address.
- `provider-browser-wasm` enforces **same-origin** rather than a host
  allowlist, plus `allowInsecureLocalhost`.
- `provider-kafka`'s `transport.ts` is a broker seam (produce/fetch/commit),
  not an HTTP transport, and never carried a request guard at all.

The first three still want the encoded-traversal refusal, added locally rather
than by migration. Extending `TransportGuardPolicy` with host suffixes and an
insecure-loopback escape would let them share the guard, and that is a design
decision rather than a refactor.

Two things core gained from this that are worth knowing. `TRANSPORT_METHODS`
includes `HEAD`, without which a registry transport cannot be expressed at all
(the OCI distribution spec uses it to ask whether a manifest exists). And
`TransportGuardError` carries a `detail` map, so a redirect refusal names its
target — bounded and stripped of control characters, because that value is
chosen by the peer and ends up in logs.

Provider error text is redacted the same way: one implementation in
`@hobo/redaction` (`redactProviderText`, or
`createProviderRedactor` with a profile of the provider's own structured
shapes, its generic `fallbacks` such as a long-opaque-run rule (searched last,
so one cannot split a JWT and leave its payload), a kept span such as ttl.sh's
digests, percent-decoding, or whitespace collapsing).
Every pattern in it is linear in the text and has an adversarial test, the
search is bounded by `REDACTION_WINDOW`, and a provider pattern goes in its
profile, never in a local copy of the redactor. Guards that refuse a payload
rather than redact it use its `JWT_DETECTOR` and `PRIVATE_KEY_DETECTOR`, and a
scrubber that must keep line breaks and length (auth-md's `redactText`) uses
its `PRIVATE_KEY_PATTERN` and `JWT_PATTERN` through `redactMatches`. A redactor
with shapes of its own searches them all over the same text and merges the
spans (`redactMatches`), never replaces them in turn: a shape that ran first cut
a run short, or ate another shape's name or a key's END line, and part of a
credential survived. A new pattern must be linear: one that can start again
inside a run it already scanned to the end (`\bey…` inside `-ey-ey…`,
`[\s\S]*?END` from every BEGIN, `\S*` before a literal from every `http`,
`\b[…]+@` from every boundary inside `a.a.a.…`, a variable-length look-back
placed first, which runs at every position, decoding the whole text again until
it stops changing) is quadratic on a hostile body. So is one with two optional
quantifiers next to each other that read the same character (`\s*["']?\s*`,
`\s*:?\s*`: write `\s*(?:["']\s*)?`), a look-back with a starred class that
overlaps the character after it (`(?<=(?:^|[^…])[._%+-]*[A-Za-z0-9_])` on a run
of `_`), and a value that may chain on to the end and is then read again from
the next run. Do not set `i` and `u` together on a redaction pattern: Unicode case
folding puts `ſ` and `K` (U+017F, U+212A) in `[A-Za-z]` and `\w`, so a
look-behind that refuses a start after a letter refuses one after them too,
and the credential after them is kept. Use `i` alone, list those two in a body
class that should hold them, and spell words with `anyCase` where `u` is
needed. A look-behind that says where a run starts holds exactly the run's
own class: one narrower than the body (ASCII before a `[ſK…]` body) lets every
position inside a run of the missing characters start a match.

Sweep every pattern with `@hobo/redaction-test-harness/linear-sweep` (`assertSweepLinear`, or
`assertPatternSweepLinear` for one pattern, through the caller's own search),
which reads the pattern's alphabet from its own classes and builds runs of every
class and every pair of them, runs between the pattern's own literal fragments
ended by each terminator, each fragment over and over, and periodic texts, so
neither a class nobody listed, a look-ahead for a later literal
(`\S*(?=…-----END)` read again from every place it could give a character
back), a repeated literal nor a long period can hide a quadratic case. Give a
whole-function sweep a whole sample as a word and the literals it looks for as
fragments. Structure a regular expression can only find by looking ahead from
every position (a private key's last END line) is found in code instead. A redactor or guard that replaces another is held to it with
`@hobo/redaction-test-harness/redaction-differential` (`assertRevealsNoMore`,
`assertFindsNoLess`), the old one vendored under the package's
`test/fixtures`: it may redact more, never less.

Tier those tests. `test` is the fast tier, run on every change: unit cases,
every leak and hostile input a review found as a fixed input (screened once
with `assertInputLinear`, not swept), and a differential at 5k texts (20k for a
detector). Sweeps,
growth measurements and full-size differentials go in `*.deep.test.ts`, which
the package's `vitest.config.ts` (extending the root config) excludes and
`test:deep` runs (`vitest.deep.config.ts`, a turbo task, `pnpm run test:deep`).
The shared shapes are swept once, in `@hobo/redaction`; a caller
sweeps only what it adds (`ownPatterns(…, SHARED_PATTERNS)`), and callers that
share a profile (`LONG_TOKEN_RUN_PROFILE`) test it once, where it is defined,
and only their own wrapper themselves. The deep tier runs the full-size
differentials at 50k texts on three seeds (`DEEP_SEEDS`).

Prove it with `assertGrowsLinearly` from `@hobo/redaction-test-harness/linear-time`, never with a
wall-clock bound such as "1 MB in under a second": CI runs on single-CPU
runners, and a loaded machine fails an absolute bound that a linear pattern
meets. It times n and 4n characters in the thread's CPU time, not wall time, the
better of two runs each, taking turns; n doubles from 4096 until a run takes 30
ms of CPU, so a quadratic pattern is caught at a size it still finishes at, and
an operation too quick for that is repeated within each run. It fails at a ratio
of 8, where linear work gives about 4 and quadratic about 16. Its only absolute
bound is a 20 s backstop on one call, which only a hang reaches. Show the old
pattern fails the same measure.

Credentials are **not** passed through, and the provider tests do not need them
to be: `CLOUDFLARE_API_TOKEN`, `VERCEL_TOKEN` and friends are saved, set, and
restored by the tests themselves rather than read from the ambient environment.

Live service checks and `pnpm eval:agent:live` are manual/release-only lanes. Default PR and agent checks must not require live external services. Default `agent:check` must not run long Jazzer campaigns, RESTler, or Toxiproxy.

Run the smallest sufficient lane through `pnpm agent:check`; no-arg mode validates the latest commit, `--staged` validates staged files, and `--base=origin/main` validates the whole PR branch. It never selects E2E, avoids broad unit/contract sweeps unless final/all validation explicitly asks for them, and escalates only to schema, contract, UI, behavior, visual, mock-agent eval, or bounded property lanes based on changed files.

## Main train release versioning (repo + CI)

Do **not** pick `@hobo-labs/*` semver or push `v0.0.0-alpha.N` tags by hand for the main train. [`version.json`](version.json) + **[Nerdbank.GitVersioning](https://dotnet.github.io/Nerdbank.GitVersioning/)** (`nerdbank-gitversioning` via `pnpm exec nbgv` under **`deploy/release/mise.toml`** dotnet only — not root [`mise.toml`](mise.toml)) compute **`0.0.0-alpha.{height+offset}`** from git. After green **`HoBo CI Fabric`** on a release-relevant **`main`** push, [`.github/workflows/release-hobo.yml`](.github/workflows/release-hobo.yml) (`workflow_run`) publishes npm (**`alpha`** dist-tag only), GHCR, and Pages, then **`release-tag`** SSH-signs the tag with a one-time key, attests that key with Sigstore keyless provenance, and pushes the tag over **HTTPS** with **`GITHUB_TOKEN`**; no environment approval and no stored key (see [`docs/release/pipelines.md`](docs/release/pipelines.md)). Use [`scripts/release/compute-release-version.mts`](scripts/release/compute-release-version.mts) locally after [`scripts/release/ensure-nbgv-toolchain.mts`](scripts/release/ensure-nbgv-toolchain.mts), which runs `mise -C deploy/release install --locked dotnet` and sets `MISE_IGNORED_CONFIG_PATHS` to the absolute path of the repo-root `mise.toml`, appending any value already set (the same append preflight uses for `/etc/mise/config.toml`).

## Cursor Cloud specific instructions

Durable, non-obvious notes for this environment. The startup update script runs `bash scripts/dev/bootstrap.sh --project-only` (mise installs pinned Node/pnpm/cue/turbo from `mise.toml`) and `pnpm install --frozen-lockfile`; do not re-add Corepack-only install steps here. **HoBo CI Fabric** on self-hosted `hobo` runners uses the hermetic **`hobo-ci-worker:local`** image (mise OCI + base Dockerfile); jobs preflight with `.github/actions/ci-runner-preflight` — no workflow `setup-node` / `setup-cue`. Rebuild on the box with `bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh` (see `packages/internal/ci/core/RUNNER-QUEUE.md`). Workflow env: `NODE_OPTIONS=--max-old-space-size=3072`, `HOBO_TURBO_CONCURRENCY=1`; the Main full gate `check:all` step also sets `HOBO_RELEVANT_CHECK_CONCURRENCY=1` (one root Vitest fork) to avoid job-container OOM kills. A `test:unit` that exits 1 with no Vitest summary was killed by a signal: `scripts/dev/run-tests.ts` logs `run-tests: vitest was killed by <SIGNAL>`.

- **Dev tools via mise.** Project pins live in [`mise.toml`](mise.toml) + [`mise.lock`](mise.lock). Personal shell/agent prefs come from [`Hobo-Labs/dotfiles`](https://github.com/Hobo-Labs/dotfiles) via `bash scripts/dev/bootstrap.sh`. See [`docs/development/mise.md`](docs/development/mise.md).

- **No sudo.** `sudo` is never available and never allowed. Do not run it, do not ask the user to run it, do not suggest root apt/system Docker installs. Prefer `$HOME/.local/bin`, npx/pnpm, remote anon APIs. Host is **aarch64** — download ARM64 binaries only. No `/var/run/docker.sock` here.
- **Examples Temporary = browser-only.** End users never run CLI setup (docker/wrangler/openpouch/crane). Ship is browser → same-origin `/api/cf-temp/*` → remote HTTPS APIs. Do not treat local CLI image push/deploy as a product fallback.
- **Run the documented workflow.** The [root quickstart](README.md#quickstart) deploys the checkout Bindle through Alchemy’s local providers and routes HTTP requests to the returned endpoints. Check the selected URL and the greeting received from each endpoint when changing the example or GIF. Station examples import configured Yard objects. Each Yard carries callable mappings from HoBo primitives to provider resources and the Alchemy provider layer that implements those resources. Pass the original Yard through placement. Resolve its deployment outputs before routing traffic. Reusable packages accept provider contracts and keep provider IDs, labels, catalogs, and vendor integration code in the optional provider packages. Follow the [README writing guidelines](docs/index.md#writing-and-maintaining-docs) and run the checks that cover the changed files.
- **Toolchain.** Use the repository’s Node.js and pnpm pins in [mise.toml](mise.toml).

- **Developer inner loop for a single package:** `pnpm exec turbo run test --filter ./packages/internal/<family>/<member>`. The turbo "no output files found" warning on `test` is expected (no build outputs) and not a failure.
- **`test:smoke` runs Vitest** (`vitest run --no-isolate`), same engine as `test:file`; there is no bun dependency. Both are single-target tools — see "Which command is the repo-wide gate" above before reading a bare root run as a regression.
- **`tgrep` is not installed**, so `pnpm run search` falls back to `rg`. Always pass explicit path args (e.g. `pnpm run search "pattern" src docs`); running it with no path scope over the full worktree can be very slow.
- **All local gates pass clean on `main`** (`lint`, `standards:check`, `architecture:guard`, `docs:okf`, `docs:cli-lint`, `docs:links`, `docs:coverage`, `docs:freshness`, SDK contract validator). Before attributing a failure to the change under test, reproduce it under the owning package and on `main`; a failure that reproduces on `main` is fixed under the Boy Scout rule.
