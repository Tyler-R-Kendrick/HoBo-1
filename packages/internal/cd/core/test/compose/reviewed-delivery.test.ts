import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { sha256Digest } from "../../src/artifacts/digest.js";
import {
	createReviewedDelivery,
	type DeliveryDestination,
	type DeliveryHost,
	type DeliveryInput,
	type ReviewedDeliveryPorts,
	validateDeliveryGraph,
} from "../../src/compose/index.js";
import { canonicalJson } from "../../src/freight/canonical.js";
import { releaseId } from "../../src/freight/release.js";
import type { CdContext, Digest } from "../../src/ports.js";
import {
	createPlanGeneration,
	planIdentity,
} from "../../src/promotion/release-plan.js";
import {
	parseReleaseActionRequest,
	type ReleaseActionIntent,
} from "../../src/service/index.js";
import { digestOf } from "../freight/fakes.js";
import { createClock, createJournal, T0 } from "../journal.js";
import { fakeFacade } from "../service/fakes.js";

const tenant = "north";
const app = "store";
const expiresAt = T0 + 3600000;
const sourceEvidence = digestOf("adopted");
const release = create(ReleaseRecordSchema, {
	v: 1,
	app,
	version: "1.0.0",
	members: [
		{
			key: "web",
			type: "static",
			os: "portable",
			arch: "universal",
			entry: "index.html",
			subject: { case: "content", value: digestOf("artifact") },
		},
	],
});
const id = releaseId(release);
const record = create(ReleaseRecordedRecordSchema, {
	release,
	releaseId: id,
	recordedBy: "producer",
	recordedAt: new Date(T0).toISOString(),
	bindings: [
		{
			key: "web",
			freightId: digestOf("freight"),
			evidenceRefs: [sourceEvidence],
		},
	],
});

function input(): DeliveryInput {
	return {
		tenant,
		releaseId: id,
		memberKey: "web",
		stepId: "deploy",
		os: "portable",
		arch: "universal",
		target: {
			app,
			campId: "west",
			provider: "existing-host",
			account: "owner",
			project: "web",
			resourceId: "site",
			environment: "production",
		},
		revision: "next",
		predecessorId: "previous",
		stateVersion: "v1",
		capabilityRevision: "2",
		credentialRef: "host/site",
		sourceEvidence,
		approvalScope: "deploy",
		mediaType: "application/zip",
		runtime: "browser",
		policyDigest: digestOf("policy"),
		secretVersion: digestOf("version"),
		healthSource: "probe",
		generation: 0,
		observedAt: T0,
		expiresAt,
		ceilingMinor: 5,
		currency: "USD",
		costMinor: 3,
		quote: { currency: "USD", costMinor: 3, reservedMinor: 3, expiresAt },
		windowOpen: true,
		rollbackHeld: true,
		dependencies: [
			{
				dependency: "api",
				currentSchema: 1,
				proposedSchema: 1,
				compatibilityClosed: false,
				oldestActiveClient: "1.0",
				proposedClient: "1.0",
				supportedClients: { min: "1.0", max: "1.1" },
				migration: "none",
				recoverySchema: { min: 1, max: 1 },
			},
		],
	};
}

type FixtureState = {
	row: DeliveryInput;
	eligible: boolean;
	revoked: boolean;
	restore?: DeliveryDestination["hostedRestore"];
};
function fixture(web = false) {
	const clock = createClock();
	const store = createJournal(clock, "reconcile");
	const user = (id: string): CdContext => ({
		tenant,
		now: clock.now,
		principal: { id, kind: "user" },
	});
	const ctx = user("executor");
	const state: FixtureState = { row: input(), eligible: true, revoked: false };
	const receipts = new Map<
		Digest,
		NonNullable<
			Awaited<ReturnType<NonNullable<ReviewedDeliveryPorts["hostedReceipt"]>>>
		>
	>();

	const writes: Digest[] = [];
	const options: ReviewedDeliveryPorts = {
		tenant,
		initial: [state.row],
		read: async () => [state.row],
		hostedReceipt: async (key) => receipts.get(key),
		destination: () => ({
			configDigest: digestOf("configuration"),
			hosted: {},
			type: "static",
			subject: "content",
			operation: state.restore ? "restore" : web ? "publish" : "deploy",
			...(state.restore && { hostedRestore: state.restore }),
		}),
		verify: async (row) => {
			if (row.sourceEvidence !== sourceEvidence)
				throw new Error("Unknown source");
		},
		validate(input, _provider, step) {
			if (input.memberKey !== step.memberKey) throw new Error("Wrong member");
		},
		verifyNormalized: async () => false,
		granted: async (owner, application, actor, role) =>
			owner === tenant &&
			application === app &&
			(role === "proposal-agent"
				? actor.id === "producer"
				: role === "approver"
					? actor.id === "reviewer" && !state.revoked
					: role === "incident-operator"
						? actor.id === "incident"
						: role === "executor" && actor.id === "executor"),
	};
	let delivery = createReviewedDelivery(options);
	const host: DeliveryHost = {
		ctx,
		store,
		cd: {
			scope: { base: { tenant, store, now: clock.now } },
			desired: fakeFacade().desired,
			authorizer: {
				async authorize() {
					return {
						ok: true,
						value: { decisionId: "host-policy", proposalOnly: false },
					};
				},
			},
			releases: {
				get: async () => record,
				list: async () => [record],
				isEligible: async () => state.eligible,
			},
		},
		hostedRelease: () => ({
			provider: () => ({
				idempotent: true,
				observe: async () => ({ status: "unknown" }),
				async send(op, c) {
					const { reference } = await delivery.current(c);
					const request = {
						...reference,
						action:
							reference.operation === "restore"
								? ("recover" as const)
								: ("execute" as const),
					};
					await expect(
						delivery.authorizeProvider(
							request,
							{ ...op, fence: op.fence + 1n },
							c,
						),
					).rejects.toThrow();
					await expect(
						delivery.authorizeProvider(
							request,
							{ ...op, requestDigest: digestOf("other") },
							c,
						),
					).rejects.toThrow();
					const decision = await delivery.authorizeProvider(request, op, c);
					if (!decision.allowed) throw new Error(decision.reason);
					writes.push(op.operationId);
					if (!web) return digestOf("receipt");
					const receipt = {
						operationId: op.operationId,
						requestDigest: op.requestDigest,
						targetId: reference.targetId,
						provider: state.row.target.provider,
						memberKey: state.row.memberKey,
						plannedId: digestOf("artifact"),
						remoteReceipt: state.row.revision,
						observedVersion: state.row.revision,
					};
					receipts.set(op.operationId, receipt);
					return sha256Digest(new TextEncoder().encode(canonicalJson(receipt)));
				},
			}),
			observe: async (step) =>
				web
					? [0, 1, 2].map((i) => {
							const windowStart = clock.now() - 90000 + 30000 * i;
							return {
								tenant,
								stepId: step.stepId,
								targetId: step.targetId,
								revision: state.row.revision,
								source: state.row.healthSource,
								unit: "requests",
								evidence: "serving",
								windowStart,
								windowEnd: windowStart + 30000,
								observedAt: windowStart + 30000,
								numerator: state.row.generation === 1 ? 0 : 3,
								denominator: 3,
							};
						})
					: [],
		}),
	};
	const actions = delivery.bind(host);
	async function command(
		verb: "propose" | "approve" | "execute" | "recover",
	): Promise<ReleaseActionIntent> {
		const { plan, step } = await delivery.current(ctx);
		const request = parseReleaseActionRequest({
			v: 1,
			verb,
			app,
			subjectId: id,
			reason: "review release",
			idempotencyKey: verb,
			expectedVersion: verb === "propose" ? 0 : verb === "approve" ? 1 : 2,
			params:
				verb === "propose"
					? { targetId: step.targetId }
					: { planDigest: plan.planDigest },
		});
		if (!request) throw new Error("Missing command");
		const subject = await actions.current(request, ctx);
		if (!subject) throw new Error("Missing subject");
		return {
			subject,
			request,
			operationId: digestOf(verb),
			requestDigest: planIdentity(request),
		};
	}
	async function approve() {
		for (const verb of ["propose", "approve"] as const) {
			const result = await actions.decisions.review(
				await command(verb),
				user(verb === "propose" ? "producer" : "reviewer"),
			);
			expect(result).toMatchObject({ ok: true });
		}
		return command(state.restore ? "recover" : "execute");
	}
	async function enable(targetId: Digest) {
		const authority = user("admin");
		const cohort = {
			tenant,
			app,
			targetId,
			capability: (await delivery.current(ctx)).step.operation,
		};
		const gate = {
			administrator: "admin",
			version: 0,
			generation: 1,
			approvedAt: clock.now(),
			expiresAt,
			credentialsReady: true,
			allowed: true,
			approvals: digestOf("approvals"),
			retention: digestOf("retention"),
			recovery: digestOf("recovery"),
			expectedRevision: state.row.predecessorId,
			observedRevision: state.row.predecessorId,
			writers: [{ version: 2, drained: false }],
			legacyDigest: planIdentity({ camps: [], freight: [], holds: [] }),
		};
		state.row = { ...state.row, gate };
		const compared = await delivery.cutover.administer(
			{ cohort, action: "compare", version: 0 },
			authority,
		);
		if (
			!compared.ok ||
			!("canEnable" in compared.value) ||
			!compared.value.canEnable ||
			!compared.value.comparison
		)
			throw new Error("Writer cannot be enabled");
		const { comparison } = compared.value;
		for (const mode of ["shadow", "enabled"] as const) {
			const approval = digestOf(mode);
			const version = mode === "shadow" ? 0 : 1;
			state.row = {
				...state.row,
				gate: {
					...gate,
					version,
					change: {
						mode,
						approval,
						comparison,
						approvedAt: clock.now(),
						expiresAt,
						proposer: digestOf("a"),
						approver: digestOf("b"),
					},
				},
			};
			const changed = await delivery.cutover.administer(
				{
					cohort,
					approval,
					version,
					comparison,
					action: version ? "enable" : "shadow",
				},
				authority,
			);
			expect(changed).toMatchObject({ ok: true });
		}
		state.row = { ...state.row, gate: { ...gate, version: 2 } };
	}
	return {
		actions,
		command,
		receipts,
		clock,
		approve,
		delivery,
		state,
		host,
		ctx,
		enable,
		writes,
		store,
		restart() {
			delivery = createReviewedDelivery(options);
			return delivery.bind(host);
		},
	};
}

describe("reviewed delivery through SDK composition", () => {
	it("restores the last healthy hosted assignment only with current receipts and incident authority", async () => {
		const {
			actions,
			approve,
			command,
			ctx,
			clock,
			delivery,
			enable,
			receipts,
			restart,
			state,
			writes,
		} = fixture(true);
		async function publish(
			revision: string,
			predecessorId: string,
			generation: number,
		) {
			state.row = {
				...state.row,
				revision,
				predecessorId,
				generation,
				stateVersion: predecessorId,
			};
			const intent = await approve();
			const node = await delivery.current(ctx);
			if (!generation) await enable(node.step.targetId);
			expect(
				(
					await delivery.details(
						{
							app,
							releaseId: id,
							planId: node.plan.planDigest,
							operationId: undefined,
						},
						ctx,
					)
				)?.nextActions,
			).toEqual(["execute"]);
			const controller = actions.controller;
			expect(await controller.dispatch(intent, ctx)).toMatchObject({
				ok: true,
				pending: true,
			});
			clock.advance(90000);
			expect(await controller.dispatch(intent, ctx)).toMatchObject(
				generation === 1
					? { ok: false, reasons: [{ code: "INSUFFICIENT_EVIDENCE" }] }
					: { ok: true, pending: false },
			);
			return node.operationId;
		}
		const priorOperationId = await publish("first", "previous", 0);
		const currentOperationId = await publish("second", "first", 1);
		state.row = {
			...input(),
			revision: "first",
			predecessorId: "second",
			stateVersion: "second",
			generation: 2,
		};
		state.restore = {
			priorOperationId: currentOperationId,
			currentOperationId: priorOperationId,
		};
		await expect(delivery.current(ctx)).rejects.toThrow();
		state.restore = { priorOperationId, currentOperationId };
		const recovery = await delivery.current(ctx);
		expect(recovery.step.evidenceDigests).toEqual(
			expect.arrayContaining([priorOperationId, currentOperationId]),
		);
		const intent = await approve();
		await enable(recovery.step.targetId);
		const next = async (reader: CdContext) =>
			(
				await delivery.details(
					{
						app,
						releaseId: id,
						planId: recovery.plan.planDigest,
						operationId: undefined,
					},
					reader,
				)
			)?.nextActions;
		const incident = {
			...ctx,
			principal: { ...ctx.principal, id: "incident" },
		};
		expect(
			await actions.controller.admit(await command("execute"), ctx),
		).toMatchObject({ ok: false });
		expect(await actions.controller.admit(intent, ctx)).toMatchObject({
			ok: false,
		});
		expect(await next(ctx)).toEqual([]);
		expect(await next(incident)).toEqual(["recover"]);
		expect(await actions.controller.admit(intent, incident)).toMatchObject({
			ok: true,
		});
		expect(await next(incident)).toEqual([]);
		const saved = receipts.get(priorOperationId);
		if (!saved) throw Error("missing healthy receipt");
		receipts.set(priorOperationId, { ...saved, remoteReceipt: "other" });
		await expect(delivery.current(incident)).rejects.toThrow();
		expect(writes).toEqual([priorOperationId, currentOperationId]);
		receipts.set(priorOperationId, saved);
		const worker = restart().controller;
		expect(await worker.dispatch(intent, incident)).toMatchObject({
			ok: true,
			pending: true,
		});
		clock.advance(90000);
		expect(await worker.dispatch(intent, incident)).toMatchObject({
			ok: true,
			pending: false,
		});
		expect(writes).toEqual([
			priorOperationId,
			currentOperationId,
			recovery.operationId,
		]);
		state.row = {
			...input(),
			generation: 3,
			revision: "second",
			predecessorId: "first",
			stateVersion: "first",
		};
		state.restore = {
			priorOperationId: currentOperationId,
			currentOperationId: recovery.operationId,
		};
		await expect(delivery.current(ctx)).rejects.toThrow();
	});
	it("admits a single reviewed generation without writing and revalidates each worker tick", async () => {
		const { actions, approve, delivery, state, ctx, enable, writes, store } =
			fixture();
		const intent = await approve();
		const { plan, operationId, step } = await delivery.current(ctx);
		const controller = actions.controller;
		expect(await controller.admit(intent, ctx)).toMatchObject({ ok: false });
		await enable(step.targetId);
		const admitted = await controller.admit(intent, ctx);
		expect(admitted).toMatchObject({
			ok: true,
			value: [plan.planDigest, operationId, expect.any(String)],
		});
		expect(writes).toEqual([]);
		expect(await createPlanGeneration(store, tenant, app).accepted(plan)).toBe(
			true,
		);
		state.revoked = true;
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "REVOKED" }],
		});
		state.revoked = false;
		const current = state.row;
		state.row = { ...current, quote: { ...current.quote, reservedMinor: 6 } };
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "APPROVAL_REQUIRED" }],
		});
		expect(writes).toEqual([]);
		state.row = current;
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		expect(writes).toEqual([operationId]);
		await expect(delivery.running(step, ctx)).rejects.toThrow();
	});
	it("resumes the admitted plan after a restart but refuses a superseded generation", async () => {
		const {
			actions,
			approve,
			delivery,
			ctx,
			enable,
			restart,
			state,
			writes,
			store,
		} = fixture();
		const intent = await approve();
		const first = await delivery.current(ctx);
		await enable(first.step.targetId);
		expect(await actions.controller.admit(intent, ctx)).toMatchObject({
			ok: true,
		});
		const worker = restart().controller;
		expect(await worker.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		const original = state.row;
		state.row = { ...original, generation: 1 };
		const next = await delivery.current(ctx);
		const generation = createPlanGeneration(store, tenant, app);
		expect(await generation.claim(next.plan, ctx)).toEqual({
			accepted: true,
			generation: 2,
		});
		state.row = original;
		expect(await generation.accepted(first.plan)).toBe(false);
		expect(await worker.dispatch(intent, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "CONFLICT" }],
		});
		expect(writes).toEqual([first.operationId]);
	});
	it("pins credentials, host and tenant, fails closed on withdrawal and never exposes a lease outside dispatch", async () => {
		const { delivery, state, host, ctx, writes } = fixture();
		expect(() => delivery.bind(host)).toThrow();
		const { step } = await delivery.current(ctx);
		await expect(delivery.authority.lease(step, ctx)).rejects.toThrow();
		await expect(
			delivery.current({ ...ctx, tenant: "south" }),
		).rejects.toThrow();
		state.eligible = false;
		await expect(delivery.current(ctx)).rejects.toThrow();
		state.eligible = true;
		state.row = { ...state.row, credentialRef: "other" };
		await expect(delivery.current(ctx)).rejects.toThrow();
		expect(writes).toEqual([]);
	});
	it("requires a single ordered graph and refuses cross-provider credential reuse", () => {
		const first = input();
		const second = {
			...first,
			stepId: "promote",
			dependsOn: [first.stepId],
			target: { ...first.target, provider: "another-host" },
		};
		expect(() => validateDeliveryGraph(tenant, [first, second])).toThrow();
		const scoped = { ...second, credentialRef: "another-host/site" };
		expect(() => validateDeliveryGraph(tenant, [scoped, first])).toThrow();
		expect(() => validateDeliveryGraph(tenant, [first, scoped])).not.toThrow();
	});
});
