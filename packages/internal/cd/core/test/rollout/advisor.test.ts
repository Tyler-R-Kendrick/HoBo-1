import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import {
	PromotionRecordSchema,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
} from "../../src/_generated/cd_pb.js";
import {
	createDeliveryAdvisor,
	createSupervisedReversal,
} from "../../src/rollout/advisor.js";
import { createReleaseReview } from "../../src/rollout/release-review.js";
import { createReleaseMonitor } from "../../src/telemetry/observations.js";
import {
	AGENT,
	APPROVER,
	camp,
	context,
	TENANT,
} from "../authz/memory-store.js";
import { setId } from "../sets/fakes.js";

const common = {
	tenant: TENANT,
	environment: "production",
	project: "cart",
	service: "api",
};
const campId = camp("us");
const current = setId("current");
const predecessor = setId("previous");
const old = `sha256:${"a".repeat(64)}`;
const fresh = `sha256:${"b".repeat(64)}`;
const release = {
	digest: old,
	ciRun: "23",
	version: "1",
	revision: "v1",
	promotionId: "p1",
	commit: "c".repeat(40),
};
const ctx = context(() => 300000, AGENT);
async function fixture(rate: number, traffic = 100) {
	const monitor = createReleaseMonitor({
		...common,
		layer: "application",
		metric: "errors",
		deployment: {
			stationId: "station",
			yardId: "yard",
			campId,
			region: "east",
			provider: "aws",
			baseline: release,
			candidate: {
				...release,
				digest: fresh,
				version: "2",
				revision: "v2",
				promotionId: "p2",
			},
		},
	});
	for (let i = 1; i <= 5; i++) {
		const atMs = i * 60000;
		const clock = context(() => atMs);
		const sample = { atMs, traffic, attributes: {}, value: 0, unit: "1" };
		await monitor.baseline(sample, clock);
		await monitor.candidate({ ...sample, value: rate }, clock);
	}
	const target = create(SetRecordSchema, {
		tenant: TENANT,
		environment: "production",
		campId,
		setId: current,
		predecessorSetId: predecessor,
		freightId: fresh,
		gateDecisionId: "g1",
		resolvedSetDigest: fresh,
	});
	const prior = create(SetRecordSchema, {
		tenant: TENANT,
		environment: "production",
		campId,
		setId: predecessor,
		freightId: old,
		gateDecisionId: "g0",
		resolvedSetDigest: old,
	});
	const status = create(ReconcileObservationRecordSchema, {
		campId,
		setId: current,
		status: ReconcileStatus.CONVERGED,
		observedAt: new Date(300000).toISOString(),
		fenceToken: "1",
	});
	const gate = {
		ci: true,
		provenance: true,
		reversalTested: true,
		dataCompatible: true,
		capacity: true,
		window: true,
		posture: true,
		budget: true,
	};
	const advise = createDeliveryAdvisor({
		...common,
		campId,
		current,
		predecessor,
		policyDigest: old,
		limit: 0.01,
		minTraffic: 50,
		monitor,
		desired: {
			current: async () => target,
			get: async () => prior,
			status: async () => status,
		},
		checks: async () => gate,
	});
	return { advise, status, gate };
}

it("holds an otherwise healthy canary on insufficient evidence, compatibility, capacity or scope", async () => {
	const { advise, gate } = await fixture(0);
	expect((await advise(ctx)).action).toBe("promote");
	expect((await advise({ ...ctx, tenant: "different" })).action).toBe("hold");
	expect((await advise({ ...ctx, now: () => 360000 })).action).toBe("hold");
	gate.dataCompatible = false;
	expect((await advise(ctx)).action).toBe("hold");
	gate.dataCompatible = true;
	gate.capacity = false;
	expect((await advise(ctx)).action).toBe("hold");
	const quiet = await fixture(0, 1);
	expect((await quiet.advise(ctx)).action).toBe("hold");
});

it("rechecks exact evidence under the lease before invoking governed rollback", async () => {
	const { advise, status } = await fixture(0.2);
	const proposal = await advise(ctx);
	expect(proposal.action).toBe("reverse");
	if (proposal.action !== "reverse") return;
	let approver = AGENT.id;
	let changed = false;
	let calls = 0;
	const reverse = createSupervisedReversal(
		advise,
		{
			rollback: async (input) => {
				calls++;
				expect(input).toMatchObject({
					campId,
					expectedCurrentSetId: current,
					toSetId: predecessor,
					idempotencyKey: proposal.evidence,
				});
				return { ok: true, value: create(PromotionRecordSchema) };
			},
		},
		async (bound, _ctx, apply) => {
			if (changed) status.fenceToken = "2";
			return apply({
				approvedBy: approver,
				evidence: bound.evidence,
				expiresAtMs: 350000,
			});
		},
	);
	expect(await reverse("wrong", ctx)).toBeUndefined();
	await expect(reverse(proposal.evidence, ctx)).rejects.toThrow(
		"Reversal evidence changed",
	);
	approver = APPROVER.id;
	changed = true;
	await expect(reverse(proposal.evidence, ctx)).rejects.toThrow(
		"Reversal evidence changed",
	);
	expect(calls).toBe(0);
	changed = false;
	status.fenceToken = "1";
	expect(await reverse(proposal.evidence, ctx)).toMatchObject({ ok: true });
	expect(calls).toBe(1);
});

it("binds two runner implementations to the same release and policy envelope", async () => {
	for (const rate of [0, 0.2]) {
		const { advise } = await fixture(rate);
		const proposal = await advise(ctx);
		if (proposal.action === "hold") throw Error("incomplete fixture");
		const text = JSON.stringify({
			action: proposal.action,
			evidence: proposal.evidence,
			confidence: "high",
		});
		const usage = { inputTokens: 200, outputTokens: 40 };
		const first = {
			run: async ({ prompt }: { prompt: string }) => {
				expect(prompt).toContain(fresh);
				expect(prompt).not.toContain('"action":');
				expect(prompt).not.toContain(AGENT.id);
				return { text, usage };
			},
		};
		const second = { run: async () => ({ text, usage }) };
		const result = await createReleaseReview(advise, () => first)(ctx);
		expect(result).toMatchObject({
			action: proposal.action,
			candidateDigest: fresh,
			baselineDigest: old,
			evidence: proposal.evidence,
			usage,
		});
		expect(await createReleaseReview(advise, () => second)(ctx)).toEqual(
			result,
		);
	}
});
it("withholds an advisory on disagreement, missing usage, cancellation or changed evidence", async () => {
	const { advise, status } = await fixture(0.2);
	const p = await advise(ctx);
	if (p.action !== "reverse") throw Error("incomplete fixture");
	const text = JSON.stringify({
		action: p.action,
		evidence: p.evidence,
		confidence: "high",
	});
	const usage = { inputTokens: 100, outputTokens: 40 };
	for (const response of [
		{ text: text.replace("reverse", "promote"), usage },
		{ text: text.replace("high", "low"), usage },
		{ text, usage: { ...usage, inputTokens: 0 } },
		{ text: "{}", usage },
	]) {
		expect(
			(
				await createReleaseReview(advise, () => ({
					run: async () => response,
				}))(ctx)
			).action,
		).toBe("hold");
	}
	const controller = new AbortController();
	const abort = createReleaseReview(advise, () => ({
		run: async () => {
			controller.abort();
			return { text, usage };
		},
	}));
	expect((await abort({ ...ctx, signal: controller.signal })).action).toBe(
		"hold",
	);
	const stale = createReleaseReview(advise, () => ({
		run: async () => {
			status.fenceToken = "new";
			return { text, usage };
		},
	}));
	expect((await stale(ctx)).action).toBe("hold");
});
it("keeps deterministic evaluation available when inference is disabled and skips inference for denied work", async () => {
	const { advise, gate } = await fixture(0);
	expect((await createReleaseReview(advise, () => undefined)(ctx)).action).toBe(
		"hold",
	);
	expect((await advise(ctx)).action).toBe("promote");
	let calls = 0;
	const review = createReleaseReview(advise, () => {
		calls++;
		return undefined;
	});
	gate.capacity = false;
	await review(ctx);
	gate.capacity = true;
	gate.dataCompatible = false;
	await review(ctx);
	expect(calls).toBe(0);
});
