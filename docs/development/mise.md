---
type: Guide
title: "mise dev environment (HoBo)"
description: "How HoBo provisions pinned project tools (Node, pnpm, cue, turbo) with mise, and how cloud agents bootstrap them."
tags: [hobo, dev-env, mise]
---

# mise dev environment (HoBo)

HoBo provisions **project** tool versions from the repo-root [`mise.toml`](../../mise.toml) and [`mise.lock`](../../mise.lock). Personal shell, editor, and agent preferences live in the separate **[Hobo-Labs/dotfiles](https://github.com/Hobo-Labs/dotfiles)** repository. Cloud agents and devcontainers call [`scripts/dev/bootstrap.sh`](../../scripts/dev/bootstrap.sh), which installs mise, applies dotfiles, and runs `mise install --locked` with the user's global mise config set aside (`MISE_GLOBAL_CONFIG_FILE=/dev/null/mise.toml`). `--locked` keeps `mise.lock` as committed: without it, a local mise older or newer than the pinned one rewrites the lockfile on every setup. Setting the global config aside keeps personal tools from the dotfiles, which are not in `mise.lock`, out of the locked install.

The tool doctor checks all tracked CUE files with the pinned formatter. After a
CUE upgrade, run `git ls-files -z '*.cue' | xargs -0 cue fmt` using the pinned
version before running `pnpm run tools:doctor`.

## Why mise

mise replaces ad hoc **Corepack-only** Node/pnpm setup, **cue-lang/setup-cue**, curl/brew/cargo installers in [`scripts/agent/setup-tools.sh`](../../scripts/agent/setup-tools.sh), and any parallel version managers (asdf, nvm, volta). One manifest drives local shells, editors, CI (via [jdx/mise-action](https://github.com/jdx/mise-action)), devcontainers, and Cursor Cloud images. **pnpm** remains the JavaScript dependency manager; mise only installs the `pnpm` CLI version pinned in `packageManager`.

## `mise.toml` in this repo

| Section | HoBo usage |
| --- | --- |
| `[tools]` | `node@24`, `pnpm@10.33.4` (matches `package.json#packageManager`), `cue@0.18.0` (schema lane), `go@1.26.11` (CUE validator generation), `shellcheck@0.10.0` (shell lint via `mise exec`), `turbo@2.11.10` (matches root devDependency), `betterleaks@1.10.1` (secret scan: pre-commit staged changes and the CI history scan; the gitleaks successor, same flags and config format), `syft@1.56.0` (release OCI CycloneDX SBOM generation for artifact attestations), `z3@4.15.4` (state-machine proofs; the `github:Z3Prover/z3` backend unpacks the `z3_solver` wheel with `format = "zip"` because the release zip needs glibc 2.38; `mise.lock` keeps its per-platform `[[tools.z3]]` entries in the order `mise install` writes them, sorted by `asset_pattern`, so an install leaves the tree clean for `agent-plugin:build`), `nats-server@2.15.3` (the fleet NATS integration tests' JetStream server; the runner image probes it in both build paths). **`dotnet@10.0.100`** for Nerdbank.GitVersioning lives in `deploy/release/mise.toml` only (not the CI runner image). Python is not pinned: no test, proof or mutation runner needs it, so the runner image skips its 34.7 MB download and 107.6 MB install. |
| `[env]` | Optional project env vars (keep secrets out; use `mise env` + `.env` locally). |
| `[tasks]` | Thin wrappers around existing `pnpm` / Turbo scripts so `mise run build` matches `pnpm run build`. |
| `[settings]` | `experimental = true` only when needed; prefer stable flags. |

Commit **both** `mise.toml` and `mise.lock`. CI, agent setup and the pre-commit `lint:shell:changed` check run `mise install --locked`, which never rewrites `mise.lock`; only `mise lock` regenerates it.

## Lockfile (`mise.lock`)

`mise lock` records per-platform checksums and download URLs for each pinned tool (lockfile version 3 in current mise). Properties:

- **Reproducibility** — same bytes on Linux/macOS/Windows CI and devcontainers.
- **Reviewability** — version bumps show up as lockfile diffs alongside `mise.toml`.
- **Flaky networks** — installing mise itself (`scripts/lib/mise-path.sh`, used by `scripts/dev/bootstrap.sh` and the hosted-runner preflight) retries the whole install up to `MISE_INSTALL_ATTEMPTS` times (default 4) with doubling back-off from `MISE_INSTALL_RETRY_DELAY` seconds (default 2). The mise installer downloads the release and its checksum without retries of its own, so one reset connection used to fail a CI job.
- **Flaky lockfile probes** — `mise install` sends a HEAD request to each lockfile URL before downloading, and GitHub release hosts sometimes answer it with a non-2xx status while the download itself succeeds (failing `cue` or `nats-server`). `mise_install_tools_with_retry` in `scripts/lib/mise-path.sh`, used by `scripts/dev/bootstrap.sh` and the hosted-runner preflight, retries the tool install up to `MISE_TOOLS_INSTALL_ATTEMPTS` times (default 3) with doubling back-off from `MISE_TOOLS_INSTALL_RETRY_DELAY` seconds (default 5); tools that already installed are kept. Fleet and Agent37 runners install missing tools through `syncMissingMiseTools` in `scripts/lib/ci-runner-contract.mts`, which retries `mise install --locked` up to `MISE_TOOL_INSTALL_ATTEMPTS` (3) times.
- **Offline / airgap** — after one online `mise install`, tools live under `~/.local/share/mise` (or `MISE_DATA_DIR`). With no network, mise uses the cache; pre-seed the cache or vendor tarballs for fully offline lanes. Lockfile URLs are still required for cold installs.
- **Regenerate** — after editing `[tools]`, run `mise lock` and commit.
- **Self-hosted job tools** — the self-hosted job-tool step in `.github/actions/ci-runner-preflight/action.yml` also retries `mise install --locked` three times and authenticates release downloads with the job's own token, because an unauthenticated release download can return a body whose checksum does not match the lockfile.

## Backends (how tools resolve)

mise picks a backend per tool name:

| Backend | Examples in HoBo |
| --- | --- |
| **aqua** | `cue` → `cue-lang/cue` releases |
| **node** (core) | `node`, `pnpm` |
| **ubi** / **github** | CLIs distributed as single binaries (dotfiles repo pins `tgrep`, `rtk`, etc.) |
| **npm** / **cargo** / **go** | Available for agent tools; prefer aqua/ubi when a release asset exists |

HoBo root keeps the **minimal** set required to build and run gates. Optional agent binaries move to dotfiles’ `mise.toml`.

## Trust model

mise refuses to run untrusted config:

- **`mise trust`** — marks a `mise.toml` path as trusted (per user).
- **`MISE_TRUSTED_CONFIG_PATHS`** — colon-separated allowlist (CI/devcontainer).
- **`mise settings set trusted_config_paths`** — persistent trust.

HoBo CI sets trust via mise-action (`install: true` trusts the checkout). The fleet image bakes `/etc/mise/config.toml` from whichever commit last built it, so `build.sh`, the `dev-env-smoke` mise job and every job that runs `ci-runner-preflight` (which exports it to the rest of the job) set `MISE_IGNORED_CONFIG_PATHS=/etc/mise/config.toml`, so the checkout's pins rule; otherwise a PR that swaps a tool fails `mise install --locked` with `<tool> is not in the lockfile`. Devcontainers run `mise trust -a` or trust the workspace file in `scripts/dev/bootstrap.sh`.

Nerdbank.GitVersioning's `dotnet` pin stays in [`deploy/release/mise.toml`](../../deploy/release/mise.toml). [`scripts/lib/nbgv-toolchain.mts`](../../scripts/lib/nbgv-toolchain.mts) installs that tool with `mise -C deploy/release install --locked dotnet` and sets `MISE_IGNORED_CONFIG_PATHS` to the absolute path of the repo-root `mise.toml`, appending any value already set (including preflight's `/etc/mise/config.toml`). `mise -C deploy/release` otherwise walks up to the root config, and `mise install` then pulls `betterleaks`, `syft`, and `z3`. The versioning helper runs the installed `nerdbank-gitversioning` CLI with the parent job's Node executable by absolute path inside `mise exec`, so it continues to work when mise removes its Node directory from `PATH`.

## `mise activate` vs shims

| Mode | When |
| --- | --- |
| **`eval "$(mise activate bash\|zsh\|fish)"`** | Interactive shells and devcontainer `postCreateCommand`; PATH and env update when `cd` changes. |
| **Shims** (`~/.local/share/mise/shims`) | Editors, hooks, and scripts that do not load shell rc files. |
| **`mise exec -- …`** | One-shot commands (CI steps, `mise run` tasks). |

HoBo uses **activate** in bootstrap scripts and **mise exec** in CI workflows for explicit, log-friendly steps.

## Caching

- **Tool cache** — `MISE_DATA_DIR` / `~/.local/share/mise` stores extracted installs; safe to mount in devcontainer features.
- **mise-action `cache: true`** — restores GitHub Actions cache for mise data keyed by lockfile hash.
- **Turbo / pnpm** — unchanged; still use Turbo remote cache and `actions/cache` or [`.github/actions/turbo-cache`](../../.github/actions/turbo-cache) where enabled.

## CI (GitHub Actions)

Use the SHA-pinned action (update the pin when bumping):

```yaml
- uses: jdx/mise-action@8008c3f4db491fde6fd6d72dc97fbdb752dac949
  with:
    install: true
    cache: true
    experimental: false
```

Then run `pnpm run install:check` and Turbo tasks. **Remove** redundant `actions/setup-node`, `actions/setup-python`, `corepack enable`, and `cue-lang/setup-cue` when those tools are in `mise.toml`. State-machine verification names `z3` in its lane `tools`, so preflight installs it with `mise install --locked` (cached in the runner image and mise installs) and the lane resolves it with `mise which z3`; `ci-runner-preflight` installs no Python.

## Devcontainer

- **Image** — install mise via `https://mise.run` in [`.devcontainer/Dockerfile`](../../.devcontainer/Dockerfile) (or the [devcontainers-extra mise feature](https://github.com/devcontainers-extra/features/tree/main/src/mise)).
- **postCreate** — [`scripts/dev/bootstrap.sh`](../../scripts/dev/bootstrap.sh) then `pnpm install` and agent common layer.
- **Dotfiles** — point `dotfiles.repository` at `Hobo-Labs/dotfiles` when published, or rely on `scripts/dev/bootstrap.sh` cloning the seed URL.

## Cursor Cloud / Codex / Claude remote

Agents without a custom Dockerfile run:

```bash
bash scripts/dev/bootstrap.sh
pnpm run install:check
```

Documented in [AGENTS.md](../../AGENTS.md) and [CLAUDE.md](../../CLAUDE.md). No sudo required; mise installs to `~/.local/bin` by default. Set `MISE_INSTALL_PATH` to an absolute executable path to install or find mise elsewhere. Bootstrap prefers that exact executable, even if its filename differs from `mise`, and adds its parent directory to `PATH`.

The bootstrap and retry tests use local installer fixtures and a temporary home.
They start each `bash` with `--noprofile --norc` and an explicit environment.
Node gives a child a socket for standard input, so bash otherwise reads the
system `bash.bashrc` and adds the host's `PATH` entries.
The [development bootstrap verification skill](../../.agents/skills/verify-dev-bootstrap/VERIFY.md)
models executable selection and bounded installer retries. A failed installer
can leave a file at its destination; inspect or remove it before retrying.

The SDK packaging integration test uses a temporary npm cache, so it does not
need write access to the invoking user's npm cache.

## Hermetic CI runner (`mise oci`)

Self-hosted **`runs-on: hobo`** jobs use a container built from this repo’s **`mise.toml` / `mise.lock`**, not workflow tool installers:

- **Base image only in Docker** — [`packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile): digest-pinned Debian, [`system-packages.txt`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt), Docker CLI, UID **1000**, pinned GitHub Actions runner bundle.
- **Tool layers** — `[oci]` in [`mise.toml`](../../mise.toml); build with **`MISE_EXPERIMENTAL=1`** and pinned mise ([`mise-version.txt`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt)) on **native Linux** (arm64 or x64, no cross-build).
- **Operator command** — `bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh` (see [`packages/internal/ci/core/RUNNER-QUEUE.md`](../../packages/internal/ci/core/RUNNER-QUEUE.md)).

Preflight: `node --no-warnings scripts/ci/runner-preflight.mts` (Node 24 native TS; no `pnpm install` / tsx required before CI steps). Runner contract probes invoke every tool with `mise exec -- <tool> …` from the repo root rather than executing mise shims directly; `cue`, `go`, `betterleaks` and `syft` answer `version` instead of `--version`. `build.sh` also verifies `mise exec -- shellcheck --version` before the OCI build. Release sparse checkouts include `.mise/locks` so backend sidecars such as turbo's aube lock remain available. After `mise.lock` changes, rebuild `hobo-ci-worker:local` on the box so the OCI layer ships new tools. Fallback monolithic Dockerfile: [`packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md).

## Cursor Cloud bot babysit bootstrap

When `/cursor/stores/bot/t3-babysit` is a directory, [`.cursor/install.sh`](../../.cursor/install.sh) requires `bootstrap.sh` to be executable and runs it with `--install-only` after `pnpm run install:check`. That restores Grok/Muse/OpenCode auth, T3 babysit scripts, and (when present) `~/.cursor/sdk/auth.json` for the **grok-build** provider without starting the babysit daemon. During image install, when that directory is not mounted, the script skips babysit bootstrap and seeds the T3 0.1.15 runtime from the prefetched `~/vendor-cache` tarball. See [agent tooling](agent-tooling.md#cursor-cloud-t3-code-bootstrap).

## Tasks vs package.json scripts

`[tasks]` in `mise.toml` delegate to existing npm scripts so muscle memory stays (`pnpm run test:unit`). Prefer adding behavior once in `package.json` and wrapping with `mise run` for discoverability (`mise tasks`).

## Related commands

```bash
mise install          # install tools from mise.toml + lockfile
mise doctor           # verify activate + data dir
mise run build        # run a defined task
mise exec node@24 -- node -v
bash scripts/dev/bootstrap.sh
```

## References

- [mise documentation](https://mise.jdx.dev/)
- [mise lockfile](https://mise.jdx.dev/dev-tools/mise-lock.html)
- [mise-action](https://github.com/jdx/mise-action)
- [mise bootstrap / dotfiles](https://mise.jdx.dev/mise/bootstrap.html)

CI smoke: `.github/workflows/dev-env-smoke.yml` runs on `hobo` runners (docker-out-of-docker), so its clean-container job checks out submodules and tar-streams the checkout into `node:24-bookworm` instead of bind-mounting it. It runs `ci-runner-preflight` first, so a host whose docker data root is low on space is pruned before the container's install fills it. The preflight's `actions/cache` pin is listed for this workflow in `.github/workflows/actions.lock`.
