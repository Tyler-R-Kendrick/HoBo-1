/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/no-runtime-typeof -- SAFETY: tests read the deps a recording fake factory captured; casts select the member under test. */
import { beforeEach, describe, expect, it } from "vitest";
import { ReconcilerMode } from "../../src/_generated/cd_pb.js";
import { ComposeError } from "../../src/compose/errors.js";
import {
	type CdComposeInput,
	COMPOSE_METRICS,
	conductorFor,
	defaultRetention,
	wireContinuousDelivery,
} from "../../src/compose/wire.js";
import { CD_DEFAULTS, CD_EVENTS } from "../../src/events.js";
import type {
	CdFactories,
	ReconcilerId,
	ReconcilerTransport,
} from "../../src/ports.js";
import {
	createPreviewHost,
	createPromotionService,
} from "../../src/promotion/index.js";
import {
	defineReleaseCanaries,
	digest,
	resolvedFor,
} from "../promotion/doubles.js";
import { harness } from "../promotion/harness.js";
import { APPROVER, fid, HOUR, TENANT } from "../promotion/store.js";
import { FakeTraffic } from "../rollout/fakes.js";
import { releaseFixture } from "../rollout/release-fixture.js";
import {
	asCamp,
	base,
	bindings,
	type CallLog,
	camp,
	DIGEST_A,
	type FactoryCall,
	fakeAdapters,
	fakeFactories,
	fakeTopology,
	MODULE_OF,
	recordingModule,
	recordingSink,
	staticCatalog,
} from "./fakes.js";

function input(
	log: CallLog,
	calls: FactoryCall[],
	over: Partial<CdComposeInput> = {},
): CdComposeInput {
	return {
		base: base(),
		factories: fakeFactories(log, calls),
		adapters: fakeAdapters(log),
		http: async () => {
			throw new Error("no network in compose tests");
		},
		credentials: { resolve: async () => ({}) },
		artifactStore: { backend: "memory" },
		trustPolicy: {},
		policyPack: {} as never,
		topology: fakeTopology([camp("c1")]),
		railCatalog: staticCatalog([]),
		telemetry: recordingSink(),
		...over,
	};
}

function argsOf(calls: readonly FactoryCall[], factory: keyof CdFactories) {
	const call = calls.find((c) => c.factory === factory);
	if (!call) throw new Error(`${factory} was not called`);
	return call.args[0] as Record<string, unknown>;
}

describe("wireContinuousDelivery", () => {
	let log: CallLog;
	let calls: FactoryCall[];
	beforeEach(() => {
		log = [];
		calls = [];
		bindings.clear();
	});

	it("separates verification probe traffic from provider and health traffic", () => {
		const providerHttp: CdComposeInput["http"] = async () => {
			throw new Error("provider");
		};
		const probeHttp: CdComposeInput["http"] = async () => {
			throw new Error("probe");
		};
		wireContinuousDelivery(
			input(log, calls, { http: providerHttp, probeHttp }),
		);
		expect(argsOf(calls, "createHealthSources").http).toBe(providerHttp);
		expect(argsOf(calls, "createVerificationEngine").http).toBe(probeHttp);
	});

	it("uses the host transport for probes when no separate transport is supplied", () => {
		const providerHttp: CdComposeInput["http"] = async () => {
			throw new Error("provider");
		};
		wireContinuousDelivery(input(log, calls, { http: providerHttp }));
		expect(argsOf(calls, "createVerificationEngine").http).toBe(providerHttp);
	});

	it("keeps the verification transport for health sources when a probe transport is supplied", () => {
		const verificationHttp: CdComposeInput["http"] = async () => {
			throw new Error("verification");
		};
		const probeHttp: CdComposeInput["http"] = async () => {
			throw new Error("probe");
		};
		wireContinuousDelivery(input(log, calls, { verificationHttp, probeHttp }));
		expect(argsOf(calls, "createHealthSources").http).toBe(verificationHttp);
		expect(argsOf(calls, "createVerificationEngine").http).toBe(probeHttp);
	});

	it("binds every module factory exactly once (service and agent transport are host-side)", () => {
		wireContinuousDelivery(input(log, calls));
		const hostSide = new Set<keyof CdFactories>([
			"createCdService",
			"createHttpTransport",
			"createCampReconciler",
			"createInProcessTransport",
			// An explicit telemetry sink was supplied.
			"createTelemetrySink",
		]);
		for (const factory of Object.keys(MODULE_OF) as (keyof CdFactories)[]) {
			const n = calls.filter((c) => c.factory === factory).length;
			expect(`${factory}:${n}`).toBe(
				`${factory}:${hostSide.has(factory) ? 0 : 1}`,
			);
		}
	});

	it("routes verification HTTP separately while retaining provider HTTP", () => {
		const providerHttp: CdComposeInput["http"] = async () => ({
			status: 200,
			headers: {},
			body: "provider",
		});
		const verificationHttp: CdComposeInput["http"] = async () => ({
			status: 404,
			headers: {},
			body: "probe",
		});
		wireContinuousDelivery(
			input(log, calls, { http: providerHttp, verificationHttp }),
		);
		expect(argsOf(calls, "createHealthSources").http).toBe(verificationHttp);
		expect(argsOf(calls, "createVerificationEngine").http).toBe(
			verificationHttp,
		);
		expect(argsOf(calls, "createArtifactVerifier").http).toBe(providerHttp);
	});

	it("binds the preview sweeper and reviewed releases to the composed Station", async () => {
		const h = harness();
		const traffic = new FakeTraffic();
		const host = createPreviewHost(
			h.store,
			{
				head: async () => ({
					state: "open",
					commit: "a".repeat(40),
					trusted: true,
				}),
				observe: async () => ({
					state: "pending",
					published: false,
					residualMicros: 0,
				}),
				publishIfCurrent: async () => false,
				bindSynthetic: async () => {
					throw new Error("No built Freight");
				},
				release: async () => "released",
			},
			h.ctx(),
		);
		const initial = input(log, calls);
		const policy = {
			...defineReleaseCanaries(h.pipelines),
			preview: asCamp("preview"),
			staging: asCamp("stage"),
			production: asCamp("prod"),
			digest: digest("b"),
			freightId: fid("f1"),
			compatibility: "unchanged" as const,
			waitMs: 5000,
			minHealthy: 2,
			maxAgeMs: 4000,
			deadlineMs: h.clock.now() + HOUR,
		};
		h.freight.add("f0", { artifactDigest: digest("a") });
		h.freight.add("f1", { artifactDigest: policy.digest });
		h.desired.seed("preview", "f1", resolvedFor("preview", "alpha", "f1"));
		h.desired.seed("stage", "f0", resolvedFor("stage", "alpha", "f0"));
		const cd = wireContinuousDelivery({
			...initial,
			base: { store: h.store, tenant: TENANT, now: h.clock.now },
			factories: {
				...initial.factories,
				createCdAuthorizer: () => h.authorizer,
				createFreightLedger: () => h.freight,
				createDesiredState: () => h.desired,
				createRolloutOrchestrator: () => h.rollouts,
				createPipelineController: () => h.pipelines,
				createCampPolicy: () => h.campPolicy,
				createVerificationEngine: () => h.verification,
				createPromotionService: (deps) => {
					expect(deps).toHaveProperty("previewReservations", host);
					return createPromotionService(deps);
				},
			},
			adapters: {
				...initial.adapters,
				approvals: () => h.approvals,
				resolver: () => h.resolver,
				gate: () => h.gate,
				runbooks: () => h.runbooks,
				notify: () => h.notify,
				suites: () => h.suites,
				previewHost: () => host,
				traffic: () => traffic,
				releaseHealth: ({ desired }) => ({
					async route(c) {
						const set = await desired.current(c);
						if (!set) return;
						return {
							setId: set.setId,
							digest: set.freightId === "f1" ? policy.digest : digest("a"),
							observedAtMs: h.clock.now(),
							healthy: true,
							consecutive: 2,
						};
					},
					async wait(ms) {
						h.clock.advance(ms);
					},
				}),
			},
		});
		if (
			!cd.reconcilePullRequest ||
			!cd.reviewArtifactRelease ||
			!cd.deliverArtifactRelease
		)
			throw new Error("Delivery adapters unavailable");
		const response = await cd.reconcilePullRequest(
			{
				tenant: TENANT,
				repository: "acme/shop",
				sourceCampId: asCamp("sandbox"),
				zone: "preview.hobo.test",
				ttlMs: HOUR,
				limitMicros: 200,
				maximumPerLaunchMicros: 100,
			},
			{ pull: 1 },
			h.ctx(),
		);
		expect(response.reason).toBe("awaiting-build");
		const reviewed = await cd.reviewArtifactRelease(policy, "staging", h.ctx());
		if (reviewed.state !== "review") throw new Error(reviewed.reason);
		expect(
			(
				await h.approvals.decide(
					{ requestId: reviewed.requestId, approve: true },
					h.ctx(APPROVER),
				)
			).ok,
		).toBe(true);
		traffic.offeringsByCamp.set("stage", []);
		expect(
			await cd.deliverArtifactRelease(reviewed.review, h.ctx()),
		).toMatchObject({ state: "held", reason: "promotion-refused" });
		expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(0);
		traffic.offeringsByCamp.delete("stage");
		expect(
			await cd.deliverArtifactRelease(reviewed.review, h.ctx()),
		).toMatchObject({ state: "promoted", routeDigest: policy.digest });
		expect(h.store.events(CD_EVENTS.EnvPromoted)).toHaveLength(1);
	});

	it("exposes every ContinuousDelivery member on the facade", () => {
		const cd = wireContinuousDelivery(input(log, calls));
		expect(cd.reconcilePullRequest).toBeUndefined();
		expect(cd.reviewArtifactRelease).toBeUndefined();
		expect(cd.deliverArtifactRelease).toBeUndefined();
		for (const key of [
			"freight",
			"ingest",
			"publishers",
			"sources",
			"artifacts",
			"desired",
			"deltas",
			"pipelines",
			"windows",
			"promotions",
			"rollouts",
			"verification",
			"enrollment",
			"feed",
			"telemetry",
			"authorizer",
			"inventory",
			"placement",
			"fanout",
			"failover",
			"campPolicy",
			"posture",
			"engines",
		] as const) {
			expect(cd[key], key).toBeDefined();
		}
		expect(cd.deltas).toBe(cd.desired);
		expect(cd.postureSeries).toBe(cd.posture);
		expect(cd.engines.names()).toEqual([]);
	});

	it("closes the pipelines ⇄ promotions and fan-out → promotions cycles with forwarding references", async () => {
		const cd = wireContinuousDelivery(input(log, calls));
		const viaPipelines = argsOf(calls, "createPipelineController")
			.promotions as typeof cd.promotions;
		const viaFanout = argsOf(calls, "createFanoutController")
			.promotions as typeof cd.promotions;
		const fanoutViaPipelines = argsOf(calls, "createPipelineController")
			.fanout as typeof cd.fanout;
		await viaPipelines.list();
		await viaFanout.tick({} as never);
		await fanoutViaPipelines.halt("f" as never, "r", {} as never);
		expect(log).toEqual(["promotions.list", "promotions.tick", "fanout.halt"]);
		expect(argsOf(calls, "createPromotionService").pipelines).toBe(
			cd.pipelines,
		);
	});

	it("hands each factory the composed modules it depends on", () => {
		const cd = wireContinuousDelivery(input(log, calls));
		const promotion = argsOf(calls, "createPromotionService");
		expect(promotion.freight).toBe(cd.freight);
		expect(promotion.desired).toBe(cd.desired);
		expect(promotion.campPolicy).toBe(cd.campPolicy);
		expect(promotion.authorizer).toBe(cd.authorizer);
		expect(argsOf(calls, "createFreightIngest").sources).toBe(cd.sources);
		expect(argsOf(calls, "createFreightSources").webhookSecrets).toBeDefined();
		expect(argsOf(calls, "createHealthSources").posture).toBe(cd.posture);
		expect(argsOf(calls, "createDeliveryFeedHandler").enrollment).toBe(
			cd.enrollment,
		);
		expect(argsOf(calls, "createFailoverController").fanout).toBe(cd.fanout);
		expect(argsOf(calls, "createCampInventory").rails).toBe(cd.rails);
		const verifier = argsOf(calls, "createFreightLedger").artifacts;
		expect(verifier).not.toBe(cd.artifacts);
	});

	it("binds agent proofs to the configured service origin", () => {
		const fleet = {} as never;
		const agentIssuer = { issuerUrl: "https://cd.example.test" } as never;
		wireContinuousDelivery(
			input(log, calls, {
				publicOrigin: "https://cd.example.test",
				fleet,
				agentIssuer,
			}),
		);
		expect(argsOf(calls, "createAgentEnrollment").publicOrigin).toBe(
			"https://cd.example.test",
		);
		expect(argsOf(calls, "createAgentEnrollment").fleet).toBe(fleet);
		expect(argsOf(calls, "createAgentEnrollment").agentIssuer).toBe(
			agentIssuer,
		);
	});

	it("binds the placed-Camps reader and the fan-out aggregate gate into the promotion service (D20, D21)", async () => {
		wireContinuousDelivery(
			input(log, calls, {
				adapters: fakeAdapters(log, {
					fanoutCost: () => ({
						quote: async () => 1,
						budget: async () => ({ limit: 10, used: 0 }),
					}),
				}),
			}),
		);
		const promotion = argsOf(calls, "createPromotionService");
		expect(typeof promotion.placed).toBe("function");
		expect(promotion.aggregate).toHaveProperty("evaluate");
	});

	it("passes the CI and Rail readers to the subscription drivers (CI bridge, C15)", () => {
		const readCiEvents = async function* () {};
		const readRailEvents = async function* () {};
		wireContinuousDelivery(input(log, calls, { readCiEvents, readRailEvents }));
		const drivers = argsOf(calls, "createSubscriptionDrivers");
		expect(drivers.readCiEvents).toBe(readCiEvents);
		expect(drivers.readRailEvents).toBe(readRailEvents);
		expect(drivers).not.toHaveProperty("readCiArtifact");
	});

	it("falls back to fail-closed traffic, runbooks, suites and notify when the host configures none", async () => {
		wireContinuousDelivery(input(log, calls));
		const rollouts = argsOf(calls, "createRolloutOrchestrator");
		const traffic = rollouts.traffic as {
			offerings(c: string): Promise<unknown[]>;
		};
		expect(await traffic.offerings("c1")).toEqual([]);
		const promotion = argsOf(calls, "createPromotionService");
		const runbooks = promotion.runbooks as {
			run(
				i: unknown,
				c: unknown,
			): Promise<{ ok: boolean; reasons: { code: string }[] }>;
		};
		const out = await runbooks.run({ path: "rb", args: {} }, { now: () => 1 });
		expect(out.ok).toBe(false);
		expect(out.reasons[0]?.code).toBe("compose-runbook-unconfigured");
	});

	it("defaults reviewed releases to no lease or provider write and binds configured diagnostics to the sink", async () => {
		const f = await releaseFixture();
		const sink = recordingSink();
		const releaseSignals = { diagnostics: async () => true };
		const cd = wireContinuousDelivery(
			input(log, calls, {
				base: { tenant: f.ctx.tenant, store: f.ports.store, now: f.time.now },
				telemetry: sink,
				releaseSignals,
			}),
		);
		const guarded = cd.releaseGate.controller(f.plan, f.ports);
		const step = f.plan.assignments[0];
		if (!step) throw new Error("Missing assignment");
		await expect(guarded.lease(step, f.ctx)).rejects.toThrow();
		expect((await cd.releaseGate.simulate(f.plan, step, f.ctx)).ok).toBe(false);
		expect(argsOf(calls, "createCdTelemetry").sink).toBe(sink);
		expect(argsOf(calls, "createCdTelemetry").releaseSignals).toBe(
			releaseSignals,
		);
		expect(f.sent).toHaveLength(0);
	});
	it("uses the telemetry factory sink when no sink is supplied", () => {
		const { telemetry: _drop, ...rest } = input(log, calls);
		wireContinuousDelivery({
			...rest,
			telemetryEndpoint: "https://otel.example/v1",
		});
		expect(argsOf(calls, "createTelemetrySink").endpoint).toBe(
			"https://otel.example/v1",
		);
	});

	it("emits the composed module count through TelemetrySink", async () => {
		const sink = recordingSink();
		wireContinuousDelivery(input(log, calls, { telemetry: sink }));
		await Promise.resolve();
		const point = sink.points.find((p) => p.name === COMPOSE_METRICS.modules);
		expect(point?.value).toBeGreaterThan(15);
	});

	it("refuses an adapter that reads a module built after it (compose-scope-unbuilt)", () => {
		expect(() =>
			wireContinuousDelivery(
				input(log, calls, {
					adapters: fakeAdapters(log, {
						approvals: (s) => {
							void s.promotions;
							return recordingModule("approvals", log);
						},
					}),
				}),
			),
		).toThrowError(/compose-scope-unbuilt/);
	});

	describe("createReconciler", () => {
		it("builds a conductor over the in-process transport and the mode's realizer", () => {
			const cd = wireContinuousDelivery(input(log, calls));
			conductorFor(cd, { campIds: [asCamp("c1")], holderId: "h1" });
			const transport = argsOf(calls, "createInProcessTransport");
			expect(transport.desired).toBe(cd.desired);
			expect(transport.posture).toBe(cd.posture);
			const r = argsOf(calls, "createCampReconciler");
			expect(r.mode).toBe(ReconcilerMode.CONDUCTOR);
			expect(r.reconcilerId).toBe("conductor:h1");
			expect(r.campIds).toEqual(["c1"]);
		});

		it("uses an explicit transport (agent mode) instead of the in-process one", () => {
			const cd = wireContinuousDelivery(input(log, calls));
			const transport = recordingModule<ReconcilerTransport>("http", log);
			cd.createReconciler({
				mode: ReconcilerMode.AGENT,
				reconcilerId: "agent-1" as ReconcilerId,
				campIds: [asCamp("c1")],
				holderId: "h1",
				transport,
			});
			expect(calls.some((c) => c.factory === "createInProcessTransport")).toBe(
				false,
			);
			expect(argsOf(calls, "createCampReconciler").transport).toBe(transport);
		});

		it("passes a conductor's explicit transport without changing its identity", () => {
			const cd = wireContinuousDelivery(input(log, calls));
			const transport = recordingModule<ReconcilerTransport>("bounded", log);
			conductorFor(cd, { campIds: [asCamp("c1")], holderId: "h1", transport });
			expect(calls.some((c) => c.factory === "createInProcessTransport")).toBe(
				false,
			);
			const r = argsOf(calls, "createCampReconciler");
			expect(r.mode).toBe(ReconcilerMode.CONDUCTOR);
			expect(r.reconcilerId).toBe("conductor:h1");
			expect(r.campIds).toEqual(["c1"]);
			expect(r.transport).toBe(transport);
		});

		it("refuses a mode with no realizer with a typed code, remediation and metric", async () => {
			const sink = recordingSink();
			const cd = wireContinuousDelivery(
				input(log, calls, {
					telemetry: sink,
					adapters: fakeAdapters(log, { realizer: () => undefined }),
				}),
			);
			let error: unknown;
			try {
				conductorFor(cd, { campIds: [asCamp("c1")], holderId: "h1" });
			} catch (e) {
				error = e;
			}
			expect(error).toBeInstanceOf(ComposeError);
			expect((error as ComposeError).code).toBe("compose-realizer-missing");
			expect((error as ComposeError).remediation).toMatch(/--simulate/);
			await Promise.resolve();
			expect(sink.points.some((p) => p.name === COMPOSE_METRICS.failures)).toBe(
				true,
			);
		});
	});

	it("resolves a Camp's Rail through its enforced binding first", async () => {
		bindings.set("c1", { enforcedRailDigest: DIGEST_A });
		const cd = wireContinuousDelivery(
			input(log, calls, {
				railCatalog: staticCatalog([
					{
						railId: "r1",
						railDigest: DIGEST_A,
						stationId: "st1",
						status: "approved",
						delivery: { campSets: ["prod"] },
					},
				]),
			}),
		);
		const record = await cd.rails.forCamp(asCamp("c1"));
		expect(record?.campSets).toEqual(["prod"]);
	});

	it("defaultRetention applies CD_DEFAULTS (D18)", () => {
		const r = defaultRetention("web");
		expect(r.bindle).toBe("web");
		expect(r.keepPerCamp).toBe(CD_DEFAULTS.retentionKeepPerCamp);
		expect(r.keepUnpromotedMs).toBe(
			BigInt(CD_DEFAULTS.retentionKeepUnpromotedMs),
		);
		expect(r.blobGraceMs).toBe(BigInt(CD_DEFAULTS.retentionBlobGraceMs));
	});
});
