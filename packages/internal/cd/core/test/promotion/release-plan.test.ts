import { describe, expect, it } from "vitest";
import { parseRelease } from "../../src/freight/release.js";
import {
	acceptReleasePlan,
	createPlanGeneration,
	explainReleasePlan,
	inspectReleasePlan,
	type ReleasePlanInput,
	recheckReleasePlan,
} from "../../src/promotion/release-plan.js";
import {
	clock,
	context,
	digestOf,
	MemoryEventStore,
} from "../freight/fakes.js";

function fixture() {
	const time = clock();
	const ctx = context(time.now);
	const release = parseRelease(
		JSON.stringify({
			app: "checkout",
			version: "2.4.0",
			v: 1,
			members: [
				{
					key: "web",
					entry: "index.html",
					type: "static",
					os: "portable",
					arch: "universal",
					content: digestOf("site"),
				},
			],
		}),
	);
	if (!release.ok) throw new Error("Invalid release");
	function step(id: string) {
		const target = {
			app: "checkout",
			campId: "east/shop",
			provider: "host",
			account: "team-A",
			project: "shop",
			environment: "production",
			resourceId: id,
		};
		const media = {
			mediaType: "application/zip",
			runtime: "static",
			approvalScope: "release.public",
			operation: "publish",
			recovery: "restore",
			assurance: "identical-bytes",
		} as const;
		const action = {
			...media,
			type: "static",
			os: "portable",
			arch: "universal",
			subject: "content",
			unit: "requests",
			percentages: [100],
		} as const;
		return {
			...media,
			stepId: id,
			memberKey: "web",
			target,
			exposure: { unit: "requests" as const, percent: 100 },
			predecessorId: "old",
			stateVersion: "etag-1",
			costMinor: 10,
			dependencyIds: id === "api" ? [] : ["api"],
			configDigest: digestOf("cfg"),
			secretVersionDigests: [digestOf("owner-v2"), digestOf("owner-v1")],
			evidenceDigests: [digestOf("proof")],
			policyVersion: digestOf("policy"),
			compatibilityDigest: digestOf("compatibility"),
			probe: {
				tenant: ctx.tenant,
				target,
				revision: "v1",
				observedAt: time.now() - 5,
				expiresAt: time.now() + 1000,
				actions: [action],
			},
		};
	}
	const input = {
		release: release.value,
		expiresAt: time.now() + 1000,
		generation: 0,
		ceilingMinor: 100,
		currency: "USD",
		stepOrder: ["api", "web", "worker"],
		assignments: [step("api"), step("web"), step("worker")],
	} satisfies ReleasePlanInput;
	const inspect = (value: ReleasePlanInput) => {
		const result = inspectReleasePlan(value, ctx);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value;
	};
	return { input, ctx, time, inspect, step, reviewed: inspect(input) };
}
describe("frozen application plan", () => {
	it("preserves order of steps and pins every approval input independent of selector order", () => {
		const { input, ctx, reviewed, inspect, step, time } = fixture();
		for (let i = 0; i < 100; i++) {
			const next = input.assignments
				.slice(i % 3)
				.concat(input.assignments.slice(0, i % 3));
			if (i % 2) next.reverse();
			for (const a of next) {
				a.secretVersionDigests.reverse();
				a.probe.observedAt -= 1;
			}
			expect(inspect({ ...input, assignments: next }).planDigest).toEqual(
				reviewed.planDigest,
			);
		}
		expect(Object.isFrozen(reviewed.assignments[0]?.target)).toBe(true);
		const rendered = explainReleasePlan(reviewed).join("\n");
		expect(rendered).toContain("east/shop");
		expect(rendered).toContain("from old at etag-1");
		expect(rendered).not.toContain(digestOf("owner-v1"));
		const stale = (candidate: ReleasePlanInput) =>
			expect(recheckReleasePlan(reviewed, candidate, ctx)).toMatchObject({
				ok: false,
				reasons: [{ code: "STALE_PLAN" }],
			});
		for (const change of [
			{ ceilingMinor: 99 },
			{ generation: 1 },
			{ currency: "GBP" },
			{ expiresAt: input.expiresAt + 1 },
			{ stepOrder: ["api", "worker", "web"] },
			{
				stepOrder: [...input.stepOrder, "new"],
				assignments: [...input.assignments, step("new")],
			},
		])
			stale({ ...input, ...change });
		for (const change of [
			{ predecessorId: "moved" },
			{ stateVersion: "etag-2" },
			{ costMinor: 11 },
			{ configDigest: digestOf("changed") },
			{ policyVersion: digestOf("revoked") },
			{ secretVersionDigests: [digestOf("rotated")] },
			{ evidenceDigests: [digestOf("untrusted")] },
			{ compatibilityDigest: digestOf("schema") },
			{ dependencyIds: ["web"] },
			{ memberKey: "unknown" },
			{ approvalScope: "other" },
			{ operation: "delete" },
			{ probe: { ...step("api").probe, revision: "new" } },
		]) {
			stale({
				...input,
				assignments: [
					{ ...step("api"), ...change },
					step("web"),
					step("worker"),
				],
			});
		}
		time.advance(1000);
		stale(input);
	});
	it("rejects cycles and over-budget requests before acquiring a generation", () => {
		const { input, ctx, step } = fixture();
		expect(
			inspectReleasePlan({ ...input, ceilingMinor: 29 }, ctx),
		).toMatchObject({ ok: false, reasons: [{ code: "BUDGET_EXCEEDED" }] });
		expect(
			inspectReleasePlan(
				{
					...input,
					assignments: [
						{ ...step("api"), dependencyIds: ["web"] },
						step("web"),
						step("worker"),
					],
				},
				ctx,
			).ok,
		).toBe(false);
	});
	it("rechecks approval and preserves only one accepted generation through a race and restart", async () => {
		const store = new MemoryEventStore();
		const { input, ctx, inspect } = fixture();
		const run = (budget: number, approved: boolean) => {
			const current = { ...input, ceilingMinor: budget };
			return acceptReleasePlan(
				inspect(current),
				{
					...createPlanGeneration(store, ctx.tenant, "checkout"),
					refresh: async () => current,
					approved: async () => approved,
				},
				ctx,
			);
		};
		expect((await run(99, false)).ok).toBe(false);
		expect(store.appendCalls).toBe(0);
		const results = await Promise.all([run(50, true), run(75, true)]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.find((r) => !r.ok)).toMatchObject({
			reasons: [{ code: "CONFLICT", message: "Target state version is now 1" }],
		});
		expect(
			await createPlanGeneration(store, ctx.tenant, "checkout").current(),
		).toBe(1);
		expect((await run(50, true)).ok).toBe(false);
		expect(
			await createPlanGeneration(store, ctx.tenant, "checkout").current(),
		).toBe(1);
	});
});
