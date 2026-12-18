---
type: Reference
title: "Package Namespace Map"
description: "This note is the canonical import-ownership map for HoBo TypeScript packages. It"
tags: [hobo, reference]
---

# Package Namespace Map

This note is the canonical import-ownership map for HoBo TypeScript packages. It
backs ADR-0087 and gives docs, generators, and boundary lint one table to check.

## Directory Layout

The four library workspaces use their public `@hobo-labs` names. Each import
maps to an `index.ts` under the same path in `packages/`. For example,
[`sdk/adapters/hono`](../../packages/sdk/adapters/hono/index.ts) wraps the
internal `@hobo/bindles-hono` implementation. The release build reads each
workspace's `exports` and bundles private dependencies. The workspaces stay
private to prevent direct publication from a checkout.

- [SDK](../../packages/sdk/) contains application primitives, adapters, runtime contracts, AI and testing.
- [Platform SDK](../../packages/platform-sdk/) contains providers, provisioning, runtimes and platform tests.
- [Core](../../packages/core/) exposes shared contracts and utilities.
- [Engine](../../packages/engine/) exposes policy, matching and pricing.

- `apps/<name>` holds the deployable applications and is named `@hobo/<name>`.
- `packages/internal/core/<name>` holds the shared platform substrate and is named
  `@hobo/<name>`.
- `packages/internal/<family>/core` is the core library of a family and is named
  `@hobo/<family>-core`.
- `packages/internal/<family>/<member>` holds every other library and is named
  `@hobo/<family>-<member>`.
- `packages/internal/providers/<kind>/<name>` holds every vendor or engine
  integration and is named `@hobo/<kind>-<name>`; the kind is what the
  provider implements (`cloud`, `data`, `secrets`, `runners`, `agents`, …).
- `tools/<name>` holds internal workspace tooling that is never published and
  is named `@hobo/<name>`.

The table below gives the exact workspace names. For example, the kernel is
`@hobo/core`, and the connectivity bundle kept `@hobo/fleet-connectivity` when
its implementation moved into the provider tree. The `hobo` command is the
`bin` of `@hobo/cli`.

[MCP](../../apps/mcp/) owns startup, the handshake and the server.
The [CLI launcher](../../apps/cli/src/bin/hobo-mcp.ts) supplies the CLI
implementation at startup so the two apps can share commands without a
circular dependency.

## Public npm packages

HoBo builds granular workspaces and combines them at release time. A package
such as `@hobo/bindles-hono` stays internal. Consumers import the corresponding
subpath from one of these nine packages.

| Package | Use it for |
| --- | --- |
| `@hobo-labs/sdk` | Define a Bindle. Use `/primitives` for Camp, Yard, Junction and Station declarations, `/runtime` for application contracts, and `/adapters/hono`, `/adapters/react`, `/adapters/wasp` or `/adapters/convex` to connect a framework. |
| `@hobo-labs/platform-sdk` | Initialize Stations and configure infrastructure. Choose `/providers/aws`, `/providers/cloudflare` or another provider, then an execution runtime under `/runtimes`. |
| `@hobo-labs/core` | Share provider-independent contracts and utilities. |
| `@hobo-labs/engine` | Evaluate policy through `/policy/cedar` or `/policy/opa`, match offers and read `/pricing`. |
| `@hobo-labs/cli` | Run the `hobo` command. |
| `@hobo-labs/mcp` | Start the `hobo-mcp` server. |
| `@hobo-labs/ci` | Run `hobo-ci`. |
| `@hobo-labs/cd` | Run `hobo-cd`. |
| `@hobo-labs/relay` | Host the CI relay. |

The SDK includes `/ai`, `/ai/agents`, `/ai/codegen`, `/ai/evals` and
`/ai/optimization`. Use `sdk/testing` for applications and
`platform-sdk/testing` for platform conformance. React rendering requires
React and React DOM 19. Install the optional peers for the integrations you use. Training with AgentV needs `@agentv/core`, test helpers that integrate with Vitest use `vitest`, and Pulumi provisioning uses `@pulumi/pulumi`.

After publication, run `npx @hobo-labs/cli@alpha --help` for the CLI.
Avoid `npx hobo`. It resolves an unrelated package. For a checkout, follow
the [repository instructions](../../README.md).

[Export definitions](../../scripts/release/distributions.mts) · [Public names](../../deploy/release/npm-scope-map.json)

## Workspace packages

| Directory | Members (`@hobo` package) |
|---|---|
| `packages/internal/cd/` | `core` (`@hobo/cd-core`), `resolver-components` (`@hobo/cd-resolver-components`) |
| `packages/internal/ci/` | `agent` (`@hobo/ci-agent-core`), `core` (`@hobo/ci-core`) |
| `packages/internal/core/` | `bindles` (`@hobo/bindles`), `camps` (`@hobo/camps`), `claims` (`@hobo/claims`), `commands` (`@hobo/commands`), `contracts` (`@hobo/contracts`), `control-plane` (`@hobo/control-plane`), `junctions` (`@hobo/junctions`), `kernel` (`@hobo/core`), `management` (`@hobo/management`), `patterns` (`@hobo/patterns`), `policy` (`@hobo/policy`), `redaction` (`@hobo/redaction`), `registry` (`@hobo/registry`), `sdk` (`@hobo/sdk`), `stations` (`@hobo/stations`), `trails` (`@hobo/trails`), `yards` (`@hobo/yards`) |
| `packages/internal/data/` | `core` (`@hobo/data-core`), `cqrs` (`@hobo/data-cqrs`), `events` (`@hobo/data-events`), `eventstore-postgres` (`@hobo/data-eventstore-postgres`), `eventstore-sqlite` (`@hobo/data-eventstore-sqlite`), `kv` (`@hobo/data-kv`), `mongodb` (`@hobo/data-mongodb`), `postgres` (`@hobo/data-postgres`), `sqlite` (`@hobo/data-sqlite`) |
| `packages/internal/economics/` | `backend-routing` (`@hobo/economics-backend-routing`), `broker` (`@hobo/economics-broker`), `dispatcher` (`@hobo/economics-dispatcher`), `pricing` (`@hobo/economics-pricing`) |
| `packages/internal/fleet/` | `agent` (`@hobo/fleet-agent`), `authority` (`@hobo/fleet-authority`), `core` (`@hobo/fleet-core`), `nats` (`@hobo/fleet-nats`), `network` (`@hobo/fleet-network`), `p2p` (`@hobo/fleet-p2p`) |
| `packages/internal/identity/` | `auth-adapter-contract` (`@hobo/identity-auth-adapter-contract`), `auth-md` (`@hobo/identity-auth-md`), `core` (`@hobo/identity-core`), `secret-store-claim` (`@hobo/identity-secret-store-claim`) |
| `packages/internal/manifest/` | `bindings` (`@hobo/manifest-bindings`), `capability` (`@hobo/manifest-capability`), `declaration` (`@hobo/manifest-declaration`), `matrix` (`@hobo/manifest-matrix`), `plan` (`@hobo/manifest-plan`), `profiles` (`@hobo/manifest-profiles`), `provider` (`@hobo/manifest-provider`), `recipes` (`@hobo/manifest-recipes`), `request` (`@hobo/manifest-request`), `trust` (`@hobo/manifest-trust`) |
| `packages/internal/observability/` | `replay` (`@hobo/observability-replay`), `status-page` (`@hobo/observability-status-page`) |
| `packages/internal/runtime/` | `browser` (`@hobo/runtime-browser`), `cloud-native` (`@hobo/runtime-cloud-native`), `componentize` (`@hobo/runtime-componentize`), `core` (`@hobo/runtime-core`), `local` (`@hobo/runtime-local`), `oci` (`@hobo/runtime-oci`), `wasm` (`@hobo/runtime-wasm`), `wit` (`@hobo/runtime-wit`) |
| `packages/internal/testing/` | `conformance` (`@hobo/testing-conformance`), `contract-harness` (`@hobo/testing-contract-harness`), `core` (`@hobo/testing-core`) |
| `packages/internal/training/` | `core` (`@hobo/training-core`), `evals` (`@hobo/training-evals`), `pipeline` (`@hobo/training-pipeline`) |
| `packages/internal/ui/` | `connect` (`@hobo/ui-connect`), `control-api` (`@hobo/ui-control-api`) |
| `packages/internal/providers/agents/` | `acp` (`@hobo/agents-acp`), `claude` (`@hobo/agents-claude`), `codex` (`@hobo/agents-codex`), `copilot` (`@hobo/agents-copilot`), `cursor` (`@hobo/agents-cursor`), `firecrawl` (`@hobo/agents-firecrawl`), `gemini` (`@hobo/agents-gemini`), `grok` (`@hobo/agents-grok`), `swe-shared` (`@hobo/agents-swe-shared`) |
| `packages/internal/providers/bindles/` | `convex` (`@hobo/bindles-convex`), `hono` (`@hobo/bindles-hono`), `react` (`@hobo/bindles-react`), `wasp` (`@hobo/bindles-wasp`) |
| `packages/internal/providers/cd/` | `argocd` (`@hobo/cd-argocd`), `gitops` (`@hobo/cd-gitops`), `kube-fleet` (`@hobo/cd-kube-fleet`), `npm-signer` (`@hobo/cd-npm-signer`), `package-registries` (`@hobo/cd-package-registries`), `release` (`@hobo/cd-release`), `s3` (`@hobo/cd-s3`), `sources` (`@hobo/cd-source-adapters`), `vercel` (`@hobo/cd-vercel`) |
| `packages/internal/providers/ci/` | `ado` (`@hobo/ci-ado`), `cf` (`@hobo/ci-cf`), `dagger` (`@hobo/ci-dagger`), `gh-actions` (`@hobo/ci-gh-actions`), `queue-agent` (`@hobo/ci-agent`), `runner-catalog` (`@hobo/ci-runner-catalog`) |
| `packages/internal/providers/cloud/` | `aws` (`@hobo/cloud-aws`), `aws-sigv4` (`@hobo/aws-sigv4`), `aws-yard` (`@hobo/yard-aws`), `azure` (`@hobo/cloud-azure`), `browser-wasm` (`@hobo/cloud-browser-wasm`), `catalog` (`@hobo/cloud-catalog`), `cloudflare` (`@hobo/cloud-cloudflare`), `cloudflare-yard` (`@hobo/yard-cloudflare`), `config` (`@hobo/cloud-config`), `defaults` (`@hobo/cloud-defaults`), `digitalocean` (`@hobo/cloud-digitalocean`), `flux` (`@hobo/cloud-flux`), `gcp` (`@hobo/cloud-gcp`), `github` (`@hobo/cloud-github`), `hetzner` (`@hobo/cloud-hetzner`), `hostinger` (`@hobo/cloud-hostinger`), `kafka` (`@hobo/cloud-kafka`), `kubernetes` (`@hobo/cloud-kubernetes`), `lakebed` (`@hobo/cloud-lakebed`), `local` (`@hobo/cloud-local`), `netlify` (`@hobo/cloud-netlify`), `npm` (`@hobo/cloud-npm`), `oci-registry` (`@hobo/cloud-oci-registry`), `railway` (`@hobo/cloud-railway`), `ttl-sh` (`@hobo/cloud-ttl-sh`), `vercel` (`@hobo/cloud-vercel`), `vercel-yard` (`@hobo/yard-vercel`), `webernetes` (`@hobo/cloud-webernetes`) |
| `packages/internal/providers/data/` | `convex` (`@hobo/data-convex`), `drizzle` (`@hobo/data-drizzle`), `neon` (`@hobo/data-neon`), `node-sqlite` (`@hobo/data-node-sqlite`), `object-r2` (`@hobo/data-object-r2`), `planetscale` (`@hobo/data-planetscale`), `prisma-postgres` (`@hobo/data-prisma-postgres`), `turso` (`@hobo/data-turso`), `upstash` (`@hobo/data-upstash`), `vercel-blob` (`@hobo/data-vercel-blob`), `wasm-sqlite` (`@hobo/data-wasm-sqlite`) |
| `packages/internal/providers/iac/` | `alchemy` (`@hobo/iac-alchemy`), `alchemy-contracts` (`@hobo/iac-alchemy-contracts`), `alchemy-rivet` (`@hobo/iac-alchemy-rivet`), `crossplane` (`@hobo/iac-crossplane`), `pulumi` (`@hobo/iac-pulumi`), `terraform` (`@hobo/iac-terraform`) |
| `packages/internal/providers/identity/` | `better-auth` (`@hobo/identity-better-auth`), `better-auth-contract` (`@hobo/identity-better-auth-contract`), `fleet-signin` (`@hobo/fleet-signin`) |
| `packages/internal/providers/packs/` | `better-auth` (`@hobo/packs-better-auth`), `framework` (`@hobo/packs-framework`), `postgres-oci` (`@hobo/packs-postgres-oci`), `valkey-oci` (`@hobo/packs-valkey-oci`) |
| `packages/internal/providers/policy/` | `cedar` (`@hobo/policy-cedar`), `opa` (`@hobo/policy-opa`) |
| `packages/internal/providers/runners/` | `agent37` (`@hobo/runners-agent37`), `blacksmith` (`@hobo/runners-blacksmith`), `boat` (`@hobo/runners-boat`), `depot` (`@hobo/runners-depot`), `github` (`@hobo/runners-github`) |
| `packages/internal/providers/runtime/` | `celld` (`@hobo/runtime-celld`), `connectivity` (`@hobo/fleet-connectivity`), `dapr` (`@hobo/runtime-dapr`), `effect-cluster` (`@hobo/runtime-effect-cluster`), `rivet` (`@hobo/runtime-rivet`) |
| `packages/internal/providers/secrets/` | `1password` (`@hobo/secrets-1password`), `bitwarden` (`@hobo/secrets-bitwarden`), `camp` (`@hobo/secrets-camp`), `claim-adapters` (`@hobo/secrets-claim-adapters`), `doppler` (`@hobo/secrets-doppler`), `infisical` (`@hobo/secrets-infisical`), `locators` (`@hobo/secrets-locators`), `openbao` (`@hobo/secrets-openbao`), `opensesame` (`@hobo/secrets-opensesame`) |
| `packages/internal/providers/training/` | `agentv` (`@hobo/training-agentv`), `ax` (`@hobo/training-ax`) |
| `apps/` | `cd` (`@hobo/cd`), `ci` (`@hobo/ci`), `cli` (`@hobo/cli`), `mcp` (`@hobo/mcp`), `relay` (`@hobo/relay`) |
| `tools/` | `agent-skills` (`@hobo/agent-skills`), `ci-guard` (`@hobo/ci-guard`), `fuzz` (`@hobo/fuzz`), `manifest-round-trip` (`@hobo/manifest-round-trip`), `redaction-test-harness` (`@hobo/redaction-test-harness`), `schema-tools` (`@hobo/schema-tools`), `stage-gate` (`@hobo/stage-gate`) |

## Namespace Rules

- `hobo:sdk` is the WIT package contract. It is not the same thing as npm
  `@hobo/sdk`.
- `@hobo/bindles` is the app authoring idiom layer. It owns the explicit
  `bindle(name, builderFn)` closure builder, resource catalog builder methods,
  app config references, connector helpers, and fluent bindle composition.
- `@hobo/runtime-core` is the app runtime authoring layer. It owns workflow, step,
  handler, actor, hook, training, and runtime error primitives.
- `@hobo/data-cqrs` owns CQRS read/write model helpers. `@hobo/data-events` owns messaging
  and choreography helpers.
- `@hobo/camps` declares Camps. `@hobo/iac-alchemy/yard` configures provider Yards and `@hobo/stations/yard` registers them in Stations. `@hobo/junctions` federates configured Yards. `@hobo/yards/catalog` reads inventory.
  They stay separate from `@hobo/bindles` so topology placement is visible in
  imports.
- `@hobo/sdk` is the operator and self-host SDK. It owns provider/resource
  implementation contracts, policy packs, runbooks, dispatchers, generated
  provider helpers, and chaos tooling. App authors should
  not import application resources from `@hobo/sdk`.
- `@hobo/core` is the shared type substrate for generated bindings and package
  internals. It does not expose app authoring factories.

## Canonical Import Table

| Symbol or family | Package | Importer | Boundary rationale |
|---|---|---|---|
| `bindle(name, builderFn)`, `.allow`, `.with` | `@hobo/bindles` | app authors | App manifest assembly belongs with the resource idiom layer; app-host behavior belongs to imported app/framework code. |
| `sessionReplay({ enabled?, sampleRate? })` | `@hobo/bindles` | app authors | Session Replay platform annotation for every **App Kit** (default-on at construction; opt out with `enabled: false`). Runtime wrap/inject lives in `@hobo/observability-replay`. |
| closure builder methods (`b.api()`, `b.web()`, `b.kv()`, `b.bucket()`, `b.queue()`, `b.topic()`, `b.secret()`, `b.data()`, `b.service()`) | `@hobo/bindles` | app authors | Explicit Bindle v1 resource methods stay inside the closure builder and do not take resource name arguments. Names come from the record keys the builder returns. |
| standalone IfC resource factories (`api`, `kv`, `bucket`, `queue`, `topic`, `secret`, `data`, `schedule`, `websocket`, `job`, `web`, `service`, `flag`, `auth`, `crypto`, `notify`, `guardrail`, `ui`, `experiment`) | `@hobo/bindles` | app authors | Plan 21 catalog (19 factories); frozen in `packages/internal/core/bindles/contracts/bindles-public-api.snapshot.json`. `search` is not a factory (ADR-0034). Golden evals are an always-on same-Camp sidecar (default suite plus optional project / trainable overlays), not a factory. Legacy names such as `database`, `objectStore`, `rollout`, `slo`, and `trainable` are not part of this catalog. |
| `connector` | `@hobo/bindles` | app authors | Connector binding is an app-level external dependency declaration, not operator topology. |
| `config`, `secretRef`, `env`, `fromBinding` | `@hobo/bindles` | app authors | Config references are app authoring values that resolve through bindles. |
| `secret` | `@hobo/bindles` | app authors | Managed secret resources are catalog resources; `secretRef` is the config-value reference. |
| `workflow`, `step`, `handler`, `cron`, `sleep`, `actor`, `start`, `createHook`, `training`, `from`, runtime errors | `@hobo/runtime-core` | app authors | Runtime control flow is separate from resource declaration. |
| `command`, `view`, `projection`, `repo` | `@hobo/data-cqrs` | app authors | CQRS helpers are data-plane authoring, not runtime control flow. |
| `emit`, `subscribe` | `@hobo/core` | app authors | Appending to and subscribing over the core `EventStore` port is part of the event-log kernel. |
| `saga` | `@hobo/data-events` | app authors | Choreography stays in the events namespace. |
| `camp` | `@hobo/camps` | platform authors and app/platform topology docs | Camp placement is topology, not an app resource catalog primitive. |
| `configureYard` | `@hobo/iac-alchemy/yard` | provider authors | Implement primitives with Alchemy resources and supply their provider Layer. |
| `defineStation` | `@hobo/stations/yard` | platform authors | Register the imported Yards eligible to serve the application. |
| `junction` | `@hobo/junctions` | platform authors | Junction routing stays explicit at topology edges. |
| Session Replay (tracker, privacy, dual fixtures, player, retention) | `@hobo/observability-replay` | app authors + platform + agents | Privacy-first session reconstruction on every **App Kit** by default; composed over Stations/Junctions/Trails/Harness; not control-plane event-log replay. |
| App Kit taxonomy (`APP_KIT_KINDS`, `isAppKitKind`, …) | `@hobo/bindles` | app authors + platform | Bindle-declared application surfaces (api/web/service/ui/websocket/job/wasm-component). Prefer **Kit** over "membrane type" at authoring; WIT membrane stays `@hobo/runtime-wit` / ADR-0069. |
| Trails (continuous migration recipes, can-trail, history, dual fixtures) | `@hobo/trails` | app authors + platform | App-owned versioned Trails compose platform `identity.continuous` (hands-off). Continuous identity itself remains Matching/policy-driven with zero Trail authoring. |
| `defineResource`, `dispatcher`, `runner`, `runbook`, `generateProvider` | `@hobo/sdk` | provider authors and self-host operators | Provider/runtime implementation hooks are not app authoring factories. `dispatcher()` here is the operator **authoring factory** over the `@hobo/economics-dispatcher` engine. |
| Dispatch decision engine (`dispatch.Decided`/`dispatch.Reservation*`, registry, reservation ledger, replay) | `@hobo/economics-dispatcher` | control plane + stations + broker | ADR-0071 credit/budget-aware deterministic selection — a pure function of (registry, `CreditLedgerView@seq`, request); promoted from the maximize-credits proof. |
| CI allocation routing, portable pipelines, durable reservations | `@hobo/ci-core` | CI relay operators + backend authors | Reuses `@hobo/economics-dispatcher`; Worker-safe execution contract is `@hobo/ci-core/execution`, Node ledger and scheduler are explicit subpaths. |
| Actions relay and bound command execution; Azure Pipelines self-hosted config; Dagger and Cloudflare CI executors | `@hobo/ci-gh-actions`, `@hobo/ci-ado`, `@hobo/ci-dagger`, `@hobo/ci-cf` | CI integrations + tests | Interchangeable implementations of the portable CI execution contract; GitHub workflow routing uses the Actions relay, one core in `@hobo/ci-gh-actions` whose hosts (its own Node service, `@hobo/relay`, the box worker daemon) add only a store, a scheduler and runner backends. |
| Optional relay agent: deterministic merge-queue planning and model-backed conflict resolution (`createCiAgent`, `createRelayAgent`, `parseAgentConfig`) | `@hobo/ci-agent` | CI relay operators | Off unless `.hobo/ci.json` has an `agent` block; `hobo ci serve` then starts it beside the Node relay, and it also runs as a process of its own beside the box worker or a relay on Vercel. Composes the relay as a second worker; `@hobo/ci-gh-actions` only schedules it and does not depend on it. Models via the Vercel AI SDK; never merges, and publishes only to the pull request branch or a `hobo-agent/` branch. Recorded resolutions and an optional structured merge (mergiraf) come before any model. |
| Continuous delivery: Freight, sources and ingest, artifacts and provenance, Sets/Deltas, pipelines and windows, promotion, reconcilers and the delivery feed, verification, rollout, inventory, Placement, fan-out, failover, posture, authorization, telemetry, composition (one subpath each) | `@hobo/cd-core` | Station/Yard operators, `@hobo/cli` composition root, agents (`hobo deploy agent run`) | Layer-3 sibling of `@hobo/ci-core`. Composes Matching (`@hobo/control-plane`), Gatekeeper (`@hobo/contracts`), `OpenDeliveryEngine` and SVIDs (`@hobo/identity-core`), provenance parsing (`@hobo/registry`) and Rails (`@hobo/stations`); imports no provider, IaC, runtime, CI, broker or CLI package (I11). Design: continuous-delivery.md. |
| GitOps publisher (Argo CD `Application`, Flux `Kustomization` committed through a Git host HTTP API) | `@hobo/cd-gitops` | CD operators | A `publisher`-mode realizer: convergence is known only from the engine's observed status. Replaces the broker's deprecated `argo` engine and `destination_namespace` (D14). |
| Kubernetes fleet transport and inventory (ClusterProfile import, OCM ManifestWork realizer, Karmada single-member realizer) | `@hobo/cd-kube-fleet` | operators with an existing Kubernetes fleet | Transport and inventory only (D26): never ManifestWorkReplicaSet, OCM Placement, or the Karmada scheduler, failover or overrides. Speaks the Kubernetes API over `HttpTransport` with no client library. |
| npm package-version realizer (`npmResolverRegistry`, npmjs / GitHub Packages / Verdaccio) | `@hobo/cloud-npm` | CD operators, via the `@hobo/cli` hosting catalog | HoBo.CD realizer (ADR-0182: D6, I14) on the core `ResourceResolver` port; versions are immutable, promotion is a dist-tag move. See [live-provider-matrix](./live-provider-matrix.md). |
| OCI distribution registry realizer (`ociRegistryResolverRegistry`: GHCR, Docker Hub, ECR, Artifact Registry, Harbor, Zot) | `@hobo/cloud-oci-registry` | CD operators, via the `@hobo/cli` hosting catalog | HoBo.CD realizer (D6/I14); mirrors keep digests (D22), no SDK. See [live-provider-matrix](./live-provider-matrix.md). |
| GitHub Pages site realizer (`githubResolverRegistry`) | `@hobo/cloud-github` | CD operators, via the `@hobo/cli` hosting catalog | HoBo.CD realizer (D6/I14) over the GitHub REST API; not the CI runner (`@hobo/runners-github`). See [live-provider-matrix](./live-provider-matrix.md). |
| Out-of-tree `hobo:resolver@0.1.0` WASM resolver components | `@hobo/cd-resolver-components` | resolver authors + Yard operators | Plugs signed components into the existing `ResourceResolver` seam (D6); host-mediated `wasi:http` under a declared allowlist, host-side credential injection, fuel/memory/time limits. Authoring guide: [resolver-component-authoring.md](./resolver-component-authoring.md). |
| Multi-node fenced EventStore on PostgreSQL 16+ | `@hobo/data-eventstore-postgres` | runtime adapters, `hobo serve cd` with more than one replica | Same `DurableEventStore` port and conformance suite as `@hobo/data-eventstore-sqlite` (D16). SQLite stays the default. |
| `policyPack`, `rule`, `waiver`, `chaos` | `@hobo/sdk` | operators | Governance and resilience tooling target operator workflows. |
| shared schemas and branded IDs | `@hobo/core` | package internals, generated code | Stable internal substrate without app factory ownership. |
| EventStore / DurableEventStore ports, positions, fence errors | `@hobo/core` | package internals, runtimes | Shared internal contract substrate; not app authoring. |
| `CloudProvider` port (`Capability`, `ResourcePlan`, `CapabilityPortKind`, …) + `ActorHost` port (`ActorLease`, `ActorStateHandle`) | `@hobo/core` | provider/runtime adapters | ADR-0156: adapters may import only core, so the contracts they implement live in core; provider packages re-export for back-compat. `CapabilityPortKind` is the capability-port string — distinct from core's structural `PortKind`. |
| `createExtensionRegistry`, `parseExtensionPointId`, `parsePluginManifest`, `parsePluginPackageJson` (`hobo.plugin/v1`) | `@hobo/core` | hosts + composition roots | ADR-0156: one registration algebra (explicit duplicate policy, sealed option, id-sorted listing) and the PURE plugin-manifest parser; catalog of extension points in [extension-points.md](https://linear.app/quickdeploy-ai/document/extension-point-catalog-archived-f8f845511be5). |
| `definePlugin`, `assertPluginExports` | `@hobo/sdk` | plugin authors | ADR-0156 authoring factory over the core manifest parser; emits the package.json `hobo` fragment. Types in core, ergonomics in the operator SDK (ADR-0087). |
| `loadHoboPlugin`, `registerPluginExtensions` | `@hobo/cli` | operators + CLI | The effectful plugin loader at the composition root: explicit-specifier dynamic import, export verification, then the normal `registerInstallable` → `provider.Registered`/`provider.Approved` lifecycle — never a Matching bypass. |
| SQLite schema, migrations, journal semantics | `@hobo/data-eventstore-sqlite` | runtime adapters | Driver-neutral default engine logic; not the public portability boundary. |
| generated WIT bindings | `@hobo/runtime-wit` | package internals, generated code | WIT contract materialization, not the ergonomic authoring API. |
| host event-store/runtime-journal WIT | `hobo:storage@0.1.0` via `@hobo/runtime-wit` | component hosts | Engine-neutral storage capability; no SQL/paths cross the membrane. |
| local runtime harness | `@hobo/runtime-local/testing` | tests | Local test runtime is intentionally separate from production runtime imports. |
| Node SQLite EventStore + storage worker | `@hobo/runtime-local` | Camp local runtime | Native single-owner partition adapter. |
| Browser SQLite WASM + OPFS EventStore | `@hobo/runtime-browser` | browser hosts | Worker + OPFS policy through an installed provider with `storage: "opfs"`; transient fallback only when allowed. |
| Station factories, Rails, local Station client, PAM hooks, CI budget-signal bridge, traffic-routing control loop + progressive cutover saga + offering registry | `@hobo/stations` | operators + CLI | Station is control-plane isolation (ADR-0131), not Bindle/Camp/Yard topology; routing synthesis/cutover per ADR-0143. |
| Trail definitions, can-trail, recipe runner, migration executor surface, tenant-move protocol, schema-apply / dual-run port *shapes*, upgrade preflight evidence | `@hobo/trails` | app authors + platform | Continuous migration recipes; engine-neutral by gate — it imports `@hobo/data-core` and never a `@hobo/data-<engine>` package at runtime (ADR-0177). Pure identity continuous needs zero Trail authoring (ADR-0134). |
| Overlay, DNS managers, secretless connectors, isolation tiers, metering sinks, TrafficRouting adapters (cloudflare · vercel · lakebed · funnel · simple) | `@hobo/fleet-connectivity` | runtimes + operators | Multi-tenant connectivity foundations (ADR-0130/0143); hierarchical naming pure functions stay in `@hobo/core`. |
| Jurisdiction catalog, region→jurisdiction map, `DataClassification`, `ResidencyConstraint`, `evaluateResidency` | `@hobo/core` | policy + gates + trails | ADR-0146 typed legal geography; fail-closed, feeds can-trail/can-migrate + the Gatekeeper `residency` gate. |
| Generic offering resolution (`matchResourceOfferings`) + per-class vocabularies (traffic-routing, data-store) | `@hobo/core` | stations + providers | ADR-0143/0144 prefer/require negotiation + portable-fallback ladder shared across resource classes. |
| Data-store catalog records (`parseDataStoreCatalogEntry`, `dataStoreProfileOf`) + self-host matcher (`assessSelfHostedDataStore`) | `@hobo/core` | stations + providers | Evidence-carrying provider profiles and a declaration-derived self-host verdict; see [`postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md). |
| PostgreSQL backend catalog (`POSTGRES_BACKEND_CATALOG`) + self-host read model (`selfHostedPostgresHosts`) | `@hobo/cloud-defaults` | operators + policy | Cited vendor claims, dated; a leaf package so a refresh does not rebuild `@hobo/core` dependents. |
| Residency policy pack (`eu-data-stays-in-eu`) + control→evidence packs (`hobo.control-evidence-pack/v1`) | `@hobo/policy` | operators + governance | ADR-0146; dependency-free rules over core-computed verdicts; coverage evaluator + honest NIST 800-53 seed. |
| Convex deploy-target CloudProvider (typed impedance, cred-gated Management API) | `@hobo/data-convex` | control plane | ADR-0144 thin SaaS adapter; see [live-provider-matrix](./live-provider-matrix.md). |
| Harness (OpenFeature provider, OpenDelivery, OpenExperiment) | `@hobo/identity-core` | app + platform | Progressive delivery plane; flags are facts. |
| Planner / Matching / continuous-delivery apply | `@hobo/control-plane` | control plane | Provider-neutral ResourceIntent + workload-attested apply. |
| Conductor placement, receipts, rejections | `@hobo/economics-broker` | operators + CLI | Pure runtime mounting Station client; no durable Connection ownership. |
| Component host: Wasmtime sandboxes (`componentHost=wasm`) | `@hobo/runtime-wasm` | Camp hosts | Private components as wasi:http processes. |
| Component host: OCI + kubectl transport (`componentHost=oci`) | `@hobo/runtime-oci` | Camp hosts | PACT-shaped KubectlTransport; schedule on Kubernetes. |
| Component host: multi-cloud registry (`componentHost=cloud-native`) | `@hobo/runtime-cloud-native` | Camp hosts | Local mock plus the host providers registered by the caller. |
| MCP server (tool surface parity with CLI verbs) | `@hobo/mcp` | agents | Deny-by-default auth; same canonical verb registry as CLI. |
| Port/provider conformance suites | `@hobo/testing-conformance` | adapters + CI | Certifies engines/providers claiming a port. |
| Property oracles, Jazzer harnesses, Schemathesis/RESTler wrappers | `@hobo/fuzz` | CI + tests | OSS-Fuzz-style control-plane invariants over simulators; never live clouds. |
| PACT harness (inventory/mock/verify/subset) | `@hobo/testing-contract-harness` | tests | Contract fixtures and verification tooling. |
| Provider-text redaction (shared credential shapes, detectors, `createProviderRedactor`, `KEPT_LOCATOR`) | `@hobo/redaction` | providers + packs + guards | Leaf: imports no HoBo package. Kept out of `@hobo/core` so a shape change runs the suites that redact. |
| Linear-time and redaction test harness (`/linear-time`, `/linear-sweep`, `/redaction-differential`) | `@hobo/redaction-test-harness` | tests only (devDependency) | Leaf with no dependencies, apart from `@hobo/testing-contract-harness` so a change to it plans only the suites that redact. |
| Capability implementation profiles, refinement graph, requirement parsing, hard-gate + lexicographic selection | `@hobo/manifest-profiles` | cloud + providers + recipes | ADR-0151 semantic layer between Bindle primitives and products; imports no provider package. |
| Portable capability bindings, binding profiles, connectivity registry, `SecretRef` locators | `@hobo/manifest-bindings` | providers + runtimes + recipes | ADR-0151; refs only — a resolved secret value is unrepresentable in a binding record. |
| Guest leases, claim items/bundles, claim reducer, owner-bound one-time action store | `@hobo/claims` | control plane + providers | ADR-0151 shared lifecycle; provider packages implement strategies, never their own reducer. Its one edge above layer 1 is `@hobo/identity-core`, for the owner principal every one-time action is bound to. |
| Trust requirements, evidence freshness/signature verification | `@hobo/manifest-trust` | cloud + recipes | ADR-0151 gates; no weighted scalar score in the production path. |
| Deployment recipes, recipe compiler, `DeploymentOffer` | `@hobo/manifest-recipes` | CLI + site + control plane | ADR-0151; recipes choose topology, Bindles keep requirements. Never mutates a Bindle. |
| Resource Definition vNext + profile-aware matching | `@hobo/control-plane` | control plane | ADR-0151 extends the existing catalog/Matching; legacy definitions keep their port path and are never promoted implicitly. |
| Canonical record model, change envelope, engine SPI, migration pattern catalog + deterministic selector, custody-path policy verdict, pattern executors, engine conformance kit, reference engine | `@hobo/data-core` | engine authors + trails + control plane | ADR-0177 engine-neutral contract; imports only `@hobo/core`. Not an app-authoring surface — app authors keep `@hobo/data-cqrs`. |
| SQLite provider port (`openSqlite`, `installSqliteProvider`, `sqliteProviderInstallModule`, `SqliteConnection`) | `@hobo/core/sqlite` | every package that opens a SQLite file | Core packages depend on this interface, never on `node:sqlite`; a missing provider throws `SqliteProviderMissingError`, workers load the installed provider from its `installModule`, and `storage` (`filesystem`, `opfs` or `memory`) says where its databases live. |
| Browser-safe EventStore port and envelope parser | `@hobo/core/eventstore`, `@hobo/core/envelope` | browser workers, `@hobo/data-eventstore-sqlite/connection` | The same exports as `@hobo/core`, from modules that reach no Node built-in. |
| Bundled default SQLite provider over the runtime's `node:sqlite` (Node, Bun, Deno) | `@hobo/data-node-sqlite` | composition roots + test setup | A plugin the default build installs; replaceable by any provider that passes its port pact. |
| SQLite provider over the official SQLite WebAssembly build, durable in OPFS from a browser worker | `@hobo/data-wasm-sqlite` | browser composition roots | Optional plugin; reports `storage: "opfs"` only in a dedicated worker with OPFS sync access, `"memory"` elsewhere. |
| SQLite engine binding (SPI over `node:sqlite`), sync dual-run + schema-apply ports | `@hobo/data-sqlite` | engine consumers + trails tests | ADR-0177 engine package; the live bindings `@hobo/trails` used to hold. Distinct from `@hobo/data-eventstore-sqlite` (the EventStore engine). |
| PostgreSQL profile helpers, conformance suite, pg_dump/pg_restore argv builders, engine binding (SPI over an injected executor; `pgoutput` change capture; native logical-copy transfer) | `@hobo/data-postgres` | app authors + providers + engine consumers | Provider-neutral; imports no provider package and no driver. |
| MongoDB `data.mongodb/v1` engine binding (SPI over an injected executor; change-stream capture) | `@hobo/data-mongodb` | engine consumers | ADR-0177 engine package; no driver dependency at runtime. |
| Redis-compatible/Valkey profile helpers + conformance | `@hobo/data-kv` | app authors + providers | Queue/Topic semantics require separate profiles and separate conformance. |
| Signed digest-pinned implementation packs (`pack.postgres.oci`, `pack.valkey.oci`, `pack.convex.oci`) | `@hobo/packs-*` | Yards + executors | ADR-0151 `pack` realization on generic compute; ownership follows the Yard or migrate-on-claim. |
| Agent-principal discovery, registration, claim, rotation (`auth.md`) | `@hobo/identity-auth-md` | agents + claim coordinator | ADR-0151 identity plane; an agent claim never completes an infrastructure claim. |
| Anonymous/claimable provider adapters (Neon, Prisma Postgres, Upstash, Vercel, Netlify, Cloudflare temporary accounts, ttl.sh) | `@hobo/cloud-*`, `@hobo/data-*` | control plane | Definitions + pure compilers + effectful drivers behind injected transports; register through the catalog, never a central switch. |
| Effect-aware isolation/mocks/fault injection | `@hobo/contracts` | tests | Kept in `@hobo/contracts` per ADR-0136 §5 to avoid a core→harness→contracts→core cycle. |

## Re-export Decision

`@hobo/bindles` must not re-export topology factories (`camp`, `configureYard`,
`defineStation`, `junction`), operator/provider symbols (`defineResource`, `policyPack`,
`runbook`, `dispatcher`, `runner`, `generateProvider`, `chaos`), or runtime
control-flow primitives (`workflow`, `step`, runtime `agent`). It may re-export
generated WIT-facing resource and client types when those types are directly
part of app resource authoring.

This keeps import sites reviewable: app resources come from `@hobo/bindles`,
runtime behavior from `@hobo/runtime-core`, topology from topology packages, and
operator/provider extensions from `@hobo/sdk`. Agent interoperability uses connector
protocols such as A2A and ACP instead of a public HoBo agent SDK.

## Collision Rules

- `@hobo/sdk` must be described as "operator SDK" or "self-host SDK" in docs
  whenever the surrounding text could be read as app authoring guidance.
- `agent` is not a public SDK collection/factory. Agent-capable integrations use
  `connector(..., { protocol: "a2a" | "acp" })` so HoBo owns connection,
  identity, policy, sandboxing, and audit without maintaining an agent SDK.
- `secret` and `secretRef` intentionally share `@hobo/bindles` but mean
  different things. `secret()` declares a managed secret resource. `secretRef()`
  creates a config reference to a secret value. `@hobo/core` may hold schema
  types for both but must not become the authoring import home.

## Existing Example Reconciliation

Current design examples align to this map:

- `sdk-api.md` imports the closure builder from `@hobo/bindles`, runtime primitives from
  `@hobo/runtime-core`, choreography from `@hobo/data-events`, topology factories from
  `@hobo/camps`, `@hobo/stations/yard`, and `@hobo/junctions`, and provider hooks from
  operator npm `@hobo/sdk`.
- `authoring-resources-wiring.md` imports `connector`, `config`, `secretRef`,
  `env`, and `fromBinding` from `@hobo/bindles`.
- `data-plane.md` and `walkthrough.md` keep CQRS helpers in `@hobo/data-cqrs` and
  messaging/choreography helpers in `@hobo/data-events`.
- `platform-engineering.md` imports `defineResource` from operator npm
  `@hobo/sdk`.
- `walkthrough.md` keeps operator SDK examples separate from app authoring
  imports.

| Package | Role |
|---|---|
| `@hobo/management` | Pure Station/Connection/broker projection ops shared by CLI, MCP, control API |
| `@hobo/ui-control-api` | Local-first HTTP + SSE adapter over management |


