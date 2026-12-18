/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-runtime-typeof, anti-slop/no-reflect-get -- SAFETY: the compose scope is a proxy over the modules built so far; a read of an unbuilt member throws compose-scope-unbuilt, so the cast to the full scope type is checked on every access. */
// `wireContinuousDelivery` — the pure composition of @hobo/cd (WP18, plan
// 0024, C2). It binds every frozen factory (`CdFactories`) in dependency
// order and returns the `ContinuousDelivery` facade. Nothing here decides
// delivery; every decision stays in the module that owns it.
//
// Cycles in the frozen signatures (pipelines ⇄ promotions, fan-out →
// promotions) are closed with late-bound references (late.ts). Adapters the
// host owns (gate, Matching resolver, ramp engine, traffic, realizers, drift
// policy, approvals, hooks, policy packs) are builders over a `CdComposeScope`
// so they can read the modules built before them.
import { create } from "@bufbuild/protobuf";
import type { PolicyPack } from "@hobo/contracts";
import type { HttpTransport, JsonObject } from "@hobo/core";
import type { JwtSvidIssuer } from "@hobo/identity-core";
import {
	ReconcilerMode,
	type RetentionPolicyRecord,
	RetentionPolicyRecordSchema,
} from "../_generated/cd_pb.js";
import {
	createFanoutAggregateGate,
	type FanoutAggregateDeps,
} from "../adapters/gatekeeper.js";
import { readArchive } from "../artifacts/distribution.js";
import { CD_DEFAULTS } from "../events.js";
import {
	createReleaseLedger,
	type ReleaseLedger,
	type ReleaseSelectionVerifier,
} from "../freight/release-journal.js";
import { verifyApplicationContent } from "../ingest/release-normalization.js";
import type {
	ApprovalPort,
	ArtifactStore,
	ArtifactStoreConfig,
	CampId,
	CampInventory,
	CampMembers,
	CampPolicy,
	CampReconciler,
	CdAuthorizer,
	CdBase,
	CdContext,
	CdFactories,
	ChangeWindows,
	CiArtifactReader,
	CiEventReader,
	ContinuousDelivery,
	CredentialResolver,
	DeliveryFleet,
	DeltaLedger,
	DeployGate,
	DesiredStateReader,
	Digest,
	DriftPolicy,
	FanoutController,
	FreightLedger,
	NotificationPort,
	PipelineController,
	PlacementEngine,
	PostureSeriesReader,
	PostureService,
	PreviewEnvironments,
	PromotionService,
	RailDeliveryReader,
	RailEventReader,
	Realizer,
	ReconcileDiagnostics,
	ReconcilerId,
	ReconcilerLease,
	ReconcilerTransport,
	RegistrySources,
	RolloutEngine,
	RunbookExecutor,
	SetResolver,
	ShadowRecorder,
	TelemetrySink,
	TopologyReader,
	TrafficShifter,
	VerificationEngine,
	VerifyPort,
} from "../ports.js";
import { placedCampsFrom } from "../promotion/placed.js";
import type { createPreviewHost } from "../promotion/preview-ledger.js";
import { reconcilePullRequest } from "../promotion/pull-request.js";
import {
	deliverArtifactRelease,
	type ReleaseDependencies,
	reviewArtifactRelease,
} from "../promotion/release.js";
import type { PromotionServiceDeps } from "../promotion/service.js";
import { createInProcessTransport } from "../reconcile/transport.js";
import { emitMetrics } from "../telemetry/advisory.js";
import type { ReleaseSignalOptions } from "../telemetry/release-signals.js";
import { createJournalCiEventReader } from "./ci-bridge.js";
import {
	type CdEngineRegistration,
	type CdEngineRegistry,
	createCdEngineRegistry,
} from "./engines.js";
import { ComposeError } from "./errors.js";
import {
	unconfiguredFanoutCost,
	unconfiguredRunbooks,
	unconfiguredSuites,
	unconfiguredTraffic,
	unroutedNotifications,
} from "./fail-closed.js";
import { lateBound } from "./late.js";
import { createRailDeliveryReader, type RailCatalog } from "./rails.js";
import {
	createReleaseEnablement,
	type ReleaseGateDeps,
} from "./release-enable.js";
import {
	type ApplicationDelivery,
	adoptApplicationDelivery,
	type ReleaseIntakeDeps,
} from "./release-intake.js";

export const COMPOSE_METRICS = Object.freeze({
	modules: "hobo.cd.compose.modules",
	reconcilers: "hobo.cd.compose.reconcilers",
	failures: "hobo.cd.compose.failures",
});

export type CdComposeScope = Readonly<{
	base: CdBase;
	telemetry: TelemetrySink;
	authorizer: CdAuthorizer;
	artifacts: ArtifactStore;
	freight: FreightLedger;
	releases: ReleaseLedger;
	desired: DesiredStateReader & DeltaLedger;
	windows: ChangeWindows;
	campPolicy: CampPolicy;
	rails: RailDeliveryReader;
	topology: TopologyReader;
	inventory: CampInventory;
	placement: PlacementEngine;
	posture: PostureService & PostureSeriesReader;
	shadow: ShadowRecorder;
	verification: VerificationEngine;
	fanout: FanoutController;
	pipelines: PipelineController;
	promotions: PromotionService & PreviewEnvironments;
	notify: NotificationPort;
}>;

type Builder<T> = (scope: CdComposeScope) => T;

/**
 * The pricing and Station budget authorities the fan-out aggregate gate (D20)
 * reads: a cost quote per Camp, the Station budget, and an optional Station
 * entitlement for the Camps one fan-out may reach. There is no quota system
 * of its own; the host binds its existing authorities.
 */
export type FanoutCostAuthority = Pick<
	FanoutAggregateDeps,
	"quote" | "budget" | "entitlement"
>;

export type CdComposeAdapters = Readonly<{
	releaseIntake?: Pick<
		ReleaseIntakeDeps,
		"policy" | "readExternal" | "ciPipelineId" | "readArchive"
	>;
	verifyReleaseSelection?: ReleaseSelectionVerifier;
	diagnostics?: ReconcileDiagnostics;
	registrySources?: RegistrySources;
	gate: Builder<DeployGate>;
	resolver: Builder<SetResolver>;
	approvals: Builder<ApprovalPort>;
	rolloutEngine: Builder<RolloutEngine>;
	drift: Builder<DriftPolicy>;
	realizer: (
		mode: ReconcilerMode,
		scope: CdComposeScope,
	) => Realizer | undefined;
	/** Policy pack of a Rail digest (shadow evaluation). */
	resolvePack: (railDigest: Digest) => Promise<PolicyPack>;
	/** Posture packs by name, as policy-IR documents. */
	packs: (names: readonly string[]) => Promise<readonly JsonObject[]>;
	traffic?: Builder<TrafficShifter>;
	runbooks?: Builder<RunbookExecutor>;
	suites?: Builder<VerifyPort>;
	notify?: Builder<NotificationPort>;
	fanoutCost?: Builder<FanoutCostAuthority>;
	previewHost?: Builder<ReturnType<typeof createPreviewHost>>;
	releaseHealth?: Builder<Pick<ReleaseDependencies, "route" | "wait">>;
}>;

export type CdComposeInput = Readonly<{
	base: CdBase;
	factories: CdFactories;
	adapters: CdComposeAdapters;
	http: HttpTransport;
	verificationHttp?: HttpTransport;
	probeHttp?: HttpTransport;
	credentials: CredentialResolver;
	/** Webhook HMAC secrets for nudges; defaults to `credentials`. */
	webhookSecrets?: CredentialResolver;
	webhookReceivers?: readonly import("../sources/webhooks/receivers.js").WebhookReceiver[];
	artifactStore: ArtifactStoreConfig;
	artifactRegistries?: ReadonlyMap<
		string,
		import("../artifacts/registries.js").ArtifactRegistryVerifier
	>;
	/** Provenance trust policy (builder ids, signer identities, Sigstore roots). */
	trustPolicy: JsonObject;
	/** The delivery authorization pack (D15). */
	policyPack: PolicyPack;
	topology: TopologyReader;
	railCatalog: RailCatalog;
	publicOrigin?: string;
	agentIssuer?: JwtSvidIssuer;
	readCiEvents?: CiEventReader;
	readCiArtifact?: CiArtifactReader;
	readRailEvents?: RailEventReader;
	telemetry?: TelemetrySink;
	releaseSignals?: ReleaseSignalOptions;
	releaseGate?: Omit<ReleaseGateDeps, "tenant" | "store">;
	telemetryEndpoint?: string;
	telemetryHeaders?: Readonly<Record<string, string>>;
	members?: CampMembers;
	fleet?: DeliveryFleet;
	releaseContent?: import("../feed/release-content.js").ReleaseContentAuthority;
	engines?: readonly CdEngineRegistration[];
}>;

type BoundDelivery<Command> = Command extends (
	services: infer _Services,
	...args: infer Args
) => infer Result
	? (...args: Args) => Result
	: never;

type DeliveryCommands = {
	reconcilePullRequest?: BoundDelivery<typeof reconcilePullRequest>;
	reviewArtifactRelease?: BoundDelivery<typeof reviewArtifactRelease>;
	deliverArtifactRelease?: BoundDelivery<typeof deliverArtifactRelease>;
};

export type ComposedContinuousDelivery = ContinuousDelivery &
	Readonly<DeliveryCommands> &
	Readonly<{
		sink: TelemetrySink;
		topology: TopologyReader;
		rails: RailDeliveryReader;
		shadow: ShadowRecorder;
		postureSeries: PostureSeriesReader;
		scope: CdComposeScope;
		releases: ReleaseLedger;
		releaseGate: ReturnType<typeof createReleaseEnablement>;
		adoptDelivery?: (
			delivery: ApplicationDelivery,
			ctx: CdContext,
		) => ReturnType<typeof adoptApplicationDelivery>;
		engines: CdEngineRegistry;
	}>;

const MODE_NAMES: ReadonlyMap<ReconcilerMode, string> = new Map([
	[ReconcilerMode.CONDUCTOR, "conductor"],
	[ReconcilerMode.AGENT, "agent"],
	[ReconcilerMode.PUBLISHER, "publisher"],
]);

export function reconcilerModeName(mode: ReconcilerMode): string {
	return MODE_NAMES.get(mode) ?? "unspecified";
}

function scopeOver(
	built: Partial<Record<keyof CdComposeScope, unknown>>,
): CdComposeScope {
	return new Proxy(built, {
		get(target, property) {
			if (typeof property !== "string") return undefined;
			if (!(property in target)) {
				throw new ComposeError(
					"compose-scope-unbuilt",
					`adapter read scope.${property} before it was built`,
					property,
				);
			}
			return Reflect.get(target, property);
		},
	}) as unknown as CdComposeScope;
}

export function wireContinuousDelivery(
	input: CdComposeInput,
): ComposedContinuousDelivery {
	const engineRegistry = createCdEngineRegistry(input.engines ?? []);
	const { base, factories: f, adapters: a } = input;
	const built: Partial<Record<keyof CdComposeScope, unknown>> = {};
	const scope = scopeOver(built);
	const put = <K extends keyof CdComposeScope>(
		key: K,
		value: CdComposeScope[K],
	): CdComposeScope[K] => {
		built[key] = value;
		return value;
	};
	put("base", base);
	put("topology", input.topology);

	const sink = put(
		"telemetry",
		input.telemetry ??
			f.createTelemetrySink({
				http: input.http,
				...(input.telemetryEndpoint !== undefined
					? { endpoint: input.telemetryEndpoint }
					: undefined),
				...(input.telemetryHeaders !== undefined
					? { headers: input.telemetryHeaders }
					: undefined),
			}),
	);
	const authorizer = put(
		"authorizer",
		f.createCdAuthorizer({ ...base, policyPack: input.policyPack }),
	);

	const artifacts = put(
		"artifacts",
		f.createArtifactStore(input.artifactStore, base),
	);
	const artifactVerifierDeps = { ...base, artifacts, http: input.http };
	const artifactVerifier = f.createArtifactVerifier(
		input.artifactRegistries
			? { registries: input.artifactRegistries, ...artifactVerifierDeps }
			: artifactVerifierDeps,
	);
	const freight = put(
		"freight",
		f.createFreightLedger({
			...base,
			artifacts: artifactVerifier,
			telemetry: sink,
		}),
	);
	const releases = put(
		"releases",
		createReleaseLedger({
			...base,
			freight,
			authorizer,
			verifySelection: a.verifyReleaseSelection,
			verifyNormalized: (release, key, manifest, ctx) =>
				verifyApplicationContent(release, key, manifest, ctx, {
					artifacts,
					readArchive: a.releaseIntake?.readArchive ?? readArchive,
				}),
		}),
	);
	const publishers = f.createTrustedPublisherVerifier({
		...base,
		http: input.http,
	});
	const provenance = f.createProvenanceVerifier({
		...base,
		http: input.http,
		trustPolicy: input.trustPolicy,
	});
	let registryAdapter: Pick<CdComposeAdapters, "registrySources"> = {};
	if (a.registrySources)
		registryAdapter = { registrySources: a.registrySources };
	const ciReaders = {
		readCiEvents: input.readCiEvents ?? createJournalCiEventReader(base),
		...(input.readCiArtifact
			? { readCiArtifact: input.readCiArtifact }
			: undefined),
	};
	const releaseIntake = a.releaseIntake;
	const adoptDelivery = releaseIntake
		? (delivery: ApplicationDelivery, ctx: CdContext) =>
				adoptApplicationDelivery(
					delivery,
					{
						...releaseIntake,
						readArchive: releaseIntake.readArchive ?? readArchive,
						...ciReaders,
						...base,
						artifacts,
						freight,
						releases,
						publishers,
						authorizer,
						provenance,
					},
					ctx,
				)
		: undefined;
	const drivers = f.createSubscriptionDrivers({
		...registryAdapter,
		http: input.http,
		credentials: input.credentials,
		artifacts,
		...ciReaders,
		...(input.readRailEvents
			? { readRailEvents: input.readRailEvents }
			: undefined),
	});
	const freightSourceDeps = {
		...registryAdapter,
		...base,
		ledger: freight,
		drivers,
		provenance,
		authorizer,
		webhookSecrets: input.webhookSecrets ?? input.credentials,
	};
	const sources = f.createFreightSources(
		input.webhookReceivers
			? { ...freightSourceDeps, webhookReceivers: input.webhookReceivers }
			: freightSourceDeps,
	);
	const ingest = f.createFreightIngest({
		...registryAdapter,
		...base,
		ledger: freight,
		publishers,
		provenance,
		sources,
		authorizer,
	});

	// Desired state, windows, Camp policy, inventory, placement (WP4/5/22/24).
	const desired = put("desired", f.createDesiredState({ ...base, artifacts }));
	const windows = put(
		"windows",
		f.createChangeWindows({ ...base, authorizer }),
	);
	const campPolicy = put(
		"campPolicy",
		f.createCampPolicy({ ...base, authorizer }),
	);
	const rails = put(
		"rails",
		createRailDeliveryReader({
			catalog: input.railCatalog,
			campPolicy,
			topology: input.topology,
			telemetry: sink,
			now: base.now,
		}),
	);
	const inventory = put(
		"inventory",
		f.createCampInventory({
			...base,
			topology: input.topology,
			rails,
			desired,
			authorizer,
			telemetry: sink,
			members: input.members,
		}),
	);
	const placement = put(
		"placement",
		f.createPlacementEngine({ ...base, inventory, rails, authorizer }),
	);
	const posture = put(
		"posture",
		f.createPostureService({
			...base,
			desired,
			campPolicy,
			rails,
			inventory,
			packs: a.packs,
			authorizer,
			telemetry: sink,
		}),
	);
	const shadow = put(
		"shadow",
		f.createShadowRecorder({ ...base, campPolicy, resolvePack: a.resolvePack }),
	);

	const suites = a.suites?.(scope) ?? unconfiguredSuites({ telemetry: sink });
	const healthSources = f.createHealthSources({
		http: input.verificationHttp ?? input.http,
		credentials: input.credentials,
		posture,
	});
	const verification = put(
		"verification",
		f.createVerificationEngine({
			desired,
			...base,
			sources: healthSources,
			suites,
			http: input.probeHttp ?? input.verificationHttp ?? input.http,
		}),
	);

	const lateFanout = lateBound<FanoutController>("fanout");
	const latePromotions = lateBound<PromotionService & PreviewEnvironments>(
		"promotions",
	);
	const notify = put(
		"notify",
		a.notify?.(scope) ?? unroutedNotifications({ telemetry: sink }),
	);
	const approvals = a.approvals(scope);
	const traffic =
		a.traffic?.(scope) ?? unconfiguredTraffic({ telemetry: sink });
	const rollouts = f.createRolloutOrchestrator({
		...base,
		engine: a.rolloutEngine(scope),
		traffic,
		verification,
		windows,
		desired,
		approvals,
		telemetry: sink,
	});
	const pipelines = put(
		"pipelines",
		f.createPipelineController({
			windows,
			telemetry: sink,
			...base,
			freight,
			promotions: latePromotions.ref,
			placement,
			fanout: lateFanout.ref,
			topology: input.topology,
			authorizer,
		}),
	);
	const fanout = put(
		"fanout",
		f.createFanoutController({
			...base,
			freight,
			promotions: latePromotions.ref,
			inventory,
			desired,
			windows,
			authorizer,
			telemetry: sink,
		}),
	);
	lateFanout.bind(fanout);
	const cost: FanoutCostAuthority =
		a.fanoutCost?.(scope) ??
		unconfiguredFanoutCost({ telemetry: sink, now: base.now });
	const previewHost = a.previewHost?.(scope);
	const promotionDeps: PromotionServiceDeps = {
		traffic,
		suitesConfigured: a.suites !== undefined,
		...(previewHost ? { previewReservations: previewHost } : undefined),
		...base,
		freight,
		pipelines,
		desired,
		resolver: a.resolver(scope),
		gate: a.gate(scope),
		approvals,
		rollouts,
		verification,
		runbooks: a.runbooks?.(scope) ?? unconfiguredRunbooks({ telemetry: sink }),
		suites,
		notify,
		campPolicy,
		authorizer,
		telemetry: sink,
		placed: placedCampsFrom({ fanout, placement }),
		aggregate: createFanoutAggregateGate({
			tenant: base.tenant,
			fanout,
			placement,
			topology: input.topology,
			rails,
			quote: cost.quote,
			budget: cost.budget,
			...(cost.entitlement !== undefined
				? { entitlement: cost.entitlement }
				: undefined),
			telemetry: sink,
		}),
	};
	const promotions = put("promotions", f.createPromotionService(promotionDeps));
	latePromotions.bind(promotions);
	const health = a.releaseHealth?.(scope);
	const delivery: DeliveryCommands = {};
	if (previewHost)
		delivery.reconcilePullRequest = reconcilePullRequest.bind(null, {
			host: previewHost,
			authorizer,
			promotions,
			freight,
		});
	if (health) {
		const release: ReleaseDependencies = {
			tenant: base.tenant,
			store: base.store,
			resolver: promotionDeps.resolver,
			pipelines,
			desired,
			freight,
			approvals,
			promotions,
			route: (camp: CampId) => health.route(camp),
			wait: (ms: number) => health.wait(ms),
		};

		delivery.reviewArtifactRelease = reviewArtifactRelease.bind(null, release);
		delivery.deliverArtifactRelease = deliverArtifactRelease.bind(
			null,
			release,
		);
	}

	const failover = f.createFailoverController({
		...base,
		pipelines,
		inventory,
		placement,
		fanout,
		promotions,
		desired,
		topology: input.topology,
		rails,
		traffic,
		authorizer,
		telemetry: sink,
	});

	const enrollment = f.createAgentEnrollment({
		...base,
		authorizer,
		rails,
		inventory,
		fleet: input.fleet,
		...(input.publicOrigin === undefined
			? undefined
			: { publicOrigin: input.publicOrigin }),
		...(input.agentIssuer === undefined
			? undefined
			: { agentIssuer: input.agentIssuer }),
	});
	const feed = f.createDeliveryFeedHandler({
		...base,
		...(input.releaseContent
			? { releaseContent: input.releaseContent }
			: undefined),
		desired,
		enrollment,
		artifacts,
		posture,
		inventory,
		topology: input.topology,
	});
	const releaseGate = createReleaseEnablement({
		tenant: base.tenant,
		store: base.store,
		changeAuthority: async (change, ctx) =>
			input.releaseGate?.changeAuthority(change, ctx),
		grant: async (...args) => input.releaseGate?.grant(...args),
		migration: async (cohort) => {
			if (!input.releaseGate) throw new Error("Release gate unavailable");
			return input.releaseGate.migration(cohort);
		},
	});
	const telemetryDeps = {
		...base,
		sink,
		...(input.releaseSignals
			? { releaseSignals: input.releaseSignals }
			: undefined),
	};
	const telemetry = f.createCdTelemetry(telemetryDeps);
	const drift = a.drift(scope);

	function createReconciler(
		r: Parameters<ContinuousDelivery["createReconciler"]>[0],
	): CampReconciler {
		const realizer = a.realizer(r.mode, scope);
		if (realizer === undefined) {
			emitMetrics(sink, [
				{
					name: COMPOSE_METRICS.failures,
					kind: "counter",
					value: 1,
					unit: "1",
					atMs: base.now(),
					attributes: {
						"hobo.cd.compose.code": "compose-realizer-missing",
						"hobo.cd.reconciler.mode": reconcilerModeName(r.mode),
					},
				},
			]);
			throw new ComposeError(
				"compose-realizer-missing",
				`no realizer for ${reconcilerModeName(r.mode)} reconciler ${r.reconcilerId}`,
				r.reconcilerId,
			);
		}
		const transport: ReconcilerTransport =
			r.transport ??
			f.createInProcessTransport({
				...base,
				desired,
				posture,
				topology: input.topology,
			});
		const reconcilerDeps = {
			...base,
			reconcilerId: r.reconcilerId,
			mode: r.mode,
			campIds: r.campIds,
			holderId: r.holderId,
			transport,
			realizer,
			drift,
			telemetry: sink,
		};
		return f.createCampReconciler(
			a.diagnostics
				? { diagnostics: a.diagnostics, ...reconcilerDeps }
				: reconcilerDeps,
		);
	}

	emitMetrics(sink, [
		{
			name: COMPOSE_METRICS.modules,
			kind: "gauge",
			value: Object.keys(built).length,
			unit: "1",
			atMs: base.now(),
			attributes: { "hobo.tenant": base.tenant },
		},
	]);

	return Object.freeze({
		freight,
		releases,
		releaseGate,
		ingest,
		publishers,
		sources,
		artifacts,
		desired,
		deltas: desired,
		pipelines,
		windows,
		promotions,
		rollouts,
		verification,
		enrollment,
		feed,
		telemetry,
		authorizer,
		inventory,
		placement,
		fanout,
		failover,
		campPolicy,
		posture,
		createReconciler,
		sink,
		...(adoptDelivery ? { adoptDelivery } : undefined),
		topology: input.topology,
		rails,
		shadow,
		postureSeries: posture,
		scope,
		engines: engineRegistry,
		...delivery,
	});
}

export function conductorFor(
	cd: ContinuousDelivery,
	input: Readonly<{
		campIds: readonly CampId[];
		holderId: string;
		reconcilerId?: ReconcilerId;
		transport?: ReconcilerTransport;
	}>,
): CampReconciler {
	const options = {
		mode: ReconcilerMode.CONDUCTOR,
		reconcilerId:
			input.reconcilerId ?? (`conductor:${input.holderId}` as ReconcilerId),
		campIds: input.campIds,
		holderId: input.holderId,
	};
	return input.transport === undefined
		? cd.createReconciler(options)
		: cd.createReconciler({ ...options, transport: input.transport });
}

export async function reconcileWithLease(
	cd: ComposedContinuousDelivery,
	lease: ReconcilerLease,
	ctx: CdContext,
) {
	const { campId, holderId, reconcilerId } = lease;
	const { base } = cd.scope;
	if (base.tenant !== ctx.tenant || !ctx.tenant || ctx.signal?.aborted)
		throw new Error("Invalid Camp reconciliation context");
	const transport = createInProcessTransport({
		...base,
		desired: cd.desired,
		posture: cd.posture,
		topology: cd.topology,
	});
	const conductor = conductorFor(cd, {
		campIds: [campId],
		holderId,
		reconcilerId,
		transport: {
			...transport,
			async claim(input) {
				if (
					input.campId !== campId ||
					input.holderId !== holderId ||
					input.reconcilerId !== reconcilerId ||
					lease.expiresAtMs <= ctx.now()
				)
					throw new Error("Invalid Camp lease");
				return transport.renew(lease);
			},
			async release() {},
		},
	});
	return conductor.reconcileOnce(campId, ctx);
}

/** The default retention policy (D18): CD_DEFAULTS applied to every Bindle (empty bindle). */
export function defaultRetention(bindle = ""): RetentionPolicyRecord {
	return create(RetentionPolicyRecordSchema, {
		bindle,
		keepPerCamp: CD_DEFAULTS.retentionKeepPerCamp,
		keepUnpromotedMs: BigInt(CD_DEFAULTS.retentionKeepUnpromotedMs),
		blobGraceMs: BigInt(CD_DEFAULTS.retentionBlobGraceMs),
		legalHoldLabels: [],
	});
}
