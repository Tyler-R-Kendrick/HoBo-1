import { describe, expect, it } from "vitest";
import { parseRelease } from "../../src/freight/release.js";
import {
	type CompatibleReleasePlanInput,
	type DependencyCompatibility,
	evaluateReleaseCompatibility,
	inspectCompatibleReleasePlan,
	type ReleaseCompatibilityEvidence,
	recheckReleaseCompatibility,
} from "../../src/promotion/release-compatibility.js";
import { clock, context, digestOf, T0 } from "../freight/fakes.js";

const api: DependencyCompatibility = {
	dependency: "checkout/api",
	supportedClients: { min: "2.3", max: "2.4" },
	oldestActiveClient: "2.3",
	proposedClient: "2.4",
	currentSchema: 10,
	proposedSchema: 11,
	migration: "expand",
	compatibilityClosed: false,
	recoverySchema: { min: 9, max: 11 },
};

function fixture(dependencies: readonly DependencyCompatibility[] = [api]) {
	const time = clock();
	const ctx = { ...context(time.now), tenant: "north" };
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
	if (!release.ok) throw new Error("invalid release");
	const target = {
		app: "checkout",
		campId: "east/shop",
		provider: "host",
		account: "team-A",
		project: "shop",
		environment: "production",
		resourceId: "web",
	};
	const scope = {
		stepId: "web",
		predecessorId: "2.3.0",
		stateVersion: "v10",
		target,
	};
	const compatibility: ReleaseCompatibilityEvidence = {
		...scope,
		tenant: ctx.tenant,
		observedAt: T0,
		expiresAt: T0 + 1000,
		dependencies,
	};
	const media = {
		mediaType: "application/zip",
		runtime: "static",
		approvalScope: "release.public",
		operation: "publish",
		recovery: "restore",
		assurance: "identical-bytes",
	} as const;
	const step = {
		...scope,
		...media,
		memberKey: "web",
		exposure: { unit: "requests" as const, percent: 100 },
		dependencyIds: [],
		costMinor: 10,
		configDigest: digestOf("cfg"),
		secretVersionDigests: [],
		evidenceDigests: [digestOf("proof")],
		policyVersion: digestOf("policy"),
		probe: {
			tenant: ctx.tenant,
			target,
			revision: "v1",
			observedAt: T0,
			expiresAt: T0 + 10000,
			actions: [
				{
					...media,
					type: "static",
					os: "portable",
					arch: "universal",
					subject: "content",
					unit: "requests",
					percentages: [100],
				} as const,
			],
		},
		compatibility,
	};
	const input: CompatibleReleasePlanInput = {
		release: release.value,
		expiresAt: T0 + 10000,
		generation: 0,
		ceilingMinor: 100,
		currency: "USD",
		stepOrder: ["web"],
		assignments: [step],
	};
	const review = () => inspectCompatibleReleasePlan(input, ctx);
	return { step, ctx, time, compatibility, review };
}

describe("release API and schema compatibility", () => {
	it("allows the inclusive endpoints during delayed mobile review and records a code-only predecessor", () => {
		const { review, compatibility, ctx } = fixture();
		const plan = review();
		if (!plan.ok || !plan.value.assignments[0])
			throw new Error("expected reviewed plan");
		const step = plan.value.assignments[0];
		const result = recheckReleaseCompatibility(step, compatibility, ctx);
		expect(result).toEqual({
			ok: true,
			value: {
				compatibilityDigest: step.compatibilityDigest,
				expiresAt: T0 + 1000,
				recovery: {
					predecessorId: "2.3.0",
					restoreDatabase: false,
					requirements: [
						{ dependency: "checkout/api", schema: { min: 9, max: 11 } },
					],
				},
			},
		});
	});

	it.each([
		{ oldestActiveClient: "2.2.9" },
		{ proposedClient: "2.4.1" },
		{ oldestActiveClient: "" },
		{ supportedClients: { min: "2.4", max: "2.3" } },
		{ proposedSchema: 9 },
		{ proposedSchema: 10 },
		{ proposedSchema: 10.5 },
		{ recoverySchema: { min: 11, max: 10 } },
		{ recoverySchema: { min: 9, max: 10 } },
		{ migration: "none" },
		{ migration: "contract" },
		{ migration: "destructive", compatibilityClosed: true },
		{ migration: "destructive", oldestActiveClient: "2.4" },
	] satisfies Partial<DependencyCompatibility>[])(
		"refuses incompatible dependency %j with remediation",
		(change) => {
			const result = fixture([{ ...api, ...change }]).review();
			expect(result).toMatchObject({
				ok: false,
				reasons: [
					{
						code: "INCOMPATIBLE",
						subject: api.dependency,
						remediation: expect.stringMatching(/\S/u),
					},
				],
			});
		},
	);

	it("accepts an unchanged schema and permits contraction only after retirement with a viable recovery", () => {
		expect(
			fixture([{ ...api, migration: "none", proposedSchema: 10 }]).review().ok,
		).toBe(true);
		const closed = {
			...api,
			migration: "contract" as const,
			oldestActiveClient: "2.4.0",
			compatibilityClosed: true,
		};
		expect(fixture([closed]).review().ok).toBe(true);
		expect(
			fixture([{ ...closed, recoverySchema: { min: 10, max: 10 } }]).review()
				.ok,
		).toBe(false);
	});

	it("uses numeric version order across minor versions", () => {
		const range = {
			...api,
			supportedClients: { min: "2.9", max: "2.10" },
			oldestActiveClient: "2.9",
			proposedClient: "2.10",
		};
		expect(fixture([range]).review().ok).toBe(true);
		expect(fixture([{ ...range, proposedClient: "2.11" }]).review().ok).toBe(
			false,
		);
	});

	it("does not accept missing, stale, contradictory, ambiguous or foreign observations", () => {
		const { step, compatibility, ctx, time } = fixture();
		for (const evidence of [
			undefined,
			{ ...compatibility, dependencies: [] },
			{ ...compatibility, dependencies: [api, api] },
			{ ...compatibility, tenant: "south" },
			{ ...compatibility, stepId: "other" },
			{ ...compatibility, target: { ...step.target, account: "south" } },
			{ ...compatibility, predecessorId: "older" },
			{ ...compatibility, stateVersion: "v9" },
			{ ...compatibility, observedAt: T0 + 1 },
			{ ...compatibility, expiresAt: T0 },
		])
			expect(evaluateReleaseCompatibility(step, evidence, ctx).ok).toBe(false);
		const dependent = {
			...step,
			dependencyIds: ["checkout/api", "checkout/mobile"],
		};
		expect(
			evaluateReleaseCompatibility(dependent, compatibility, ctx),
		).toMatchObject({
			ok: false,
			reasons: [{ subject: "web", code: "INCOMPATIBLE" }],
		});
		expect(
			evaluateReleaseCompatibility(
				dependent,
				{
					...compatibility,
					dependencies: [api, { ...api, dependency: "checkout/mobile" }],
				},
				ctx,
			).ok,
		).toBe(true);
		time.advance(1000);
		expect(evaluateReleaseCompatibility(step, compatibility, ctx).ok).toBe(
			false,
		);
	});

	it("pins facts independent of ordering and freshness, then holds dispatch when support is withdrawn", () => {
		const mobile = { ...api, dependency: "checkout/mobile" };
		const { ctx, time, compatibility, review } = fixture([mobile, api]);
		const plan = review();
		if (!plan.ok || !plan.value.assignments[0])
			throw new Error("expected plan");
		const step = plan.value.assignments[0];
		time.advance(999);
		const fresh = {
			...compatibility,
			observedAt: time.now(),
			expiresAt: time.now() + 1000,
			dependencies: [api, mobile],
		};
		expect(recheckReleaseCompatibility(step, fresh, ctx).ok).toBe(true);
		const changed = {
			...fresh,
			dependencies: [{ ...api, oldestActiveClient: "2.4" }, mobile],
		};
		expect(recheckReleaseCompatibility(step, changed, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "STALE_PLAN" }],
		});
		const withdrawn = {
			...fresh,
			dependencies: [
				api,
				{ ...mobile, supportedClients: { min: "2.4", max: "2.4" } },
			],
		};
		const result = recheckReleaseCompatibility(step, withdrawn, ctx);
		expect(result).toMatchObject({
			ok: false,
			reasons: [{ subject: "checkout/mobile" }],
		});
		time.advance(1);
		expect(recheckReleaseCompatibility(step, compatibility, ctx).ok).toBe(
			false,
		);
		expect(recheckReleaseCompatibility(step, fresh, ctx).ok).toBe(true);
	});
});
