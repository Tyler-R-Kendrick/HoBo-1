# hobo (Agent Plugins 1.0.0)

HoBo's [Agent Plugins](https://agent-plugins.org) 1.0.0 plugin: the HoBo MCP
server (`mcp.json`, `bin/hobo-mcp.mjs`) plus the portable **hobo-setup** and
**hobo-deploy** skills (`skills/`). Manifest and MCP wiring are gated by
`pnpm run agent-plugin:check` against the committed 1.0.0 schemas in
`tools/agent-plugins/schemas/1.0.0/` (pinned by `MANIFEST.sha256` with an exact
entry per schema file; not the gitignored `apps/agent-plugin/fixtures/` deploy output).

## Version

`plugin.json`'s `version` follows the repository's fixed alpha release train
(`version.json` + Nerdbank.GitVersioning): `0.0.0-alpha.<height>`. Every path
rejects a version outside that train. The exact height is compared only when
the checked change touches the plugin's version inputs: `apps/agent-plugin/**`, the
synced `.agents/skills/hobo-setup/**` and `.agents/skills/hobo-deploy/**`
sources, the `### hobo — HoBo's own MCP server (this repo)` section of
`docs/development/agent-tooling.md`, `version.json`, `scripts/agent/build-plugin.mts`,
`scripts/agent/check-plugin.ts`, and `scripts/lib/nbgv-release-version.mts`.
A change that leaves those inputs alone inherits the pin that was gated when
it last changed. Pull requests and merge groups with an inherited pin still
validate the alpha version format and Git checkout. They reuse the verified
pin without installing or running Nerdbank.GitVersioning.

The change is the diff from the base to the checked tree: `HEAD^1` to `HEAD`
on the `pull_request` / `merge_group` merge checkout (`GITHUB_SHA^1` to
`GITHUB_SHA` on a head-SHA checkout), `HEAD^1` to `HEAD` on other CI events,
and the staged index against `HEAD` locally — against `MERGE_HEAD` while a
merge is in progress, so a catch-up merge is scoped to the branch's own
changes. A pull request with no measurable base is treated as touching the
inputs.

A change that touches the inputs must pin the height of the commit being
reviewed — the PR branch tip (`HEAD^2` of the `pull_request` /
`merge_group` checkout; `GITHUB_HEAD_SHA` counts only when it matches that
tip). If `HEAD^2` cannot be resolved on a PR event, or a merge-group event
supplies a tip source that cannot be verified, the gate refuses version
measurement instead of trusting `GITHUB_HEAD_SHA` alone — never at the
synthetic merge ref, whose base-branch commits would inflate the height past
the value the branch pinned. Locally, a staged change raises the expected
height by one to account for the commit that has not been made yet,
and an in-progress merge expects one more than the higher of `HEAD` and
`MERGE_HEAD`, the height the merge commit will have.

A pull request that changes plugin inputs pins the release train at its
branch tip. When that train is not newer than the current mainline tip pin
(the highest `plugin.json` version on `origin/main` or `main`, including pins
that landed after the branch forked), the required version is the next alpha
after that tip. Local pre-commit uses that same mainline tip, not the branch's
own pin and not only the fork-point merge-base, so the hook and pull-request
CI require the same version. That pin is newer than the mainline tip, so it
passes the landing rule unless main's pin moves again before the pull request
lands.

A landing commit — a merge-group checkout the queue squashed into a single
parent, or a `push`, `schedule`, or `workflow_dispatch` run — has a height the
author did not choose. When it touches the inputs, its version must be newer
than the parent commit's `plugin.json` version; a height that differs from the
train there is reported as a note because the exact pin was already checked at
the reviewed branch tip.
When a measured release-train version is required, computation failures fail
the gate. An explicit `HOBO_AGENT_PLUGIN_SKIP_RELEASE_TRAIN=1` outside CI can
skip measurement. Turbo tasks
use `envMode: strict`; `turbo.json` passes enumerated GitHub Actions identity
variables (`GITHUB_ACTIONS`, `GITHUB_EVENT_NAME`, `GITHUB_HEAD_SHA`,
`GITHUB_SHA`, and related refs — not `GITHUB_TOKEN`), plus `TF_BUILD` and `CI`,
through so nested package builds see the same CI identity as
`agent-plugin:check`. `GITHUB_RUN_ATTEMPT` and `GITHUB_RUN_ID` are task-level
`env` inputs on `test`, so every run attempt has a distinct cache identity.

## Build the MCP bundle

`bin/hobo-mcp.mjs` is a build output (gitignored) because the single-file
esbuild bundle of the composed HoBo server is tens of megabytes. From a HoBo
checkout:

```sh
pnpm install
pnpm exec turbo run build --filter=@hobo/cli...
pnpm run agent-plugin:build
```

AgentV's optional Pi SDK stays external to this bundle. AgentV can load the SDK
at runtime when a user has installed it.

On trusted `main` pushes, schedules, and manual runs, HoBo Fabric's isolated
`agent-plugin-provenance` job builds the bundle and publishes GitHub artifact
provenance with pinned `actions/attest-build-provenance`. It is the only
`hobo-ci.yml` job with `id-token: write` and `attestations: write`. Pull-request
and merge-group jobs have only `contents: read`, no OIDC grant, and no
`GITHUB_TOKEN` export; they build a bundle marked non-publishing. The marker binds the
event, run ID, run attempt, commit, and bundle SHA-256 digest. Validation
requires that marker and rejects a missing, malformed, stale, wrong-event, or
wrong-digest record. The build writes no bearer token or local attestation
record. `GITHUB_ACTIONS=true`, a caller-provided token, and custom environment
switches cannot admit a build or substitute for verification. Trusted
publication requires the isolated job's OIDC capability; trusted verification
requires complete run identity and a read token. A non-publishing
pull-request or merge-group build also accepts a checked-out commit whose
tree is identical to the event commit's tree, because the proven-tree lane
replaces the shared checkout's `HEAD` with a synthetic descendant carrying
the identical tree. Trusted `main` builds require the exact event commit.

On trusted `main`, `main-gate` has `contents: read` and `attestations: read`.
It rebuilds the current commit's bundle immediately before verification on both
affected and full-scope paths, and requires the current run's provenance job to
succeed. Only its verification and S0 steps rely on the job `GITHUB_TOKEN`;
it is never exported through `GITHUB_ENV`. The signed subject is the sha256 of
`bin/hobo-mcp.mjs`; copied `fixtures/deploy` is checked separately for presence
and secrets, not attestation bytes.

`agent-plugin:check` runs `gh attestation verify` against GitHub's current
attestation API with the HoBo repository, the exact `--cert-identity` of
`.github/workflows/hobo-ci.yml@refs/heads/main`, and the `GITHUB_SHA` source
digest pinned. It passes no `--signer-workflow`, because `gh` rejects that flag
alongside `--cert-identity`, and a failed verify reports `gh`'s own reason in
the gate issue. It then requires the verified
certificate's `buildSignerURI` to identify that workflow at `refs/heads/main`,
its `buildSignerDigest` to equal the checked commit, and its `runInvocationURI`
extension (the field `gh attestation verify --format json` emits) to match
`GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`. Older `gh` versions nest those
three fields under `certificate.extensions`; newer ones (such as 2.89) put them
directly on `certificate`. Both shapes are read, and the same three values must
match. Tests pin a captured verify result of each shape.
Missing, forged, stale, wrong-workflow, wrong-ref, wrong-commit, and
wrong-attempt attestations fail closed. A legacy `.bundle-attestation.json` is
rejected rather than treated as provenance, required on `main` through
`--verify-attestation`. Outside main CI, `pnpm agent:check` selects
`agent-plugin:check` on affected plugin, skill, and
MCP inputs; on main CI the dedicated attestation-verification step covers the
plugin instead. The check hashes the built bundle and does not rebuild it, so
caller-controlled files and retired external-attestation switches cannot
substitute a different artifact.

Any CI signal outside GitHub Actions fails the bundle check. With no recognized
CI signal, build and check are explicit local-only paths that require
`HOBO_AGENT_PLUGIN_LOCAL_BUILD=1` and `HOBO_AGENT_PLUGIN_LOCAL_CHECK=1`; local
checks report that provenance is absent and cannot be reused as CI validation.
The build deletes a legacy local attestation before bundling so an old
bearer-token record cannot survive beside new output.

The build bundles `apps/cli/src/bin/hobo-mcp.ts` (esbuild resolves
through `@hobo/cli`), copies `apps/cli/fixtures/deploy` to
`fixtures/deploy` (the deploy providers read it relative to the bundle), and
leaves `typescript` and the native Bitwarden SDK resolvable from the
surrounding checkout rather than inlining them. Run the server with
`node bin/hobo-mcp.mjs` — the same stdio protocol as the repo-registered
launcher in `.mcp.json`.

`pnpm run agent-plugin:check` resolves the `mcp.json` entrypoint against the
plugin root, rejects a missing or undersized bundle in CI, and scans an
existing bundle for secret-shaped values without echoing them. Reserved
Node execution env keys (`NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED`,
`NODE_EXTRA_CA_CERTS`, `NODE_PATH`, and related injection keys) are rejected in
`mcp.json` server `env` maps.

The native `@bitwarden/sdk-napi` binding cannot be carried by a portable
bundle. Inside a HoBo checkout with installed dependencies it resolves
through the workspace; elsewhere, Bitwarden store operations report how to
make the package available, and every pure-JavaScript path (Infisical and
1Password ceremonies included) keeps working.

## Skills

`skills/hobo-setup` and `skills/hobo-deploy` are the portable copies of the
repo-local skills of the same names (`.agents/skills/` and `.claude/skills/`).
`pnpm run agent-plugin:check` fails if their name, description, or body drift
from the repo copies. It compares the recursive repo and plugin file sets in
both directions before comparing content (only `SKILL.md` may extend the
frontmatter), rejects missing local Markdown link targets, and scans every
shipped text file for secret-shaped values. Diagnostics identify the file and
failure without reproducing rejected path or
frontmatter values. Commands marked **repo-only** in those skills (the MCP
cold-start test, `eval:hand-off-transcript`) exist only inside a HoBo
checkout. The hand-off eval calls `auditHandOff` with
`DEFAULT_HAND_OFF_AUDIT_OPTIONS` from `@hobo/ci` (strict owner-form
defaults; no CLI flags that could spoof those options).

`skills/hobo-setup/references/agent-tooling.md` is an extract of the `hobo`
MCP-server section in `docs/development/agent-tooling.md`. The same gate fails when that
section changes without re-extracting the reference: docs links into
`.agents/skills/hobo-setup/` must be rewritten plugin-relative (for example
`../SKILL.md`), and the intentional **repo-only** markers plus the leading
`Source:` note are preserved.

## Hooks

HoBo ships no product hooks. Future client hooks land under
`apps/agent-plugin/<reverse-domain>/hooks/` per the Agent Plugins specification,
one directory per extension namespace, and stay out of the repository's own
hook configuration (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml` are
repo registration, not plugin surfaces).
