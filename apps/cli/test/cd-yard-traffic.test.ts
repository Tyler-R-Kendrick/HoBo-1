import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { camp } from "@hobo/camps";
import {
	CD_DEFAULTS,
	CD_RAMP_DEFAULTS,
	PromotionState,
	ReconcileStatus,
	RolloutStrategy,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { ROLLOUT_LEDGER } from "@hobo/cd-core/rollout";
import {
	allowDecision,
	parseApplyResult,
	parseTenantId,
	type RoutingPlan,
	type TrafficRoutingPort,
} from "@hobo/core";
import { junction } from "@hobo/junctions";
import { type RoutingTopology, synthesizeRoutingPlan } from "@hobo/stations";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import { empty } from "effect/Layer";
import { expect, it, onTestFinished } from "vitest";
import { packageApplication } from "../src/cd-application.js";
import type { ModuleImporter } from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import type { YardDelivery, YardObservation } from "../src/cd-yard-contract.js";
import { reviewedYardRollout } from "../src/cd-yard-status.js";
import {
	YARD_SERVING_SUITE,
	type YardTraffic,
	yardServing,
} from "../src/cd-yard-traffic.js";

const tenantId = parseTenantId("acme");
const stationId = "ops";
const service = "checkout";
const campId = campIdOf("edge", "production");

async function setup(mode: "reviewed" | "in-place" | "standard" = "standard") {
	const reviewed = mode === "reviewed";
	const home = await mkdtemp(join(tmpdir(), "hobo-traffic-"));
	const file = join(home, "grants.json");
	let now = Date.UTC(2026, 0, 9);
	const productId = "local.container/v1";
	const targets = new Map<string, YardObservation>();
	const scope = (name: string) =>
		registerProviderYard(
			yard(name, {
				provider: "local",
				regions: ["local"],
				camps: [camp("production")],
				bindings: [
					{
						profile: "runtime.container/v1",
						productId,
						properties: { resource: name },
					},
				],
			}),
			{
				providers: () => empty,
				mappings: {
					container: {
						build() {
							throw new Error("Unexpected build.");
						},
					},
				},
			},
		);
	const edge = scope("edge");
	const yards = [edge, scope("other")];
	const delivery: YardDelivery = {
		yard: edge,
		productId,
		mode: "prebuilt",
		kinds: ["oci"],
		prepare({ app, artifactDigest }) {
			const physicalId =
				mode === "in-place" ? "revision-1" : `revision-${app.spec.version}`;
			return {
				observe: async () => targets.get(physicalId),
				apply: async () => {
					targets.set(physicalId, { physicalId, artifactDigest, ready: true });
					return physicalId;
				},
			};
		},
	};
	const policyDecision = allowDecision("test", {
		subject: { identity: "station", tenantId, tags: [] },
		action: "routing.plan",
		resource: { kind: "service", id: service, tenantId },
	});
	const backends = ["revision-1", "revision-2"].map((id) => ({
		id,
		service,
		healthy: true,
	}));
	const topology: RoutingTopology = { service, tenantId, stationId, backends };
	const initial = synthesizeRoutingPlan({
		topology: {
			...topology,
			backends: [{ id: "revision-1", service, healthy: true, weight: 100 }],
		},
		policyDecision,
		now: new Date(now).toISOString(),
		planId: "initial",
		weightStrategy: "static",
	});
	if (initial.kind !== "plan") throw new Error("No incumbent.");
	let current = initial.plan;
	let activeId = current.planId;
	let delayed: RoutingPlan | undefined;
	const shifts: number[] = [];
	const checkpoints: string[] = [];
	const state = {
		healthy: true,
		substitute: false,
		lostAck: false,
		stale: false,
		staleRules: false,
		race: false,
		changedValidation: false,
		changedRollout: false,
		takeover: false,
		delayDispatch: false,
		stuckRollback: false,
		max: 100,
	};
	const port: TrafficRoutingPort = {
		provider: "simple",
		async apply(plan: RoutingPlan) {
			shifts.push(
				plan.backends.find((b) => b.id === "revision-2")?.weight ?? 0,
			);
			if (state.delayDispatch) {
				delayed = plan;
				throw new Error("Unknown dispatch outcome.");
			}
			activeId = plan.planId;
			if (!state.stuckRollback) current = plan;
			if (state.staleRules)
				current = {
					...current,
					intent: { ...current.intent, rules: initial.plan.intent.rules },
				};
			if (state.lostAck) throw new Error("No acknowledgement.");
			return parseApplyResult({
				planId: plan.planId,
				provider: "simple",
				realized: "full",
				appliedRules: 1,
				notes: [],
				capabilities: ["weighted-backends"],
			});
		},
		async status(planId) {
			return {
				planId,
				active: activeId === planId,
				realized: activeId === planId ? "full" : "none",
				notes: [],
			};
		},
	};
	const traffic: YardTraffic = {
		id: "revision-service",
		yard: edge,
		provider: "simple",
		resource: "application",
		offerings: ["lb.weighted"],
		routing: async ({ stable, candidate }) => {
			const resolve = (hash: string) => {
				const id = backends.find(
					(b) => sha256Digest(Buffer.from(b.id)) === hash,
				)?.id;
				if (!id) throw new Error("Unknown revision.");
				return id;
			};
			return {
				port,
				topology,
				policyDecision,
				incumbentPlan: state.stale ? initial.plan : current,
				consecutiveFailuresToRollback: 1,
				offerings: ["lb.weighted"],
				precondition: {
					validation: {
						status: "validated",
						changeId:
							state.changedValidation && checkpoints.length
								? stable.setId
								: candidate.setId,
					},
				},
				stableBackendId: resolve(stable.physicalIdHash),
				candidateBackendId: state.substitute
					? "wrong"
					: resolve(candidate.physicalIdHash),
				beforeApply: async (plan, phase) => {
					checkpoints.push(plan.planId);
					if (state.race) activeId = plan.planId;
					if (state.changedRollout) {
						const streamId = ROLLOUT_LEDGER.stream(
							plan.planId.split(":")[0] ?? "",
						);
						let expectedSeq = 0;
						for await (const event of runtime.store.read(streamId))
							expectedSeq = event.seq;
						const at = new Date(now).toISOString();
						await runtime.store.append(
							streamId,
							[
								{
									type: ROLLOUT_LEDGER.held,
									data: { reason: { code: "review" }, at },
								},
								{ type: ROLLOUT_LEDGER.released, data: { at } },
							],
							{ expectedSeq, tenant: tenantId, actor: runtime.ctx.principal },
						);
						state.changedRollout = false;
					}
					if (state.takeover && phase === "restore") {
						current = initial.plan;
						activeId = current.planId;
					}
				},
				healthGate: async ({ backendId, plan }) => ({
					healthy:
						backendId === "revision-1" ||
						(state.healthy && (shifts.at(-1) ?? 0) <= state.max),
					observedAt: new Date(now).toISOString(),
					backendId,
					planId: plan.planId,
					observationId: plan.planId,
				}),
				restorationHealthGate: async ({ backendId, plan }) => ({
					healthy: true,
					observedAt: new Date(now).toISOString(),
					backendId,
					planId: plan.planId,
					observationId: plan.planId,
				}),
			};
		},
	};
	const importModule: ModuleImporter = async () => ({
		station: defineStation(stationId, {
			yards,
			isolation: { tenant: tenantId },
		}),
		junctions: [junction("link", { yards })],
		deliveries: [delivery],
		traffic: [traffic],
	});
	const open = async () => {
		const result = await openCdRuntime({
			home,
			cwd: home,
			env: {
				HOBO_STATION: stationId,
				HOBO_TENANT: tenantId,
				HOBO_CD_APPLICATION_TARGETS: file,
			},
			simulate: false,
			deliveryHooks: {
				suites: () => ({
					async run(input) {
						expect(input.suite).toBe("app-smoke");
						return { ok: true, value: {} };
					},
				}),
			},
			topologyFiles: ["station.ts"],
			importModule,
			now: () => now,
		});
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value;
	};
	let runtime = await open();
	let conductor = runtime.conductor([campId]);
	const route = {
		yard: edge,
		members: yards,
		junction: "link",
		deliveries: [delivery],
		traffic,
	};
	async function desiredSet() {
		const set = await runtime.cd.desired.current(campId);
		if (!set) throw new Error("Missing desired Set");
		return set;
	}
	onTestFinished(async () => {
		await runtime.close();
		await rm(home, { recursive: true, force: true });
	});
	const allowed: string[] = [];
	async function deploy(version: string, strategy: string) {
		const entry = "image.ref";
		await writeFile(
			join(home, entry),
			`registry.example.test/app@sha256:${version.repeat(64)}`,
		);
		const { cd, ctx, host } = runtime;
		const manifest = await packageApplication(
			{
				schemaVersion: "hobo.application/v1",
				bindle: service,
				kind: "oci",
				entry,
				version,
				platform: "linux",
				arch: "x64",
				files: [entry],
			},
			join(home, "application.json"),
			cd,
			ctx,
		);
		const result = await cd.ingest.manifest({ manifest }, ctx);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		allowed.push(result.value.freightId);
		await writeFile(
			file,
			JSON.stringify([
				{
					camp: campId,
					tenant: tenantId,
					bindle: service,
					allowed,
					delivery: {
						type: "yard",
						station: stationId,
						junction: "link",
						yard: edge.name,
					},
				},
			]),
			{ mode: 0o600 },
		);
		const promotion = await runCdDeploySubcommand(
			host,
			["promote", result.value.alias],
			{
				camp: campId,
				strategy,
				format: "json",
				...(strategy === "canary" && { pipeline: "shipping", node: "live" }),
			},
		);
		expect(promotion.ok, JSON.stringify(promotion)).toBe(true);
		await cd.promotions.tick(ctx);
		await cd.rollouts.tick(ctx);
		if (mode === "in-place" && version === "2") {
			const prior = targets.get("revision-1");
			await reconcile(ReconcileStatus.BLOCKED);
			expect(targets.get("revision-1")).toEqual(prior);
			return;
		}
		await reconcile();
		if (reviewed) {
			const set = await desiredSet();
			expect(await yardServing(cd.scope, route, set, true)).toBe(
				version === "1",
			);
			const resolved = await cd.desired.resolved(set);
			if (version === "1") {
				await expect(
					reviewedYardRollout(cd, route, resolved, service, set, false),
				).rejects.toThrow("one registered pipeline node");
			} else {
				const base = (await cd.desired.history(campId, 2))[1];
				expect(
					await reviewedYardRollout(cd, route, resolved, service, base, false),
				).toMatchObject({
					request: {
						pipeline: "shipping",
						node: "live",
						strategy: RolloutStrategy.CANARY,
					},
					digest: expect.stringMatching(/^sha256:/u),
				});
			}
		}
	}
	async function reconcile(expected = ReconcileStatus.CONVERGED) {
		const report = await conductor.reconcileOnce(campId, runtime.ctx);
		expect(report.status, JSON.stringify(report.reasons)).toBe(expected);
	}
	async function tick() {
		const { cd, ctx } = runtime;
		await cd.inventory.tick(ctx);
		await cd.rollouts.tick(ctx);
		now += CD_DEFAULTS.verificationWindowMs;
		await cd.verification.tick(ctx);
		await cd.rollouts.tick(ctx);
		await cd.promotions.tick(ctx);
		const promotion = (await cd.promotions.list({ campId }))[0];
		if (
			reviewed &&
			promotion?.state === PromotionState.PROMOTED &&
			shifts.length
		) {
			expect(await yardServing(cd.scope, route, await desiredSet(), true)).toBe(
				true,
			);
			state.stale = true;
			expect(await yardServing(cd.scope, route, await desiredSet(), true)).toBe(
				false,
			);
			state.stale = false;
		}
		return promotion;
	}
	async function restart() {
		await runtime.close();
		runtime = await open();
		conductor = runtime.conductor([campId]);
	}
	async function rollback(expected = ReconcileStatus.CONVERGED) {
		const result = await runCdDeploySubcommand(runtime.host, ["rollback"], {
			camp: campId,
			reason: "restore",
			format: "json",
		});
		expect(result.ok, JSON.stringify(result)).toBe(true);
		await reconcile(expected);
		if (reviewed)
			expect(
				await yardServing(runtime.cd.scope, route, await desiredSet(), true),
			).toBe(true);
	}
	await deploy("1", "all-at-once");
	expect((await tick())?.state).toBe(PromotionState.PROMOTED);
	const pipelineFile = join(home, "pipeline.json");
	await writeFile(
		pipelineFile,
		JSON.stringify({
			schemaVersion: "hobo.cd.pipeline/v1",
			name: "shipping",
			bindle: service,
			nodes: [
				{
					strategy: "ROLLOUT_STRATEGY_CANARY",
					verification: {
						suites: [{ suite: reviewed ? YARD_SERVING_SUITE : "app-smoke" }],
					},
					name: "live",
					campIds: [campId],
					fromSources: ["origin:manifest"],
				},
			],
		}),
	);
	const applied = await runCdDeploySubcommand(
		runtime.host,
		["pipeline", "apply"],
		{ file: pipelineFile, format: "json" },
	);
	expect(applied.ok, JSON.stringify(applied)).toBe(true);
	await deploy("2", "canary");
	async function receipts() {
		const result = [];
		for await (const { event } of runtime.store.readAll({
			tenant: tenantId,
			filter: { type: "cd.YardTrafficRestored" },
		}))
			result.push(event.data);
		return result;
	}
	return {
		state,
		replacePlanOwner() {
			current = { ...current, planId: initial.plan.planId };
			activeId = current.planId;
		},
		completeDispatch() {
			if (!delayed) throw new Error("Missing delayed traffic request.");
			current = delayed;
			activeId = current.planId;
			delayed = undefined;
		},
		shifts,
		checkpoints,
		tick,
		restart,
		rollback,
		reconcile,
		receipts,
	};
}

it("uses the Station cutover saga at each approved share and restores the old target on rollback", async () => {
	const { shifts, checkpoints, tick, restart, rollback, reconcile, receipts } =
		await setup();
	await tick();
	await restart();
	for (let i = 0; i < CD_RAMP_DEFAULTS.canary.length + 1; i++) await tick();
	expect(shifts).toEqual(CD_RAMP_DEFAULTS.canary);
	expect((await tick())?.state).toBe(PromotionState.PROMOTED);
	expect(await receipts()).toEqual([]);
	await rollback();
	await restart();
	await reconcile();
	expect(shifts).toEqual([...CD_RAMP_DEFAULTS.canary, 0]);
	expect(checkpoints).toHaveLength(shifts.length);
	expect(await receipts()).toEqual([
		{
			camp: expect.any(String),
			setId: expect.stringMatching(/^set_/u),
			freightId: expect.stringMatching(/^sha256:/u),
		},
	]);
});

it("compensates an unhealthy first stage before any further traffic movement", async () => {
	const { shifts, state, tick } = await setup();
	state.healthy = false;
	await tick();
	expect(shifts).toEqual([5, 0]);
});

it("refuses an in-place update before overwriting the serving revision", async () => {
	const { shifts } = await setup("in-place");
	expect(shifts).toEqual([]);
});

it("binds reviewed delivery to the SDK rollout, effective Station split and final restoration", async () => {
	const { shifts, tick, restart, rollback } = await setup("reviewed");
	await tick();
	await restart();
	for (let i = 0; i < CD_RAMP_DEFAULTS.canary.length + 1; i++) await tick();
	expect((await tick())?.state).toBe(PromotionState.PROMOTED);
	expect(shifts).toEqual(CD_RAMP_DEFAULTS.canary);
	await rollback();
	expect(shifts).toEqual([...CD_RAMP_DEFAULTS.canary, 0]);
});

it("refuses substituted provider identities before traffic writes", async () => {
	const { shifts, state, tick } = await setup();
	state.substitute = true;
	await tick();
	expect(shifts).toEqual([]);
});

it("returns through the last verified share to the incumbent after a failed second stage", async () => {
	const { state, shifts, tick } = await setup();
	state.max = 5;
	await tick();
	await tick();
	expect(shifts).toEqual([5, 25, 5, 0]);
});

it("does not promote on provider status alone after a missing acknowledgement", async () => {
	const { state, shifts, tick } = await setup();
	state.lostAck = true;
	await tick();
	await tick();
	expect(new Set(shifts)).toEqual(new Set([5]));
});

it.each(["stale", "staleRules"] as const)(
	"stops on %s Station routing even when the provider reports the requested ID active",
	async (fault) => {
		const { state, shifts, tick } = await setup();
		state[fault] = true;
		await tick();
		await tick();
		expect(shifts).toEqual([5]);
	},
);

it("blocks rollback if the effective route is still the candidate despite active status", async () => {
	const { state, shifts, tick, rollback } = await setup();
	for (let i = 0; i < CD_RAMP_DEFAULTS.canary.length + 1; i++) await tick();
	expect((await tick())?.state).toBe(PromotionState.PROMOTED);
	state.stuckRollback = true;
	await rollback(ReconcileStatus.BLOCKED);
	expect(shifts).toEqual([...CD_RAMP_DEFAULTS.canary, 0]);
});

it("refuses to roll back another owner's active plan over the same physical backends", async () => {
	const { replacePlanOwner, shifts, tick, rollback, receipts } = await setup();
	for (let i = 0; i < CD_RAMP_DEFAULTS.canary.length + 1; i++) await tick();
	expect((await tick())?.state).toBe(PromotionState.PROMOTED);
	replacePlanOwner();
	await rollback(ReconcileStatus.BLOCKED);
	expect(shifts).toEqual(CD_RAMP_DEFAULTS.canary);
	expect(await receipts()).toEqual([]);
});

it.each(["race", "changedValidation", "changedRollout"] as const)(
	"checks the incumbent after checkpointing and refuses %s before writing",
	async (fault) => {
		const { state, shifts, checkpoints, tick } = await setup();
		state[fault] = true;
		await tick();
		expect(state.changedRollout).toBe(false);
		expect(checkpoints).toHaveLength(1);
		expect(shifts).toEqual([]);
	},
);

it("does not compensate over a different active route after a failed health check", async () => {
	const { state, shifts, checkpoints, tick } = await setup();
	state.healthy = false;
	state.takeover = true;
	await tick();
	expect(checkpoints).toHaveLength(2);
	expect(shifts).toEqual([5]);
});

it("observes a pending rollback across a SQLite restart and records only confirmed restoration", async () => {
	const {
		state,
		shifts,
		tick,
		restart,
		rollback,
		reconcile,
		receipts,
		checkpoints,
		completeDispatch,
	} = await setup();
	for (let i = 0; i < CD_RAMP_DEFAULTS.canary.length + 1; i++) await tick();
	expect((await tick())?.state).toBe(PromotionState.PROMOTED);
	state.delayDispatch = true;
	await rollback(ReconcileStatus.BLOCKED);
	await restart();
	await reconcile(ReconcileStatus.BLOCKED);
	expect(await receipts()).toEqual([]);
	expect(shifts).toEqual([...CD_RAMP_DEFAULTS.canary, 0]);
	expect(checkpoints).toHaveLength(shifts.length);
	completeDispatch();
	await reconcile();
	await reconcile();
	expect(await receipts()).toHaveLength(1);
	expect(shifts).toEqual([...CD_RAMP_DEFAULTS.canary, 0]);
});
