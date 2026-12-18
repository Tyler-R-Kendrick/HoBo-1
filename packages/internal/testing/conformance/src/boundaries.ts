import {
	isJsonBoolean,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "./json.js";

export type WorkspaceEdge = {
	readonly from: string;
	readonly to: string;
	/**
	 * True when the edge exists only through `devDependencies` — a test-time
	 * import, not something the shipped package pulls in.
	 *
	 * The layering rules are about what a package *depends on to run*. A pack
	 * importing `describeConcern` in its own test suite is not reaching across
	 * a boundary at runtime, and treating it as though it were produced a
	 * standing allowlist of individually-blessed test edges. Absent or false
	 * means "assume runtime", so an edge whose provenance is unknown is still
	 * judged by the strict rule.
	 */
	readonly dev?: boolean;
};

/**
 * The rule a refusal is filed under in the gate's machine-readable event.
 *
 * Closed, and the same list as `rule` in `data-models/conformance.cue`. A
 * refusal cannot be raised without one of these names (`refuse` below takes
 * it), so every line the gate prints on stderr is also a record in the event's
 * `violations`. It was not always so: the three engine-neutrality rules had no
 * name, the script that built the event matched on message text, and a
 * refusal it did not recognise was printed and then left out of the JSON.
 */
export const BOUNDARY_RULES = [
	"core-imports-hobo",
	"adapter-imports-adapter",
	"adapter-imports-non-core",
	"outward-dependency",
	"workspace-cycle",
	"unknown-package",
	"orchestrator-imports-engine",
	"orchestrator-imports-engine-storage",
	"engine-imports-engine",
] as const;
export type BoundaryRule = (typeof BOUNDARY_RULES)[number];

/** One refusal, as `BoundaryViolationRecord` in `data-models/conformance.proto` carries it. */
export type BoundaryViolation = {
	readonly rule: BoundaryRule;
	readonly from_path: string;
	readonly to_path: string;
	readonly effect: "deny";
};

export type PackageKind =
	| "core"
	| "contract"
	| "adapter"
	| "package"
	| "tooling"
	| "external"
	| "unknown";

export type PackageClassification = {
	kind: PackageKind;
	layer: number;
};

// Layer-1 contract packages: provider-neutral vocabulary that adapters
// legitimately implement against, the same way they implement WIT worlds.
// ADR-0151 makes this explicit — capability profiles are "the missing semantic
// layer" between a Bindle primitive and a hosted product, and bindings are
// "independent of provisioners" — so a provider declaring the profiles it
// implements and emitting a portable binding is the designed direction of
// dependency, not a layering breach. Registering them as contracts is what
// makes that legal by construction instead of by a growing exception list.
// ADR-0156 records the longer-term move of these contracts into `@hobo/core`.
const CONTRACT_PACKAGE_PATHS = new Set([
	// `@hobo/provider-redaction`: the one redactor for provider text, which
	// every provider and pack redacts its errors through, and the linear-time
	// test harness that holds it. A leaf (it imports no HoBo package) that the
	// adapters depend on, like the vocabulary packages below; it lives outside
	// `@hobo/core` so a change to it does not run every core dependent's suite.
	"packages/internal/core/redaction",
	"packages/internal/providers/secrets/locators",
	"packages/internal/runtime/wit",
	"packages/internal/manifest/profiles",
	"packages/internal/manifest/bindings",
	"packages/internal/core/claims",
	"packages/internal/manifest/trust",
	"packages/internal/fleet/core",
	"packages/internal/economics/backend-routing",
	"packages/internal/economics/calculator",
	"packages/internal/economics/routing",
	"packages/internal/data/postgres",
	"packages/internal/data/kv",
	"packages/internal/providers/data/object-r2",
	"packages/internal/providers/cloud/aws-sigv4",
	"packages/internal/providers/cd/npm-signer",
	"packages/internal/providers/cloud/catalog",
	// The data engine family (ADR-0177). `data-core` is the engine-neutral
	// contract and imports only `@hobo/core`; each `data-<engine>` package
	// implements that contract for one storage engine and meets the other
	// engines only through it — `validateBoundaryImports` refuses a runtime
	// engine -> engine edge, which the layering rules alone never did, since
	// every engine sits on the same layer.
	// They are contracts for the same reason `data-postgres` already was: an
	// engine binding is implementable vocabulary a provider declares against.
	"packages/internal/data/core",
	"packages/internal/data/sqlite",
	"packages/internal/data/mongodb",
	// The four manifest packages (decomposition of `CapabilityRequirement` /
	// `SelectionCandidate` out of `@hobo/capability-profiles` and of
	// `ResourceIntent` / `ResourcePlan` out of `@hobo/cloud`).
	//
	// DECIDED, not assumed. Contract is the *permissive* classification here —
	// it lets any adapter import them with no allowlist entry — so the question
	// is whether that is what we want, and it is, for two reasons that were
	// measured rather than argued:
	//
	// 1. The alternative is unworkable. Registered only in
	//    `KNOWN_PACKAGE_PATHS`, each lands at layer 3, and the re-export wiring
	//    the decomposition requires — `@hobo/capability-profiles` re-exporting
	//    the capability and request shapes so no consumer changes — becomes a
	//    layer-1 package importing a layer-3 one. Measured:
	//    `dependency points outward: packages/capability-profiles -> <layer-3>`.
	//    Classifying them any other way would force a fresh allowlist entry for
	//    a package whose entire purpose is to be depended upon.
	// 2. It is the same case the set already exists for. These are
	//    provider-neutral record shapes with no behaviour, mechanically
	//    constrained to `@hobo/core` as their only workspace dependency, which
	//    the outward rule keeps honest: a manifest package that grows a
	//    dependency on an adapter or an app package fails this gate at layer 1
	//    before anyone can lean on it.
	//
	// The widening this *does* buy is deliberate: a provider that needs
	// `ResourcePlan` today has to import `@hobo/cloud`, a layer-3 app package —
	// which is why `pack-framework->packages/cloud` sits in the banked list
	// below. Making the plan shape a contract is the retirement path for that
	// entry, not an unrelated concession.
	"packages/internal/manifest/capability",
	"packages/internal/manifest/request",
	"packages/internal/manifest/declaration",
	"packages/internal/manifest/plan",
	"packages/internal/identity/auth-adapter-contract",
	"packages/internal/providers/identity/better-auth-contract",
]);

const KNOWN_PACKAGE_PATHS = new Set([
	"packages/core",
	"packages/sdk",
	"packages/platform-sdk",
	"packages/engine",
	"packages/internal/providers/secrets/camp",
	// HoBo.CI application SDKs compose the existing Dispatcher at layer 3.
	"packages/internal/ci/core",
	"packages/internal/providers/ci/gh-actions",
	"packages/internal/providers/ci/runner-catalog",
	// The optional relay agent composes the relay; nothing depends on it.
	"packages/internal/ci/agent",
	"packages/internal/providers/ci/queue-agent",
	"packages/internal/providers/ci/ado",
	"packages/internal/providers/ci/dagger",
	"packages/internal/providers/ci/cf",
	"apps/relay",
	// public-contract: HoBo.CD on Vercel composes the hobo CD runtime as functions.
	"packages/internal/providers/cd/vercel",
	// `hobo ci up` / `hobo cd up` as HoBo projects: the CI and CD projects and
	// the setup page they open, composed by `packages/hobo` at layer 3.
	"packages/internal/ui/connect",
	"apps/ci",
	"apps/cd",
	"packages/internal/cd/core",
	"packages/internal/cd/resolver-components",
	"packages/internal/providers/cd/argocd",
	"packages/internal/providers/cd/gitops",
	"packages/internal/providers/cd/kube-fleet",
	"packages/internal/providers/cd/package-registries",
	"packages/internal/providers/cd/release",
	"packages/internal/providers/cd/s3",
	"packages/internal/providers/cd/sources",
	"packages/internal/identity/secret-store-claim",
	"packages/internal/providers/secrets/claim-adapters",
	"packages/internal/core/kernel",
	"packages/internal/testing/contract-harness",
	"packages/internal/runtime/wit",
	// `@hobo/bindings` shipped without an entry here, which is worse than it
	// sounds: an unclassified workspace path makes `parseWorkspaceEdge` *throw*
	// rather than report, so the whole boundary gate aborted instead of failing
	// one edge — trunk had no boundary enforcement at all, silently.
	"packages/internal/manifest/bindings",
	"packages/internal/identity/auth-md",
	"packages/internal/manifest/matrix",
	"packages/internal/manifest/profiles",
	"packages/internal/core/claims",
	"packages/internal/providers/bindles/convex",
	"packages/internal/economics/backend-routing",
	"packages/internal/data/postgres",
	"packages/internal/data/kv",
	"packages/internal/providers/data/object-r2",
	"packages/internal/providers/cloud/aws-sigv4",
	"packages/internal/providers/cd/npm-signer",
	"packages/internal/providers/packs/framework",
	"packages/internal/providers/packs/better-auth",
	"packages/internal/providers/packs/postgres-oci",
	"packages/internal/providers/packs/valkey-oci",
	"packages/internal/providers/identity/better-auth",
	"packages/internal/manifest/recipes",
	"packages/internal/observability/status-page",
	"packages/internal/manifest/trust",
	"packages/internal/providers/bindles/wasp",
	"packages/internal/core/bindles",
	"packages/internal/core/camps",
	"packages/internal/core/yards",
	"packages/internal/providers/cloud/defaults",
	"packages/internal/providers/cloud/aws-yard",
	"packages/internal/providers/cloud/cloudflare-yard",
	"packages/internal/providers/cloud/vercel-yard",
	"packages/internal/core/junctions",
	"packages/internal/runtime/core",
	"packages/internal/runtime/componentize",
	"packages/internal/testing/conformance",
	"packages/internal/core/cli-shell",
	"packages/internal/core/app-loader",
	"packages/internal/core/app-scaffold",
	"packages/internal/core/deployment-client",
	"packages/internal/core/app-build",
	"packages/internal/core/codegen",
	"packages/internal/core/commands",
	"apps/cli",
	"packages/internal/core/policy",
	"packages/internal/economics/pricing",
	"packages/internal/economics/calculator",
	"packages/internal/economics/routing",
	"packages/internal/manifest/provider",
	"packages/internal/data/cqrs",
	"packages/internal/data/events",
	"packages/internal/identity/core",
	"packages/internal/core/control-plane",
	"packages/internal/providers/runtime/connectivity",
	"packages/internal/fleet/network",
	"packages/internal/ui/connect",
	"packages/internal/core/contracts",
	"packages/internal/economics/broker",
	"apps/mcp",
	"packages/internal/training/pipeline",
	"packages/internal/ui/control-api",
	"packages/internal/ui/widgets",
	"apps/claude-app",
	"packages/internal/core/management",
	"packages/internal/observability/replay",
	"packages/internal/core/stations",
	"packages/internal/data/eventstore-sqlite",
	// The multi-node EventStore on PostgreSQL 16+ (ADR-0182 D16): the same
	// port as `storage-sqlite`, a different engine.
	"packages/internal/data/eventstore-postgres",
	"packages/internal/core/trails",
	"packages/internal/training/evals",
	"packages/internal/core/patterns",
	"packages/internal/core/registry",
	"packages/internal/economics/dispatcher",
	"packages/internal/core/sdk",
	"packages/internal/providers/iac/alchemy-rivet",
	"packages/internal/training/core",
	// ADR-0151 plane packages: present in the workspace since the capability
	// profile/binding/claim tranche landed, but never registered here, so the
	// boundary gate threw "unknown import source" on a clean tree.
	"packages/internal/identity/auth-md",
	"packages/internal/manifest/bindings",
	"packages/internal/manifest/matrix",
	"packages/internal/manifest/profiles",
	"packages/internal/core/claims",
	"packages/internal/data/postgres",
	"packages/internal/data/kv",
	"packages/internal/manifest/recipes",
	"packages/internal/manifest/trust",
	"packages/internal/providers/bindles/wasp",
	"packages/internal/providers/bindles/convex",
	// ADR-0159 out-of-box application test harness.
	"packages/internal/testing/core",
	// Default status-page sidecar (#1113). An ordinary layer-3 package: it
	// projects station/project/bindle state into a page and reaches nothing
	// below core.
	"packages/internal/observability/status-page",
	// Pre-registered before the directories exist. This set is never asserted
	// against the filesystem, and registering ahead of creation is the point:
	// an unclassified workspace path makes `parseWorkspaceEdge` *throw*, which
	// aborts the gate before it evaluates a single rule, so the run that
	// introduces a package is exactly the run with no boundary enforcement.
	// `@hobo/bindings` already shipped that state once (see the note above).
	// Their kind is decided in `CONTRACT_PACKAGE_PATHS`, which is checked
	// first; these entries only keep the classifier total.
	"packages/internal/manifest/capability",
	"packages/internal/manifest/request",
	"packages/internal/manifest/declaration",
	"packages/internal/manifest/plan",
	// Data engine family (ADR-0177); kind decided in `CONTRACT_PACKAGE_PATHS`.
	"packages/internal/data/core",
	"packages/internal/data/sqlite",
	"packages/internal/data/mongodb",
	"packages/internal/fleet/core",
	"packages/internal/fleet/nats",
	"packages/internal/fleet/p2p",
	"packages/internal/fleet/agent",
	"packages/internal/fleet/authority",
]);

const ADAPTER_TIER_PREFIXES = [
	"packages/internal/providers/",
	// ADR-0151 implementation packs are signed deployables that satisfy a
	// capability profile on generic compute. They sit at the adapter tier
	// for the same reason providers do: they implement a core contract and
	// must not reach sideways into layer-3 packages.
	"packages/internal/providers/packs/",
] as const;

const ADAPTER_PACKAGE_PATHS: ReadonlySet<string> = new Set([
	"packages/internal/providers/secrets/1password",
	"packages/internal/providers/identity/better-auth",
	"packages/internal/providers/secrets/bitwarden",
	"packages/internal/providers/data/drizzle",
	"packages/internal/providers/bindles/hono",
	"packages/internal/providers/secrets/doppler",
	"packages/internal/providers/secrets/infisical",
	"packages/internal/providers/secrets/openbao",
	"packages/internal/providers/secrets/opensesame",
	"packages/internal/providers/agents/acp",
	"packages/internal/providers/agents/firecrawl",
	"packages/internal/providers/agents/claude",
	"packages/internal/providers/agents/codex",
	"packages/internal/providers/agents/copilot",
	"packages/internal/providers/agents/cursor",
	"packages/internal/providers/agents/gemini",
	"packages/internal/providers/agents/grok",
	"packages/internal/providers/agents/swe-shared",
	"packages/internal/providers/iac/alchemy",
	"packages/internal/providers/iac/crossplane",
	"packages/internal/providers/iac/pulumi",
	"packages/internal/providers/iac/terraform",
	"packages/internal/providers/packs/better-auth",
	"packages/internal/providers/packs/framework",
	"packages/internal/providers/packs/postgres-oci",
	"packages/internal/providers/packs/valkey-oci",
	"packages/internal/providers/runners/agent37",
	"packages/internal/providers/training/agentv",
	"packages/internal/providers/cloud/aws",
	"packages/internal/providers/training/ax",
	"packages/internal/providers/cloud/azure",
	"packages/internal/providers/cloud/browser-wasm",
	"packages/internal/providers/policy/cedar",
	"packages/internal/providers/cloud/cloudflare",
	"packages/internal/providers/cloud/config",
	"packages/internal/providers/data/convex",
	"packages/internal/providers/cloud/digitalocean",
	"packages/internal/providers/cloud/flux",
	"packages/internal/providers/cloud/gcp",
	"packages/internal/providers/cloud/github",
	"packages/internal/providers/cloud/hetzner",
	"packages/internal/providers/cloud/hostinger",
	"packages/internal/providers/cloud/kafka",
	"packages/internal/providers/cloud/kubernetes",
	"packages/internal/providers/cloud/lakebed",
	"packages/internal/providers/cloud/local",
	"packages/internal/providers/data/planetscale",
	"packages/internal/providers/data/neon",
	"packages/internal/providers/cloud/netlify",
	"packages/internal/providers/cloud/npm",
	"packages/internal/providers/cloud/oci-registry",
	"packages/internal/providers/policy/opa",
	"packages/internal/providers/data/prisma-postgres",
	"packages/internal/providers/cloud/railway",
	"packages/internal/providers/cloud/ttl-sh",
	"packages/internal/providers/data/turso",
	"packages/internal/providers/data/upstash",
	"packages/internal/providers/cloud/vercel",
	"packages/internal/providers/data/vercel-blob",
	"packages/internal/providers/cloud/webernetes",
	"packages/internal/providers/runners/boat",
	"packages/internal/providers/runners/blacksmith",
	"packages/internal/providers/runners/depot",
	"packages/internal/providers/runners/github",
	"packages/internal/runtime/browser",
	"packages/internal/providers/runtime/celld",
	"packages/internal/runtime/cloud-native",
	"packages/internal/providers/runtime/effect-cluster",
	"packages/internal/providers/runtime/dapr",
	"packages/internal/runtime/local",
	"packages/internal/runtime/oci",
	"packages/internal/providers/runtime/rivet",
	"packages/internal/runtime/wasm",
]);

const CORE_PACKAGE_PATH = "packages/internal/core/kernel";

const WORKSPACE_ROOTS = ["packages/", "examples/", "apps/", "tools/"] as const;

const APP_PACKAGE_DIRECTORY = /^apps\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const TOOLING_PACKAGE_DIRECTORY = /^tools\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const DATA_ENGINE_PACKAGE_PATHS: ReadonlySet<string> = new Set([
	"packages/internal/data/mongodb",
	"packages/internal/data/postgres",
	"packages/internal/data/sqlite",
]);

const CONNECTOR_PACKAGE_PATHS: ReadonlySet<string> = new Set([
	"packages/internal/providers/agents/acp",
	"packages/internal/providers/agents/firecrawl",
	"packages/internal/providers/agents/claude",
	"packages/internal/providers/agents/codex",
	"packages/internal/providers/agents/copilot",
	"packages/internal/providers/agents/cursor",
	"packages/internal/providers/agents/gemini",
	"packages/internal/providers/agents/grok",
	"packages/internal/providers/agents/swe-shared",
]);

const CONNECTOR_TIER_BASE_PATHS: ReadonlySet<string> = new Set([
	"packages/internal/providers/agents/acp",
	"packages/internal/providers/agents/swe-shared",
]);

const PACK_PACKAGE_PATHS: ReadonlySet<string> = new Set([
	"packages/internal/providers/packs/better-auth",
	"packages/internal/providers/packs/framework",
	"packages/internal/providers/packs/postgres-oci",
	"packages/internal/providers/packs/valkey-oci",
]);

const PACK_TIER_BASE_PATH = "packages/internal/providers/packs/framework";

export function isDataEnginePackage(path: string): boolean {
	return DATA_ENGINE_PACKAGE_PATHS.has(path);
}

/**
 * Packages that orchestrate migrations and must stay engine-neutral
 * (ADR-0177 decision 3). The runbook engine once held `node:sqlite` bindings
 * directly, which made it the place every engine's driver would accumulate;
 * this is the rule that keeps that from recurring. A test may still import an
 * engine to exercise a live lane — the rule is about runtime edges.
 */
const ENGINE_NEUTRAL_ORCHESTRATORS = new Set(["packages/internal/core/trails"]);

/**
 * Modules that speak one database's protocol or open one database's files.
 *
 * The orchestrator rule above only knew `@hobo/*` engine packages, and the
 * defect it was written for was `import { DatabaseSync } from "node:sqlite"`:
 * a builtin, so never a workspace edge, so the original import would have
 * passed the gate again. A driver is named here as the specifier a source file
 * writes, and the scanner turns a sighting into an edge whose `to` is that
 * name.
 *
 * This is a list, so a driver that is not on it passes. It carries the drivers
 * of the engines the family has (SQLite, PostgreSQL, MongoDB) and the ones the
 * workspace lockfile already resolves; a new engine adds its driver here in
 * the change that adds the engine.
 */
const DATABASE_DRIVER_MODULES = new Set([
	"node:sqlite",
	"better-sqlite3",
	"sqlite3",
	"pg",
	"pg-native",
	"pg-pool",
	"postgres",
	"@electric-sql/pglite",
	"mongodb",
	"mysql2",
]);

const PROVIDER_SDK_NAMES = new Set([
	"alchemy",
	"aws-sdk",
	"cloudflare",
	"@vercel/sdk",
	"@kubernetes/client-node",
]);

const PROVIDER_SDK_SCOPES = new Set([
	"@alchemy.run",
	"@aws-sdk",
	"@azure",
	"@google-cloud",
	"@pulumi",
]);

export function providerSdkOf(specifier: string): string | undefined {
	const [scope, name] = specifier.split("/", 2);
	if (!scope) return undefined;
	if (scope.startsWith("@") && !name) return undefined;
	const sdk = scope.startsWith("@") ? `${scope}/${name}` : scope;
	return PROVIDER_SDK_NAMES.has(sdk) || PROVIDER_SDK_SCOPES.has(scope)
		? sdk
		: undefined;
}

/**
 * The database driver a module specifier loads, or `undefined` when it loads
 * none. A subpath belongs to its package: `pg/lib/native` is `pg`. A
 * neighbouring name does not: `pgvector` and `pg-connection-string` are not
 * `pg`.
 */
export function databaseDriverOf(specifier: string): string | undefined {
	for (const driver of DATABASE_DRIVER_MODULES) {
		if (specifier === driver || specifier.startsWith(`${driver}/`)) {
			return driver;
		}
	}
	return undefined;
}

/**
 * Workspace packages that are one engine's storage without being part of the
 * `data-<engine>` family. `@hobo/storage-sqlite` is the durable EventStore's
 * SQLite binding (ADR-0135): reaching it from an orchestrator is reaching
 * SQLite, whichever package the import names. `@hobo/storage-postgres` is the
 * same port on PostgreSQL (ADR-0182 D16), so it is one engine's storage too.
 */
const ENGINE_SPECIFIC_STORAGE_PACKAGES = new Set([
	"packages/internal/data/eventstore-sqlite",
	"packages/internal/data/eventstore-postgres",
]);

function isEngineSpecificStorage(target: string): boolean {
	return (
		DATABASE_DRIVER_MODULES.has(target) ||
		ENGINE_SPECIFIC_STORAGE_PACKAGES.has(target)
	);
}

// Documented, narrowly-scoped exceptions. The AI training/eval providers
// (provider-agentv, provider-ax) legitimately COMPOSE the SDK training/runtime
// packages instead of reaching them through a core port; these edges landed in
// #824/#825 and are tracked for a future ADR that classifies training/eval
// providers as a distinct tier. Scoped to these EXACT edges so genuine
// adapter->adapter and other outward imports still fail closed.
const ACCEPTED_ADAPTER_PACKAGE_EDGES = new Set([
	"packages/internal/providers/iac/alchemy->packages/internal/providers/iac/alchemy-contracts",
	// ── Banked pre-existing edges (unenforced until the gate was repaired) ────
	// The list shrank from 31 distinct entries to 14, over 18 deleted lines:
	// seventeen named a target that `CONTRACT_PACKAGE_PATHS` already
	// classifies as `contract`, which the adapter rule exempts a few lines
	// down, and the eighteenth was a duplicate line of an entry already
	// present. A provider importing
	// `@hobo/capability-profiles` or `@hobo/bindings` is declaring the
	// vocabulary it implements, which is the case the rule's own comment
	// describes as legitimate — those were never debt, they just read as debt.
	// Removing them was verified against the gate, not assumed: the violation
	// set is empty both before and after.
	//
	// What is left is the real remainder. Each is a package reaching another
	// implementation rather than a port or a contract. The fix is per-package
	// and belongs in its own PR; this list should only ever shrink, and every
	// entry needs a written reason. Do not add to it.
	"packages/internal/providers/data/convex->packages/internal/core/sdk",
	"packages/internal/providers/training/agentv->packages/internal/training/pipeline",
	"packages/internal/providers/training/ax->packages/internal/runtime/core",
	"packages/internal/providers/iac/alchemy->packages/internal/runtime/core",
	"packages/internal/providers/runtime/rivet->packages/internal/runtime/core",
	// The runner tier (#891/#892) composes @hobo/runner-github's shared
	// execution-host vocabulary (SKU catalog, host registry, dispatch
	// tracking) rather than reaching it through a core port; runner-github is
	// functioning as the runner-tier base library. Same future-ADR tiering as
	// the training/eval providers above; scoped to these EXACT edges.
	"packages/internal/providers/runners/blacksmith->packages/internal/providers/runners/github",
	"packages/internal/providers/runners/depot->packages/internal/providers/runners/github",
	"packages/internal/providers/runners/depot->packages/internal/providers/runners/blacksmith",
	// Pre-existing layer-3 reaches, surfaced when the boundary gate stopped
	// throwing on unregistered packages (it previously crashed before reaching
	// rule evaluation, so these were never reported). Both are genuine breaches
	// awaiting the ADR-0156 lift of the selectable-definition and operator-SDK
	// types into @hobo/core; recorded here rather than left invisible, and
	// scoped to these EXACT edges so no new one is admitted.
	"packages/internal/providers/packs/framework->packages/internal/core/control-plane",
	// The policy-engine gate-plane adapters lower engine
	// verdicts onto @hobo/contracts' shared vocabulary (GatekeeperEffect,
	// PolicyDecisionRequest). The dependency deliberately points
	// provider->contracts so @hobo/broker can depend on the adapters without a
	// cycle; contracts is the shared contract layer, not an app package.
	"packages/internal/providers/policy/opa->packages/internal/core/contracts",
	"packages/internal/providers/policy/cedar->packages/internal/core/contracts",
	// provider-convex's @hobo/bindles edge is a devDependency only: the
	// golden-bindle test asserts no provider selection leaks into bindle
	// authoring (assertNoBindleProviderSelection). No runtime import exists.
	"packages/internal/providers/data/convex->packages/internal/core/bindles",
	// The OpenBao adapter (#1003) implements @hobo/identity's secrets-manager
	// port; that port vocabulary lives in identity rather than core, same
	// future-ADR tiering as the training/eval and runner exceptions above.
	"packages/internal/providers/secrets/openbao->packages/internal/identity/core",
	// The OpenSesame adapter (ADR-0170) is the second implementer of the same
	// port, for the same reason: SecretsPort, SecretsAccessResult and the
	// plaintext-conformance oracle live in identity rather than core. The edge
	// is one exact, named line; it admits no other adapter, runtime or provider,
	// and boundaries.test.ts pins the neighbours that stay refused.
	"packages/internal/providers/secrets/opensesame->packages/internal/identity/core",
	// The Infisical adapter (ADR-0179) is the third implementer of the same
	// port, for the same reason; one exact, named line, pinned beside the others
	// in boundaries.test.ts.
	"packages/internal/providers/secrets/infisical->packages/internal/identity/core",
	// The 1Password and Bitwarden Secrets Manager adapters (ADR-0179 amendment
	// "Secrets manager, not Infisical") are the fourth and fifth implementers
	// of the same port, for the same reason; one exact, named line each,
	// pinned beside the others in boundaries.test.ts.
	"packages/internal/providers/secrets/1password->packages/internal/identity/core",
	"packages/internal/providers/secrets/bitwarden->packages/internal/identity/core",
	"packages/internal/providers/packs/better-auth->packages/internal/identity/core",
	"packages/internal/providers/iac/alchemy->packages/internal/providers/packs/better-auth",
	"packages/internal/providers/iac/alchemy->packages/internal/identity/core",
	"packages/internal/core/claims->packages/internal/identity/core",
	// Connector packages (#1052) are AUTHORING-side declarations, not runtime
	// adapters: they export an opaque symbol built with @hobo/bindles'
	// defineConnector so b.connector() can resolve it. The edge points at the
	// authoring surface by design; future connector packages extend this list
	// until the same future ADR classifies the connector tier.
	"packages/internal/providers/agents/firecrawl->packages/internal/core/bindles",
	// ADR-0135: the local/browser runtimes compose @hobo/storage-sqlite as the
	// durable engine behind HoBo-owned ports (schema v2, SqliteJournal). This is
	// the sanctioned runtime->storage composition, not a port bypass.
	"packages/internal/runtime/local->packages/internal/data/eventstore-sqlite",
	"packages/internal/runtime/browser->packages/internal/data/eventstore-sqlite",
]);

// The SWE agent connectors (swe-claude, swe-codex, swe-copilot, swe-cursor,
// swe-gemini, swe-grok, ...) all speak ACP through @hobo/connector-acp, the
// connector-tier base library (#893-#899), and share the SWE connector
// vocabulary through @hobo/swe-shared. A tier rule instead of exact edges
// because every new SWE connector adds the same edge; any other
// connector->connector import still fails closed.
function isConnectorTierBaseEdge(from: string, to: string): boolean {
	return (
		(CONNECTOR_PACKAGE_PATHS.has(from) ||
			from.startsWith("packages/internal/providers/agents/")) &&
		CONNECTOR_TIER_BASE_PATHS.has(to)
	);
}

// The implementation-pack tier has the same shape as the connector tier:
// `pack-framework` is the tier's base library (pack descriptor, digest pinning,
// lifecycle) that concrete packs compose. Scoped to that exact target so
// pack->pack imports between concrete packs still fail closed.
function isPackTierBaseEdge(from: string, to: string): boolean {
	return (
		(PACK_PACKAGE_PATHS.has(from) ||
			from.startsWith("packages/internal/providers/packs/")) &&
		to === PACK_TIER_BASE_PATH
	);
}

/**
 * The repo's PACT/concern test harness, reached only from tests.
 *
 * `@hobo/contract-harness` is layer 0 and exists to be imported by test suites;
 * `core` was already exempted inline and `runtime-oci` by name, both with the
 * note that the edge is dev-only. Saying that once, as a property of the edge,
 * beats blessing each package as it grows a test — the allowlist was accruing
 * entries that all had the same reason.
 *
 * Still deliberately narrow: only the test harnesses, and only when the edge is
 * dev-only. A runtime dependency on the harness is a real layering break and
 * keeps failing.
 */
function isDevOnlyTestHarnessEdge(edge: WorkspaceEdge): boolean {
	return edge.dev === true && DEV_ONLY_TEST_HARNESS_PATHS.has(edge.to);
}

const TEST_HARNESS_PATHS: ReadonlySet<string> = new Set([
	"packages/internal/testing/contract-harness",
]);

const DEV_ONLY_TEST_HARNESS_PATHS: ReadonlySet<string> = new Set([
	...TEST_HARNESS_PATHS,
	"packages/internal/testing/core",
]);

function isDevOnlyToolingEdge(edge: WorkspaceEdge): boolean {
	return edge.dev === true && classifyPackage(edge.to).kind === "tooling";
}

function isAcceptedAdapterPackageEdge(from: string, to: string): boolean {
	return (
		(from.startsWith("packages/internal/providers/") &&
			to === "packages/internal/core/yards") ||
		ACCEPTED_ADAPTER_PACKAGE_EDGES.has(`${from}->${to}`) ||
		isConnectorTierBaseEdge(from, to) ||
		isPackTierBaseEdge(from, to)
	);
}

function isWorkspacePath(path: string): boolean {
	return WORKSPACE_ROOTS.some((root) => path.startsWith(root));
}

export function parseWorkspaceEdge(input: JsonValue): WorkspaceEdge {
	if (!isJsonObject(input) || input === null) {
		throw new Error("workspace edge must be an object");
	}

	const record = input;
	// SAFETY: assertion to `d.from; const to =` is required at this boundary.
	const from = record.from;
	const to = record.to;

	if (!isJsonString(from) || from.length === 0) {
		throw new Error("workspace edge from must be a non-empty string");
	}

	if (!isJsonString(to) || to.length === 0) {
		throw new Error("workspace edge to must be a non-empty string");
	}

	const fromClass = classifyPackage(from);
	const toClass = classifyPackage(to);

	if (fromClass.kind === "unknown" && isWorkspacePath(from)) {
		throw new Error(`unknown import source ${from}`);
	}

	if (toClass.kind === "unknown" && isWorkspacePath(to)) {
		throw new Error(`unknown import target ${to}`);
	}

	const dev = record.dev;
	if (dev !== undefined && !isJsonBoolean(dev)) {
		throw new Error("workspace edge dev must be a boolean when present");
	}

	return dev === undefined ? { from, to } : { from, to, dev };
}

/**
 * Collapse the edges discovered for one workspace pair into the single edge the
 * rules should judge, taking the *strictest* provenance of the inputs.
 *
 * The `dev` marker exempts an edge from the layering rules, so whether a
 * package can reach the test harness turns entirely on which of two discoveries
 * of the same pair survives deduplication. That was previously decided by
 * position: `check-package-boundaries.mts` built a `Map` keyed on
 * `from->to` and let the later write win, and the declared-dependency scan
 * happened to run before the source scan.
 *
 * Measured, on the exact case the exemption was written for — a package that
 * declares `@hobo/contract-harness` under `devDependencies` *and* imports it
 * from `src/`:
 *
 *   declared-then-source: edge {from,to}          -> "adapters may import only core ports"
 *   source-then-declared: edge {from,to,dev:true} -> []
 *
 * Both orders are one line apart in the same array literal. The rule that
 * matters is not "the source scan runs second", it is "a runtime import is a
 * runtime edge no matter what else also declares it", and stating it here means
 * reordering the collection cannot quietly re-open the hole.
 */
export function mergeWorkspaceEdges(
	edges: readonly WorkspaceEdge[],
): WorkspaceEdge[] {
	const merged = new Map<string, WorkspaceEdge>();

	for (const edge of edges) {
		const key = `${edge.from}->${edge.to}`;
		const existing = merged.get(key);
		// Dev-only is a claim about *every* discovery of the pair. One runtime
		// sighting is enough to withdraw it, in either order.
		const dev =
			existing === undefined
				? (edge.dev ?? false)
				: (existing.dev ?? false) && (edge.dev ?? false);
		merged.set(
			key,
			dev
				? { from: edge.from, to: edge.to, dev: true }
				: { from: edge.from, to: edge.to },
		);
	}

	return [...merged.values()];
}

export function classifyPackage(path: string): PackageClassification {
	if (!isWorkspacePath(path)) {
		return { kind: "external", layer: 0 };
	}

	if (path === CORE_PACKAGE_PATH) {
		return { kind: "core", layer: 0 };
	}

	if (TEST_HARNESS_PATHS.has(path)) {
		return { kind: "package", layer: 0 };
	}

	if (TOOLING_PACKAGE_DIRECTORY.test(path)) {
		return { kind: "tooling", layer: 5 };
	}

	if (CONTRACT_PACKAGE_PATHS.has(path)) {
		return { kind: "contract", layer: 1 };
	}

	if (ADAPTER_PACKAGE_PATHS.has(path)) {
		return { kind: "adapter", layer: 2 };
	}

	if (KNOWN_PACKAGE_PATHS.has(path)) {
		return { kind: "package", layer: path.startsWith("examples/") ? 4 : 3 };
	}

	if (APP_PACKAGE_DIRECTORY.test(path)) {
		return { kind: "package", layer: 3 };
	}

	if (ADAPTER_TIER_PREFIXES.some((prefix) => path.startsWith(prefix))) {
		return { kind: "adapter", layer: 2 };
	}

	if (path.startsWith("examples/")) {
		return { kind: "package", layer: 4 };
	}

	return { kind: "unknown", layer: Number.POSITIVE_INFINITY };
}

/**
 * Record one refusal: the line for stderr and the record for the event, made
 * together so neither can exist without the other.
 */
function refuse(
	issues: WorkspaceIssues,
	rule: BoundaryRule,
	message: string,
	from_path: string,
	to_path: string,
): void {
	issues.errors.push(message);
	issues.violations.push({ rule, from_path, to_path, effect: "deny" });
}

/** Refuse an edge: `<sentence>: <from> -> <to>`. */
function refuseEdge(
	issues: WorkspaceIssues,
	rule: BoundaryRule,
	sentence: string,
	edge: WorkspaceEdge,
): void {
	refuse(
		issues,
		rule,
		`${sentence}: ${edge.from} -> ${edge.to}`,
		edge.from,
		edge.to,
	);
}

export function validateBoundaryImports(
	edges: readonly WorkspaceEdge[],
	extra: readonly WorkspaceEdge[] = [],
): WorkspaceIssues {
	const issues: WorkspaceIssues = { errors: [], violations: [] };
	const imports = [...edges, ...extra];

	for (const edge of imports) {
		const from = classifyPackage(edge.from);
		const to = classifyPackage(edge.to);

		if (from.kind === "unknown") {
			refuse(
				issues,
				"unknown-package",
				`unknown import source ${edge.from}`,
				edge.from,
				edge.from,
			);
			continue;
		}

		if (to.kind === "unknown") {
			refuse(
				issues,
				"unknown-package",
				`unknown import target ${edge.to}`,
				edge.to,
				edge.to,
			);
			continue;
		}

		// The engine rules judge runtime edges only: a test may import a real
		// engine or driver to exercise a live lane. "Runtime" is anything not
		// marked `dev`, and `mergeWorkspaceEdges` withdraws that marker on the
		// first sighting under `src/`, so listing the dependency under
		// `devDependencies` does not make a source import test-only.
		const runtime = edge.dev !== true;

		if (
			runtime &&
			edge.from.startsWith("packages/") &&
			!edge.from.startsWith("packages/internal/providers/") &&
			!edge.from.startsWith("packages/providers/") &&
			providerSdkOf(edge.to)
		) {
			refuseEdge(
				issues,
				"outward-dependency",
				"move provider SDK dependencies into provider integrations",
				edge,
			);
		}

		if (runtime && ENGINE_NEUTRAL_ORCHESTRATORS.has(edge.from)) {
			if (isDataEnginePackage(edge.to)) {
				refuseEdge(
					issues,
					"orchestrator-imports-engine",
					"orchestrators must not import a data engine at runtime",
					edge,
				);
			}
			if (isEngineSpecificStorage(edge.to)) {
				refuseEdge(
					issues,
					"orchestrator-imports-engine-storage",
					"orchestrators must not import a database driver or engine-specific storage at runtime",
					edge,
				);
			}
		}

		// Engines meet only through `@hobo/data-core`. They all sit on layer 1,
		// so no layering rule ever stood between two of them.
		if (
			runtime &&
			edge.from !== edge.to &&
			isDataEnginePackage(edge.from) &&
			isDataEnginePackage(edge.to)
		) {
			refuseEdge(
				issues,
				"engine-imports-engine",
				"data engines must not import each other at runtime",
				edge,
			);
		}

		if (to.kind === "tooling" && edge.dev !== true && edge.from !== edge.to) {
			refuseEdge(
				issues,
				"outward-dependency",
				"tooling may be only a devDependency target",
				edge,
			);
		}

		if (from.kind === "core" && to.kind !== "external") {
			if (isDevOnlyTestHarnessEdge(edge) || isDevOnlyToolingEdge(edge)) {
				continue;
			}
			refuseEdge(
				issues,
				"core-imports-hobo",
				"core must not import HoBo packages",
				edge,
			);
		}

		if (
			from.kind === "adapter" &&
			to.kind === "adapter" &&
			edge.from !== edge.to &&
			!isAcceptedAdapterPackageEdge(edge.from, edge.to)
		) {
			refuseEdge(
				issues,
				"adapter-imports-adapter",
				"adapters must not import each other",
				edge,
			);
		}

		if (
			from.kind === "adapter" &&
			to.kind !== "core" &&
			// Layer-1 contract packages are implementable vocabulary, like WIT
			// worlds: an adapter declaring the capability profiles it implements
			// or emitting a portable binding is depending on a contract, not on
			// another implementation.
			to.kind !== "contract" &&
			// A module outside the workspace is not a HoBo layering edge. None
			// reached this rule until the scanner began reporting database
			// drivers as edges; an adapter importing the driver it adapts is
			// the adapter's job, and only the engine rules above read it.
			to.kind !== "external" &&
			edge.from !== edge.to &&
			edge.to !== "packages/internal/testing/conformance" &&
			!isDevOnlyTestHarnessEdge(edge) &&
			to.kind !== "tooling" &&
			!isAcceptedAdapterPackageEdge(edge.from, edge.to)
		) {
			refuseEdge(
				issues,
				"adapter-imports-non-core",
				"adapters may import only core ports",
				edge,
			);
		}

		if (
			to.layer > from.layer &&
			to.kind !== "tooling" &&
			edge.to !== "packages/internal/testing/conformance" &&
			!isDevOnlyTestHarnessEdge(edge) &&
			!isAcceptedAdapterPackageEdge(edge.from, edge.to)
		) {
			refuseEdge(
				issues,
				"outward-dependency",
				"dependency points outward",
				edge,
			);
		}
	}

	return issues;
}

export interface WorkspaceIssues {
	/** One line per refusal, as the gate prints it on stderr. */
	errors: string[];
	/**
	 * The same refusals as records, one per line of `errors` and in the same
	 * order, each under the rule that refused it.
	 */
	violations: BoundaryViolation[];
}

export function detectWorkspaceCycles(
	edges: readonly WorkspaceEdge[],
): WorkspaceIssues {
	const graph = new Map<string, string[]>();
	const issues: WorkspaceIssues = { errors: [], violations: [] };

	for (const { from, to } of edges) {
		const next = graph.get(from) ?? [];
		next.push(to);
		graph.set(from, next);
	}

	const visiting = new Set<string>();
	const visited = new Set<string>();

	const visit = (node: string, trail: string[]): void => {
		if (visiting.has(node)) {
			const cycle = trail.slice(trail.indexOf(node));
			// The record names the edge that closes the cycle: the last package
			// on the trail, importing the one the trail started from.
			refuse(
				issues,
				"workspace-cycle",
				`workspace dependency cycle: ${cycle.join(" -> ")}`,
				cycle[cycle.length - 2] ?? node,
				node,
			);
			return;
		}

		if (visited.has(node)) {
			return;
		}

		visiting.add(node);
		for (const next of graph.get(node) ?? []) {
			visit(next, [...trail, next]);
		}
		visiting.delete(node);
		visited.add(node);
	};

	for (const node of graph.keys()) {
		visit(node, [node]);
	}

	return issues;
}

export const canonicalWorkspaceEdges: readonly WorkspaceEdge[] = [
	// Dev-only: core declares the harness under devDependencies for its own
	// PACT suites. The marker is what the layering rule keys on.
	{
		from: "packages/internal/core/kernel",
		to: "packages/internal/testing/contract-harness",
		dev: true,
	},
	{
		from: "packages/internal/core/bindles",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/bindles",
		to: "packages/internal/runtime/wit",
	},
	{
		from: "packages/internal/core/camps",
		to: "packages/internal/core/bindles",
	},
	{ from: "packages/internal/core/camps", to: "packages/internal/core/kernel" },
	{ from: "packages/internal/core/yards", to: "packages/internal/core/camps" },
	{
		from: "packages/internal/core/junctions",
		to: "packages/internal/core/yards",
	},
	{
		from: "packages/internal/runtime/core",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/cli-shell",
	},
	{
		from: "packages/internal/core/cli-shell",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/app-loader",
	},
	{
		from: "packages/internal/core/app-loader",
		to: "packages/internal/core/app-build",
	},
	{
		from: "packages/internal/core/app-loader",
		to: "packages/internal/core/bindles",
	},
	{
		from: "packages/internal/core/app-loader",
		to: "packages/internal/core/cli-shell",
	},
	{
		from: "packages/internal/core/app-loader",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/app-scaffold",
	},
	{
		from: "packages/internal/core/app-scaffold",
		to: "packages/internal/core/cli-shell",
	},
	{
		from: "packages/internal/core/app-scaffold",
		to: "packages/internal/core/patterns",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/deployment-client",
	},
	{
		from: "packages/internal/core/deployment-client",
		to: "packages/internal/core/bindles",
	},
	{
		from: "packages/internal/core/deployment-client",
		to: "packages/internal/core/cli-shell",
	},
	{
		from: "packages/internal/core/deployment-client",
		to: "packages/internal/core/control-plane",
	},
	{
		from: "packages/internal/core/deployment-client",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/app-build",
		to: "packages/internal/core/codegen",
	},
	{
		from: "packages/internal/core/app-build",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/app-build",
		to: "packages/internal/runtime/componentize",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/app-build",
	},
	{
		from: "packages/internal/core/codegen",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/codegen",
		to: "packages/internal/core/patterns",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/codegen",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/commands",
		to: "packages/internal/runtime/core",
	},
	{
		from: "packages/internal/runtime/componentize",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/testing/conformance",
		to: "packages/internal/core/kernel",
	},
	{ from: "tools/stage-gate", to: "packages/internal/runtime/componentize" },
	{
		from: "packages/internal/runtime/local",
		to: "packages/internal/testing/conformance",
	},
	{ from: "packages/internal/data/cqrs", to: "packages/internal/core/kernel" },
	{
		from: "packages/internal/data/events",
		to: "packages/internal/core/kernel",
	},
	{ from: "packages/internal/data/events", to: "packages/internal/data/cqrs" },
	{
		from: "packages/internal/identity/core",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/control-plane",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/control-plane",
		to: "packages/internal/core/bindles",
	},
	{
		from: "packages/internal/core/control-plane",
		to: "packages/internal/data/cqrs",
	},
	{
		from: "packages/internal/core/control-plane",
		to: "packages/internal/data/events",
	},
	{
		from: "packages/internal/core/contracts",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/core/contracts",
		to: "packages/internal/core/policy",
	},
	{ from: "apps/mcp", to: "packages/internal/core/kernel" },
	{ from: "apps/mcp", to: "packages/internal/core/commands" },
	{ from: "apps/mcp", to: "packages/internal/identity/core" },
	{
		from: "packages/internal/testing/conformance",
		to: "packages/internal/runtime/core",
	},
	{
		from: "packages/internal/training/pipeline",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/providers/iac/pulumi",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/providers/cloud/cloudflare",
		to: "packages/internal/core/kernel",
	},
	// @hobo/hobo — the composition root (apps, L3). It composes the L3 sdk/runtime
	// packages and the L2 adapters; every edge is inward or same-layer, so no
	// exception is required.
	{ from: "apps/cli", to: "packages/internal/core/commands" },
	{ from: "apps/cli", to: "packages/internal/core/control-plane" },
	{ from: "apps/cli", to: "packages/internal/core/contracts" },
	{ from: "apps/cli", to: "packages/internal/core/bindles" },
	{ from: "apps/cli", to: "packages/internal/core/kernel" },
	{ from: "apps/cli", to: "packages/internal/data/cqrs" },
	{ from: "apps/cli", to: "packages/internal/runtime/local" },
	{ from: "apps/cli", to: "packages/internal/providers/cloud/cloudflare" },
	{ from: "apps/cli", to: "packages/internal/providers/iac/pulumi" },
	{
		from: "packages/internal/providers/training/agentv",
		to: "packages/internal/core/kernel",
	},
	{
		from: "packages/internal/providers/training/ax",
		to: "packages/internal/core/kernel",
	},
	// Accepted training/eval-provider composition edges (see ACCEPTED_ADAPTER_PACKAGE_EDGES).
	{
		from: "packages/internal/providers/training/agentv",
		to: "packages/internal/training/pipeline",
	},
	{
		from: "packages/internal/providers/training/ax",
		to: "packages/internal/runtime/core",
	},
];
