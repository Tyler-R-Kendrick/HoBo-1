import { expect, it } from "vitest";
import { CD_EVENTS } from "../../src/events.js";
import type { SetId } from "../../src/ports.js";
import {
	deliverArtifactRelease,
	type ReleaseDependencies,
	reviewArtifactRelease,
} from "../../src/promotion/index.js";
import { FakeTraffic } from "../rollout/fakes.js";
import { defineReleaseCanaries, digest, resolvedFor } from "./doubles.js";
import { harness } from "./harness.js";
import { APPROVER, camp, fid, HOUR, T0, TENANT } from "./store.js";

function release() {
	const h = harness({ traffic: new FakeTraffic() });
	const policy = {
		...defineReleaseCanaries(h.pipelines),
		preview: camp("preview"),
		staging: camp("stage"),
		production: camp("prod"),
		digest: digest("b"),
		freightId: fid("f1"),
		compatibility: "expand-compatible" as const,
		waitMs: 5000,
		minHealthy: 3,
		maxAgeMs: 4000,
		deadlineMs: T0 + HOUR,
	};
	h.freight.add("f0", { artifactDigest: digest("a") });
	h.freight.add("f1", { artifactDigest: policy.digest });
	h.desired.seed("preview", "f1", resolvedFor("preview", "alpha", "f1"));
	for (const name of ["stage", "prod"])
		h.desired.seed(name, "f0", resolvedFor(name, "alpha", "f0"));
	const hold = { age: 0, fail: false };
	const d: ReleaseDependencies = {
		tenant: TENANT,
		store: h.store,
		desired: h.desired,
		resolver: h.resolver,
		freight: h.freight,
		promotions: h.service,
		pipelines: h.pipelines,
		approvals: h.approvals,
		async route(c) {
			const set = await h.desired.current(c);
			if (!set) return;
			const healthy = !(
				hold.fail &&
				c === policy.production &&
				set.freightId === "f1"
			);
			return {
				setId: set.setId,
				digest: set.freightId === "f1" ? policy.digest : digest("a"),
				healthy,
				observedAtMs: h.clock.now() - hold.age,
				consecutive: healthy ? 4 : 0,
			};
		},
		async wait(ms) {
			h.clock.advance(ms);
		},
	};
	const approve = async (stage: "staging" | "production") => {
		const checked = await reviewArtifactRelease(d, policy, stage, h.ctx());
		if (checked.state !== "review") throw new Error(checked.reason);
		const accepted = await h.approvals.decide(
			{ requestId: checked.requestId, approve: true },
			h.ctx(APPROVER),
		);
		if (!accepted.ok) throw new Error("approval failed");
		return checked.review;
	};
	return { d, h, policy, approve, hold };
}

it("keeps the verified digest in preview, staging and production and binds approvals to differences", async () => {
	const { d, h, policy, approve, hold } = release();
	expect(
		await reviewArtifactRelease(
			d,
			{ ...policy, compatibility: "irreversible" },
			"staging",
			h.ctx(),
		),
	).toMatchObject({ reason: "restore-decision-required" });
	hold.age = 5000;
	expect(
		await reviewArtifactRelease(d, policy, "staging", h.ctx()),
	).toMatchObject({ reason: "unverified-source" });
	hold.age = 0;
	const pending = await reviewArtifactRelease(d, policy, "staging", h.ctx());
	if (pending.state !== "review") throw new Error(pending.reason);
	expect(
		await deliverArtifactRelease(d, pending.review, h.ctx()),
	).toMatchObject({ reason: "approval-required" });
	expect(
		await deliverArtifactRelease(d, await approve("staging"), h.ctx()),
	).toMatchObject({ state: "promoted", routeDigest: policy.digest });
	const review = await approve("production");
	h.resolver.providers.set("prod", "beta");
	expect(await deliverArtifactRelease(d, review, h.ctx())).toMatchObject({
		reason: "unapproved-drift",
	});
	expect((await h.desired.current(policy.production))?.freightId).toBe("f0");
	const authorized = await approve("production");
	const promoted = await deliverArtifactRelease(d, authorized, h.ctx());
	expect(promoted).toMatchObject({
		state: "promoted",
		routeDigest: policy.digest,
		approvedBy: "user:lead@acme",
		priorDigest: digest("a"),
	});
	expect(await deliverArtifactRelease(d, authorized, h.ctx())).toEqual(
		promoted,
	);
	expect(h.store.events(CD_EVENTS.EnvPromoted)).toHaveLength(2);
});

it("restores the prior route after an unhealthy canary, including after driver restart", async () => {
	const { d, h, policy, approve, hold } = release();
	await deliverArtifactRelease(d, await approve("staging"), h.ctx());
	const review = await approve("production");
	hold.fail = true;
	const result = await deliverArtifactRelease(d, review, h.ctx());
	expect(result).toMatchObject({
		state: "restored",
		routeDigest: digest("a"),
		requestedDigest: policy.digest,
		withinBudget: true,
		exposureUpperBoundMs: 2500,
	});
	expect(
		await deliverArtifactRelease(
			{ ...d, promotions: h.restart() },
			review,
			h.ctx(),
		),
	).toEqual(result);
	expect(h.store.events(CD_EVENTS.EnvPromoteRolledBack)).toHaveLength(1);
});

it("rejects unrepresentable deadlines and budgets without time for both phases", async () => {
	const { d, h, policy } = release();
	for (const patch of [
		{ waitMs: 1 },
		{ waitMs: Number.MAX_SAFE_INTEGER },
		{ deadlineMs: Number.MAX_SAFE_INTEGER },
	]) {
		expect(
			await reviewArtifactRelease(
				d,
				{ ...policy, ...patch },
				"staging",
				h.ctx(),
			),
		).toMatchObject({ state: "held", reason: "invalid-wait-budget" });
	}
	expect(h.store.events(CD_EVENTS.EnvPromoted)).toHaveLength(0);
});

it("withholds rollback when a different promotion replaces the unhealthy candidate", async () => {
	const { h, d, policy, approve, hold } = release();
	await deliverArtifactRelease(d, await approve("staging"), h.ctx());
	const review = await approve("production");
	hold.fail = true;
	let swapped = false;
	const changed = {
		...d,
		async wait(ms: number) {
			await d.wait(ms);
			if (swapped) return;
			const old = await h.desired.current(policy.production);
			if (old?.freightId !== policy.freightId) return;
			const other = h.desired.seed(
				"prod",
				"f1",
				resolvedFor("prod", "alpha", "f1"),
			);
			other.predecessorSetId = review.prior.setId;
			swapped = true;
		},
	};
	expect(await deliverArtifactRelease(changed, review, h.ctx())).toMatchObject({
		state: "held",
		reason: "superseded",
	});
	expect(swapped).toBe(true);
	expect(h.store.events(CD_EVENTS.EnvPromoteRolledBack)).toHaveLength(0);
});
it("rejects a stale rollback base and route evidence from the wrong tenant", async () => {
	const { h, d, policy } = release();
	const base = await h.desired.current(policy.production);
	if (!base) throw new Error("Expected predecessor");
	expect(
		(
			await h.service.rollback(
				{
					campId: policy.production,
					reason: "Stale base",
					idempotencyKey: "stale",
					expectedCurrentSetId: "wrong" as SetId,
				},
				h.ctx(),
			)
		).ok,
	).toBe(false);

	const misplaced = await h.desired.current(policy.preview);
	if (!misplaced) throw new Error("Expected preview");
	misplaced.tenant = "other";
	expect(
		await reviewArtifactRelease(d, policy, "staging", h.ctx()),
	).toMatchObject({ reason: "unverified-source" });
});

it("withholds the review on a mismatched approval or invalid health evidence", async () => {
	const { d, h, policy } = release();
	const unbound = {
		...d,
		approvals: {
			...d.approvals,
			request: async () => ({ requestId: "other" }),
		},
	};
	expect(
		await reviewArtifactRelease(unbound, policy, "staging", h.ctx()),
	).toMatchObject({
		state: "held",
		reason: "approval-mismatch",
	});
	const malformed = {
		...d,
		route: async (c: typeof policy.preview) => {
			const proof = await d.route(c);
			return proof && { ...proof, consecutive: 4294967296 };
		},
	};
	expect(
		await reviewArtifactRelease(malformed, policy, "staging", h.ctx()),
	).toMatchObject({
		state: "held",
		reason: "unverified-source",
	});
});

it("holds a release when the ledger returns a malformed attestation", async () => {
	const { d, h, policy } = release();
	Object.defineProperty(d.freight, "isUsable", { value: async () => "false" });
	expect(
		await reviewArtifactRelease(d, policy, "staging", h.ctx()),
	).toMatchObject({
		state: "held",
		reason: "unverified-source",
	});
	expect(h.store.events(CD_EVENTS.EnvPromoted)).toHaveLength(0);
});

it("requires the target's progressive canary checks and binds the review to their configuration", async () => {
	const { d, h, policy, approve } = release();
	const pipeline = await h.pipelines.get(policy.pipeline);
	const node = pipeline?.nodes[0];
	if (!pipeline || !node?.verification) throw new Error("Missing test canary");
	const review = await approve("staging");
	node.stagePercents = [10, 100];
	expect(await deliverArtifactRelease(d, review, h.ctx())).toMatchObject({
		state: "held",
		reason: "unapproved-drift",
	});
	const held = async () =>
		expect(
			await reviewArtifactRelease(d, policy, "staging", h.ctx()),
		).toMatchObject({ state: "held", reason: "unverified-canary" });
	node.stagePercents = [100];
	await held();
	node.stagePercents = [10, 100];
	pipeline.bindle = "acme/other";
	await held();
	pipeline.bindle = "acme/shop";
	node.campIds = ["prod"];
	await held();
	node.campIds = ["stage"];
	node.verification.probes = [];
	await held();
	expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(0);
});

it("refuses to apply when the canary policy changes during the deploy gate", async () => {
	const { d, h, policy, approve } = release();
	const review = await approve("staging");
	const node = (await h.pipelines.get(policy.pipeline))?.nodes[0];
	if (!node) throw new Error("Missing test canary");
	const evaluate = h.gate.evaluate.bind(h.gate);
	h.gate.evaluate = async (input) => {
		const verdict = await evaluate(input);
		node.stagePercents = [20, 100];
		return verdict;
	};
	expect(await deliverArtifactRelease(d, review, h.ctx())).toMatchObject({
		state: "canary-not-applied",
	});
	expect(h.gate.calls).toHaveLength(1);
	expect(h.desired.applied).toHaveLength(0);
	expect(h.rollouts.plans).toHaveLength(0);
	expect(h.store.events(CD_EVENTS.EnvPromoted)).toHaveLength(0);
});
