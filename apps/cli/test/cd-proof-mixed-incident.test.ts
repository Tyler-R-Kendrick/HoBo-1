import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CampId,
	CdContext,
	Digest,
	ReconcilerId,
	ReconcilerLease,
} from "@hobo/cd-core";
import { createReleaseAuthority, RELEASE_DECIDED } from "@hobo/cd-core/authz";
import { releaseId } from "@hobo/cd-core/freight";
import {
	acceptReleasePlan,
	createPlanGeneration,
	evaluateReleaseCompatibility,
	type ReviewedPlan,
} from "@hobo/cd-core/promotion";
import type { OperationProvider } from "@hobo/cd-core/reconcile";
import {
	createReleaseController,
	type RecoveryPorts,
	type ReleaseControllerPorts,
	recoverRelease,
	recoveryTriggerDigest,
} from "@hobo/cd-core/rollout";
import type { DurableEventStore, EventEnvelope } from "@hobo/core";
import { expect, it } from "vitest";
import { openCdStore } from "../src/cd-store.js";
import { isJsonObject, isJsonString } from "../src/json.js";
import {
	checked,
	digest,
	incidentPlan,
	next,
	stable,
	t0,
} from "./support/cd-mixed-plan.js";

type Scenario = ReturnType<typeof incidentPlan>;
type Step = ReviewedPlan["assignments"][number];
function named<T>(values: ReadonlyMap<string, T>, key: string) {
	const result = values.get(key);
	if (!result) throw new Error(`Unknown fixture member ${key}`);
	return result;
}
function isCamp(id: string): id is CampId {
	return id === "east/shop";
}
function isReconciler(id: string): id is ReconcilerId {
	return id === "member-1" || id === "member-2";
}
async function lease(
	store: DurableEventStore,
	holderId: string,
): Promise<ReconcilerLease> {
	const claim = await store.claimSubscription?.({
		holderId,
		subscriptionId: "checkout",
		partitionId: "east",
		leaseTtlMs: 30000,
	});
	if (!claim) throw new Error("Missing controller lease");
	const campId: string = "east/shop";
	if (!isCamp(campId) || !isReconciler(holderId))
		throw new Error("Invalid test destination");
	return {
		campId,
		reconcilerId: holderId,
		holderId,
		fence: claim.fenceToken,
		expiresAtMs: Date.parse(claim.expiresAt),
	};
}

async function incident(path: string) {
	let now = t0;
	const context = (id: string): CdContext => ({
		tenant: "north",
		principal: { kind: "user", id },
		now: () => now,
	});
	const ctx = context("operator");
	const reviewer = context("reviewer");
	const selection = { backend: "sqlite", path } as const;
	let journal = await openCdStore(selection, ctx);
	try {
		const origin = incidentPlan(ctx);
		const source = new Map([["current", origin.input.release]]);
		const selected = releaseId(named(source, "current"));
		const retained = new Map([
			[selected, structuredClone(named(source, "current"))],
		]);
		const releases = new Map([[origin.plan.planDigest, origin]]);
		const refresh = async (plan: ReviewedPlan) =>
			named(releases, plan.planDigest).input;
		const authority = () =>
			createReleaseAuthority({
				store: journal.store,
				tenant: ctx.tenant,
				now: ctx.now,
				authorizer: {
					authorize: async () => ({
						ok: true,
						value: { decisionId: digest("membership"), proposalOnly: false },
					}),
				},
				role: async (actor) =>
					["reviewer", "operator", "proposer"].includes(actor.id)
						? "operator"
						: undefined,
				refresh,
				evidence: async () => ({
					trusted: true,
					compatible: true,
					buildRequired: false,
					expiresAt: t0 + 3600000,
				}),
			});
		function bind(plan: ReviewedPlan, step: Step) {
			const { targetId, stepId, operation, costMinor } = step;
			return { plan, targetId, stepId, operation, costMinor };
		}
		async function review(
			s: Scenario,
			purpose: "execute" | "recover" | "pause",
		) {
			const { plan } = s;
			releases.set(plan.planDigest, s);
			const permissions = authority();
			for (const step of plan.assignments) {
				const binding = { ...bind(plan, step), purpose };
				expect(
					await permissions.authorize(
						{ ...binding, action: "propose" },
						context("proposer"),
					),
				).toMatchObject({ allowed: true });
				expect(
					await permissions.authorize(
						{ ...binding, action: "approve" },
						reviewer,
					),
				).toMatchObject({ allowed: true });
			}
			if (purpose !== "pause") {
				const generations = createPlanGeneration(
					journal.store,
					ctx.tenant,
					plan.app,
				);
				const approved = async () => {
					for (const step of plan.assignments)
						if (
							!(await permissions.dispatch(
								{ ...bind(plan, step), action: purpose },
								ctx,
							))
						)
							return false;
					return true;
				};
				expect(
					checked(
						await acceptReleasePlan(
							plan,
							{ refresh, approved, claim: generations.claim },
							ctx,
						),
					),
				).toEqual(plan);
			}
		}
		const receipts = new Map<Digest, Digest>();
		const calls: {
			operationId: Digest;
			step: string;
			at: number;
			revision: string;
			percent: number;
		}[] = [];
		const exposures = new Map<
			string,
			{
				at: number;
				revision: string;
				state: string;
				available?: number;
				assigned?: number;
			}
		>();
		let active = await lease(journal.store, "member-1");
		let halted = false;
		let liveApi = stable;
		let healthAt = 0;
		let interrupted = false;
		async function events() {
			const rows: EventEnvelope[] = [];
			for await (const { event } of journal.store.readAll({
				tenant: ctx.tenant,
			}))
				rows.push(event);
			return rows;
		}
		function destination(schedule: Scenario, step: Step): OperationProvider {
			const { revision } = named(schedule.policies, step.stepId);
			return {
				idempotent: true,
				observe: async (ref) => {
					const evidenceDigest = receipts.get(ref.operationId);
					return evidenceDigest
						? { status: "accepted", evidenceDigest }
						: { status: "unknown" };
				},
				send: async (ref) => {
					const receipt = digest(`${ref.operationId}/${revision}`);
					calls.push({
						step: step.stepId,
						at: now,
						revision,
						percent: step.exposure.percent,
						operationId: ref.operationId,
					});
					receipts.set(ref.operationId, receipt);
					if (step.memberKey === "api") {
						if (revision === stable || revision === next) liveApi = revision;
						else throw new Error("Unreviewed API revision");
					}
					if (step.operation === "halt") halted = true;
					if (step.stepId === "ios")
						exposures.set("ios", { at: now, revision, state: "processing" });
					if (step.stepId === "android")
						exposures.set("android", {
							at: now,
							revision,
							state: "partial",
							available: 12,
							assigned: 100,
						});
					if (step.stepId === "api-25" && !interrupted) {
						interrupted = true;
						throw new Error("Receipt lost after remote acceptance");
					}
					return receipt;
				},
			};
		}
		function observe(scenario: Scenario, step: Step) {
			const policy = named(scenario.policies, step.stepId);
			if (step.stepId === "ios") return [];
			const windowStart = now;
			now += 1000;
			if (step.stepId === "api-25") healthAt = now;
			const window = { windowStart, windowEnd: now, denominator: 100 };
			const numerator =
				step.stepId === "api-25"
					? 8
					: step.stepId === "api-5"
						? 0
						: step.stepId === "android"
							? 12
							: 100;
			return [
				{
					...window,
					tenant: ctx.tenant,
					targetId: step.targetId,
					stepId: step.stepId,
					source: policy.source,
					unit: step.exposure.unit,
					revision: policy.revision,
					observedAt: now,
					numerator,
					evidence:
						step.memberKey === "android"
							? ("available" as const)
							: ("serving" as const),
					baseline: { ...window, revision: stable, numerator: 0 },
				},
			];
		}
		const holds = async (l: ReconcilerLease) =>
			l.fence === active.fence && l.holderId === active.holderId;
		function controller() {
			const permissions = authority();
			const ports: ReleaseControllerPorts = {
				tenant: ctx.tenant,
				store: journal.store,
				dispatch: permissions.dispatch,
				current: async (plan) => plan.planDigest === origin.plan.planDigest,
				lease: async () => active,
				holds,
				inspect: async (step) => ({
					originReleaseId: releaseId(named(retained, origin.plan.releaseId)),
					windowOpen: true,
					rollbackHeld: true,
					reservedMinor: 1,
					compatibility: named(origin.proofs, step.stepId),
				}),
				provider: (step) => destination(origin, step),
				observe: async (step) => observe(origin, step),
			};
			return createReleaseController(ports);
		}
		const { plan, policies } = origin;
		const first = plan.assignments[0];
		if (!first) throw new Error("Missing assignment");
		await review(origin, "execute");
		const decision = { ...bind(plan, first), action: "execute" } as const;
		expect(await authority().dispatch(decision, context("foreign"))).toBe(
			false,
		);
		expect(
			await authority().dispatch(decision, { ...ctx, tenant: "south" }),
		).toBe(false);
		releases.set(plan.planDigest, {
			...origin,
			input: { ...origin.input, generation: 1 },
		});
		expect(await authority().authorize(decision, ctx)).toMatchObject({
			allowed: false,
			reason: "STALE_PLAN",
		});
		expect(calls).toHaveLength(0);
		releases.set(plan.planDigest, origin);
		source.set("current", { ...origin.input.release, version: "2.5.0" });
		expect(plan.releaseId).toBe(selected);
		expect(releaseId(named(source, "current"))).not.toBe(selected);
		source.clear();
		const interruptedView = checked(
			await controller().advance(plan, policies, ctx),
		);
		expect(
			interruptedView.steps.find((x) => x.stepId === "api-25")?.status,
		).toBe("UNKNOWN_OUTCOME");
		expect(
			(await events()).filter((e) => e.type === "release.OperationUncertain"),
		).toHaveLength(1);
		await journal.close();
		journal = await openCdStore(selection, ctx);
		now = active.expiresAtMs + 1;
		const previous = active;
		active = await lease(journal.store, "member-2");
		expect(active.fence).toBeGreaterThan(previous.fence);
		expect(await holds(previous)).toBe(false);
		const resumed = checked(await controller().advance(plan, policies, ctx));
		expect(resumed.state).toBe("partial");
		expect(
			Object.fromEntries(resumed.steps.map((s) => [s.stepId, s.status])),
		).toEqual({
			"api-5": "READY",
			web: "READY",
			stage: "READY",
			ios: "PENDING",
			android: "HEALTH_BREACH",
			"api-25": "HEALTH_BREACH",
			"api-100": "DEPENDENCY",
		});
		expect(calls.map((c) => c.step)).toEqual([
			"api-5",
			"web",
			"stage",
			"ios",
			"android",
			"api-25",
		]);
		expect(calls.filter((x) => x.step === "api-25")).toMatchObject([
			{ revision: next, percent: 25 },
		]);
		expect(calls.find((x) => x.step === "stage")?.revision).toBe("dpl_240");
		expect(exposures.get("ios")).toMatchObject({
			state: "processing",
			revision: "build-240",
		});
		expect(exposures.get("android")).toMatchObject({
			available: 12,
			assigned: 100,
			revision: "240",
		});
		expect(healthAt).toBeGreaterThan(t0);
		now += 2000;
		await review(origin, "pause");
		const stops = await Promise.all([
			controller().control(plan, true, resumed.version, ctx),
			controller().control(plan, true, resumed.version, ctx),
		]);
		expect(stops.filter((s) => s.ok)).toHaveLength(1);
		expect(checked(await controller().advance(plan, policies, ctx)).state).toBe(
			"paused",
		);
		expect(now - healthAt).toBeLessThanOrEqual(90000);
		expect(calls).toHaveLength(6);

		async function recovery(member: "api" | "android", generation: number) {
			const failedStepId = member === "api" ? "api-25" : "android";
			const breach = (await events()).find(
				(e) =>
					e.type === "release.StepObserved" &&
					isJsonObject(e.data) &&
					e.data.stepId === failedStepId &&
					e.data.status === "HEALTH_BREACH",
			);
			if (!breach) throw new Error("Missing breach");
			const trigger = recoveryTriggerDigest(plan, failedStepId, breach.id);
			const s = incidentPlan(ctx, { member, trigger, generation });
			await review(s, "recover");
			const step = s.plan.assignments[0];
			if (!step) throw new Error("Missing inverse");
			const proof = named(s.proofs, step.stepId);
			let compatibility = proof;
			const ports: RecoveryPorts = {
				tenant: ctx.tenant,
				store: journal.store,
				authorize: authority().dispatch,
				holds,
				candidates: async () => [
					{
						tenant: ctx.tenant,
						targetId: step.targetId,
						revision: stable,
						signerValid: true,
						healthyAt: t0 - 1000,
						healthProof: digest("verified-2.3.0"),
						subject: {
							kind: "content",
							digest: stable,
							retained: {
								mode: "mirror",
								origin: digest("origin"),
								digest: stable,
								offline: true,
								digests: [stable],
								closures: [digest("closure")],
							},
						},
					},
				],
				inspect: async () => ({
					targetId: step.targetId,
					stateVersion: step.stateVersion,
					revision: member === "api" ? liveApi : "240",
					halted,
					compatibility,
				}),
				provider: () => destination(s, step),
				observations: async () => observe(s, step),
			};
			const run = () =>
				recoverRelease(
					ports,
					{
						original: plan,
						failedStepId,
						triggerId: breach.id,
						recovery: s.plan,
						policy: named(s.policies, step.stepId),
					},
					active,
					ctx,
				);
			if (member === "api") {
				for (const change of [
					{ oldestActiveClient: "2.1.0" },
					{ proposedSchema: 12 },
				]) {
					compatibility = {
						...proof,
						dependencies: proof.dependencies.map((row) => ({
							...row,
							...change,
						})),
					};
					const gate = evaluateReleaseCompatibility(step, compatibility, ctx);
					expect(gate).toMatchObject({
						ok: false,
						reasons: [
							{
								code: "INCOMPATIBLE",
								remediation: expect.stringMatching(
									"proposedSchema" in change
										? /compatible recovery version/iu
										: /clients have updated/iu,
								),
							},
						],
					});
					expect(await run()).toMatchObject({
						ok: false,
						reasons: [{ code: "RECOVERY_UNAVAILABLE" }],
					});
					expect(liveApi).toBe(next);
					expect(calls.some((e) => e.step === "restore-api")).toBe(false);
				}
				compatibility = proof;
			}
			const result = checked(await run());
			expect(
				(await events()).filter(
					(event) =>
						event.type === "release.RecoveryRequested" &&
						isJsonObject(event.data) &&
						event.data.operationId === result.operationId,
				),
			).toMatchObject([
				{
					actor: ctx.principal,
					data: {
						sourcePlan: plan.planDigest,
						planDigest: s.plan.planDigest,
						trigger,
					},
				},
			]);
			expect(result).toMatchObject({
				state: member === "api" ? "recovered" : "halted",
				installedClients: "unchanged",
				databaseRestored: false,
			});
			expect(checked(await run())).toEqual(result);
		}
		await recovery("android", 1);
		expect(halted).toBe(true);
		expect(exposures.get("android")?.available).toBe(12);
		await recovery("api", 2);
		expect(liveApi).toBe(stable);
		expect(now - healthAt).toBeLessThanOrEqual(900000);
		await journal.close();
		journal = await openCdStore(selection, ctx);
		const rows = await events();
		const status = new Map<string, { status: string; at: number }>();
		for (const event of rows) {
			if (
				event.type !== "release.StepObserved" ||
				!isJsonObject(event.data) ||
				event.data.planDigest !== plan.planDigest
			)
				continue;
			const { stepId, status: observed } = event.data;
			if (!isJsonString(stepId) || !isJsonString(observed))
				throw new Error("Invalid journal projection");
			status.set(stepId, { status: observed, at: Date.parse(event.ts) });
		}
		for (const { stepId, status: expected } of resumed.steps) {
			const snapshot = named(status, stepId);
			expect(snapshot.status).toBe(expected);
			expect(snapshot.at).toBeGreaterThanOrEqual(
				exposures.get(stepId)?.at ?? t0,
			);
		}
		const paused = rows.filter((e) => e.type === "release.ControlChanged");
		expect(Date.parse(paused[0]?.ts ?? "") - named(status, "api-25").at).toBe(
			2000,
		);
		expect(rows.filter((e) => e.type === "release.PlanAccepted")).toMatchObject(
			[
				{
					data: {
						planDigest: plan.planDigest,
						plan: {
							assignments: expect.arrayContaining([
								expect.objectContaining({
									stepId: "api-25",
									predecessorId: stable,
								}),
							]),
						},
					},
				},
				{ data: { generation: 2 } },
				{ data: { generation: 3 } },
			],
		);
		expect(
			rows.filter((e) => e.type === "release.RecoveryRequested"),
		).toHaveLength(2);
		expect(
			rows.filter((e) => e.type === "release.ControlChanged"),
		).toHaveLength(1);
		expect(
			rows.some((e) => e.type === RELEASE_DECIDED && e.actor.id === "reviewer"),
		).toBe(true);
		expect(
			rows.filter((e) => e.type === "release.OperationAccepted"),
		).toHaveLength(calls.length);
		expect(calls).toHaveLength(8);
		expect(new Set(calls.map((c) => c.operationId)).size).toBe(8);
		for (const call of calls) {
			const receipt = rows.filter(
				(e) =>
					e.streamId === `cd-operation-${call.operationId}` &&
					e.type === "release.OperationAccepted",
			);
			expect(receipt).toMatchObject([
				{
					actor: ctx.principal,
					tenant: ctx.tenant,
					data: { evidenceDigest: receipts.get(call.operationId) },
				},
			]);
			expect(Date.parse(receipt[0]?.ts ?? "")).toBeGreaterThanOrEqual(call.at);
		}
	} finally {
		await journal.close();
	}
}
it.each([1, 2, 3])(
	"recovers the mixed release without a second provider mutation, baseline %i",
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "cd-mixed-"));
		try {
			await incident(join(dir, "events.sqlite"));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);
