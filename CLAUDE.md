# CLAUDE.md

@AGENTS.md

The repository-wide rules at the start of [AGENTS.md](AGENTS.md) apply to Claude
and every plugin or skill. Preserve training input comments.
Track outstanding work in HoBo Linear. Keep planning and design documents
outside the repository in HoBo Linear or another authorized external tool.

A Bindle is an application package. A Yard represents a cloud hosting
provider. Local hosting is the only exception. Use `hobo up` to deploy a
Bindle. For local deployments, `hobo up` sets up hosting automatically.
Use `hobo doctor` to diagnose hosting issues. Keep application names,
configuration and service graphs in the Bindle. Keep CLI commands,
provider selection, platform types and global flags application-independent.
See the Bindles and Yards section of `AGENTS.md`.

**Repo:** HoBo — a cloud-agnostic, AI-native hosting platform with a production workspace — public libraries under `packages/{sdk,platform-sdk,core,engine}`, private workspaces under `packages/internal/`, deployables under `apps/`, internal tooling under `tools/` (140+ package manifests, ~400k lines of non-test TypeScript; S0–S3 stage-gate lanes green). Honest-scope caveats (in-memory Pulumi stand-in default, synthetic componentize bytes, not on npm) live in the README status summary and [`docs/reference/live-provider-matrix.md`](docs/reference/live-provider-matrix.md). Reference docs (glossary, SDK contracts, package namespaces) are in [`docs/reference/`](docs/reference/glossary.md). Production packages live under `packages/`; agent tooling remains under `.agents/`/`.claude/`/`scripts/`.

## Agent tooling
The repo-local **sdlc** skill coordinates implementation and review under the repository-wide rules; **`/sdlc --finish`** lands the session (commit, merge `origin/main` in, one PR per workstream, squash-merge bottom up; see the skill's `--finish` section). Each workstream is one small, independently testable change to at most one workspace package. Use the **gh-stack** skill for every cross-package feature. Give each package layer its own PR against the layer below it. Follow [One package per PR](CONTRIBUTING.md#one-package-per-pr).
This repo is wired with the agent tools listed in the docs/development/agent-tooling.md table for Claude Code, Cursor, and Codex (Superpowers also targets GitHub Copilot CLI) — see **[`AGENTS.md`](AGENTS.md)** for the full table and **[`docs/development/agent-tooling.md`](docs/development/agent-tooling.md)** for setup/keys/risks. Quick map:
- **superpowers** (`obra/Superpowers`) — plugin: code-review, TDD, and debugging workflows; store planning and design documents externally; enabled repo-wide via `.claude/settings.json`; loads at session start.
- **mattpocock/skills** — engineering disciplines incl. **`grilling`** (design interviews without creating ADRs), `domain-modeling`, `codebase-design`, `tdd`; checked in, no setup.
- **impeccable** (`pbakaus/impeccable`) — design skill (23 commands: `/impeccable shape|critique|audit|polish`, dials like `bolder`/`quieter`). **Always-on for UI/TUI/dashboard work** — do not wait to be asked (see **AGENTS.md “Visual quality”**). `PRODUCT.md` holds product truth; visual tokens and components live in source. Do not run commands that write design documents into the repository. Its daily phone-home (from `scripts/context.mjs` run as a command — the hook does **not** fetch) is disabled by `IMPECCABLE_NO_UPDATE_CHECK=1` in `.claude/settings.json`, which covers Claude Code sessions; the config-file opt-out is cwd-relative and misses subdirectories; it installs a per-edit hook for Codex/Cursor/Copilot only.
- **Higgsfield MCP** — official hosted image/video generation (`mcp__higgsfield__*`); account OAuth, no key in-repo, needs human approval before use.
- **ponytail** — minimalist-solution skill (YAGNI/stdlib-first); `/ponytail`, `/ponytail-review`, `/ponytail-audit` (invocation-based, no keys).
- **headroom** and **Serena** — opt-in MCP servers, not in the committed configs (see AGENTS.md “MCP wiring”).
- **gbrain** — MCP server for knowledge-graph memory (needs `gbrain init` + an embedding key; **sends content to that provider**).

Install the binaries once with [`scripts/agent/setup-tools.sh`](scripts/agent/setup-tools.sh). MCP servers are defined in `.mcp.json` (auto-discovered).

**Dev environment:** provision pinned Node, pnpm, cue, and turbo with [`mise.toml`](mise.toml) (`bash scripts/dev/bootstrap.sh --project-only` or `mise install`). Cloud agents without a custom image should run `bash scripts/dev/bootstrap.sh` first so dotfiles + mise stay current; see [`docs/development/mise.md`](docs/development/mise.md).

## Working norms
- **Boy Scout every file you touch.** Fix every problem you find while working (failing tests, guard false positives, stale docs, environment mismatches the code can handle) with a test and validation: in the same branch when it lies in the package you're already changing, otherwise in its own PR, so each PR stays one package; never just report it to the owner or weaken a check. See the rule at the start of `AGENTS.md`.
- **Agents never store secrets.** No secret or store-configuration env vars, Actions secrets or variables, `.env` or key files, or own credential stores; credentials are `owner://<NAME>` entries in the owner's HoBo store session. See the rule at the start of `AGENTS.md`; `secrets:guard` and the pre-tool hooks enforce it.
- **Keep plans, roadmaps, and design documents outside the repository.** Preserve them in HoBo Linear or another authorized external tool. See the rules at the start of `AGENTS.md`.
- Keep user and operator documentation aligned with behavior in `packages/`; `docs:freshness` checks code changes alongside documentation changes.
- Follow the HoBo implementation architecture rules in [`AGENTS.md`](AGENTS.md): PACT at service boundaries, protobuf plus CUE for records/messages/data/objects, project-local `data-models/` folders for CUE-constrained types, parse-don't-validate derived types, and event-driven CQRS/actors/materialized views.
- **Durable EventStore (ADR-0135):** default SQLite behind ports (`@hobo/data-eventstore-sqlite`, `@hobo/runtime-local`, `@hobo/runtime-browser`); one partition / one writer; stream-head CAS + fencing; never multi-writer NFS WAL. See AGENTS.md “Portable SQLite EventStore”.
- **Bindle-first + impedance (ADR-0144):** abstract ports via Bindle kinds are the default authoring path; provider escapes are Camp/Yard-scoped and PortabilityReport-scored; check thin-adapter impedance limits before claiming fidelity.
- **Jurisdiction/residency (ADR-0146):** `evaluateResidency` in `@hobo/core` is fail-closed; residency/compliance rules go through the typed jurisdiction port + `@hobo/policy` packs, never ad-hoc region strings. Traits are first-class (ADR-0145): attach operational behavior via manifest `annotations`/the trait-kind map, don't invent mechanism #10.
- **Contract effects (ADR-0136):** optional `EffectSpec` + secondary `ResilienceProfile` on BoundaryContract; effect widening can break can-deploy; never retry `policy.Decided`/terminal; no Effect-TS/Polly/XState public deps. See AGENTS.md “Contract effects + visible resiliency”.
- Site/agents/OKF: docs under `docs/` (OKF bundle; `pnpm run docs:okf`); GitHub Pages from `apps/site/` (Astro → `gh-pages`); agent briefing `apps/site/public/llms.txt` + `/llms-full.txt`.
- Run `npm run architecture:guard` for implementation-package changes; pre-commit runs the staged variant before the slower tests.
- **Design system is standing, not opt-in.** Visual and dashboard edits use the owning package’s tokens and shared components. Run `pnpm run design:lint` and the affected rendered-surface tests. Store design documents externally. See AGENTS.md “Visual quality”.
- **Run only tests related to your changes.** Never run full-repo sweeps (`pnpm test`, `pnpm run test:unit`, `pnpm run test:all`, `pnpm run check:all`, `pnpm run verify:full`, unfiltered `turbo run test`, or unfiltered `vitest run`) unless explicitly asked (`HOBO_ALLOW_BROAD_TESTS=1`); use `pnpm --filter <pkg> exec vitest run <file>`, `pnpm --filter <pkg> test`, `pnpm run test:changed`, `pnpm run test:affected`, or `pnpm run agent:check -- --staged`. The pre-tool hook (`scripts/agent/session-policy.mts`) enforces this across Claude Code, Cursor, Codex, and Copilot.
- **EffectTS + Alchemy v2 + Alchemy Domain BDD:** Use `@effect/tsgo` (`pnpm run typecheck:effect -- --staged`) and `node_modules/effect/AGENTS.md` for Effect code; fetch `https://alchemy.run/llms.txt` first to locate Alchemy guide/concept pages (and `https://alchemy.run/llms-full.txt` only for a specific per-resource API reference); specify and verify `@alchemy.run/domain` models with BDD `Story.make` (`@alchemy.run/domain/Story`), `await Effect.runPromise(story())`, and `pnpm run lint:domain-boundaries`. See the mirrored `alchemy-domain` skill.
- Conventional, scoped commits.
