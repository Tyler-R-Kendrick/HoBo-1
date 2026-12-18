import { describe, expect, it, vi } from "vitest";
import {
	createTargetPricingInventory,
	quoteTargetPricing,
	targetPricingModel,
	targetPricingUnavailable,
} from "../../../../economics/pricing/src/target-pricing.js";
import {
	makeScenario,
	perUnitCharge,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import { assessBindingFinancialInventory } from "../src/binding-financial-inventory.js";

const owners = ["worker"];
const binding = {
	ownerId: "worker",
	bindingId: "email",
	action: "create" as const,
	fingerprint: `sha256:${"a".repeat(64)}`,
};
const subject = {
	resourceId: "worker/email",
	providerId: "cloud",
	providerAccountRef: "account",
	productId: "email-send",
};
const separate = { ...binding, coverage: "separate" as const, subject };
const included = { ...binding, coverage: "included" as const };

describe("financial coverage for plan bindings", () => {
	it("requires exactly one declaration for each observed binding", () => {
		const verify = vi.fn(() => true);
		expect(
			assessBindingFinancialInventory(owners, [binding], [], verify),
		).toMatchObject({
			status: "coverage-incomplete",
			reason: "missing-coverage",
		});
		expect(verify).not.toHaveBeenCalled();
		expect(
			assessBindingFinancialInventory(owners, [], [included], () => true),
		).toMatchObject({
			status: "coverage-incomplete",
			reason: "unexpected-coverage",
		});
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding],
				[included, included],
				() => true,
			),
		).toMatchObject({
			status: "coverage-incomplete",
			reason: "duplicate-coverage",
		});
	});
	it("requires an exact owner, binding, action and fingerprint match", () => {
		for (const changed of [
			{ ...included, ownerId: "other" },
			{ ...included, bindingId: "other" },
			{ ...included, action: "delete" as const },
			{ ...included, fingerprint: `sha256:${"b".repeat(64)}` },
		]) {
			expect(
				assessBindingFinancialInventory(
					owners,
					[binding],
					[changed],
					() => true,
				).status,
			).toBe("coverage-incomplete");
		}
	});
	it("adds a separate subject for pricing rather than assuming zero cost", () => {
		const verify = vi.fn(() => true);
		const result = assessBindingFinancialInventory(
			owners,
			[binding],
			[separate],
			verify,
		);
		expect(result).toMatchObject({
			status: "coverage-complete",
			subjects: [subject],
		});
		expect(verify).toHaveBeenCalledOnce();
	});
	it("requires host verification even when cost is included in the owner", () => {
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding],
				[included],
				() => false,
			),
		).toMatchObject({ status: "coverage-unverified", reason: "denied" });
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding],
				[included],
				() => true,
			),
		).toMatchObject({ status: "coverage-complete", subjects: [] });
	});
	it("rejects throwing and asynchronous host verification", () => {
		expect(
			assessBindingFinancialInventory(owners, [binding], [included], () => {
				throw new Error("unavailable");
			}),
		).toMatchObject({ status: "coverage-unverified", reason: "unavailable" });
		const asyncVerify = vi.fn().mockResolvedValue(true);
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding],
				[included],
				asyncVerify,
			),
		).toMatchObject({
			status: "coverage-unverified",
			reason: "invalid-result",
		});
		const rejectedVerify = vi.fn().mockRejectedValue(new Error("unavailable"));
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding],
				[included],
				rejectedVerify,
			),
		).toMatchObject({
			status: "coverage-unverified",
			reason: "invalid-result",
		});
	});
	it("does not accept a separate subject hidden in included coverage", () => {
		const misdeclared = { ...included, subject };
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding],
				[misdeclared],
				() => true,
			).status,
		).toBe("coverage-incomplete");
	});
	it("returns stable, immutable subjects independent of declaration order", () => {
		const second = { ...binding, bindingId: "other" };
		const other = {
			...separate,
			...second,
			subject: { ...subject, resourceId: "worker/other" },
		};
		const result = assessBindingFinancialInventory(
			owners,
			[binding, second],
			[other, separate],
			() => true,
		);
		expect(result.status).toBe("coverage-complete");
		if (result.status !== "coverage-complete")
			throw new Error("inventory incomplete");
		expect(result.subjects.map((entry) => entry.resourceId)).toEqual([
			"worker/email",
			"worker/other",
		]);
		expect(Object.isFrozen(result.subjects)).toBe(true);
		expect(Object.isFrozen(result.subjects[0])).toBe(true);
		expect(result.coverage.map((entry) => entry.bindingId)).toEqual([
			"email",
			"other",
		]);
		expect(Object.isFrozen(result.coverage)).toBe(true);
		expect(Object.isFrozen(result.coverage[0])).toBe(true);
	});
	it("snapshots claims before calling the host verifier", () => {
		const suppliedSubject = { ...subject };
		const declaration = {
			...binding,
			coverage: "separate" as const,
			subject: suppliedSubject,
		};
		const result = assessBindingFinancialInventory(
			owners,
			[binding],
			[declaration],
			(claim) => {
				suppliedSubject.productId = "changed";
				expect(Object.isFrozen(claim)).toBe(true);
				if (claim.coverage !== "separate") return false;
				expect(Object.isFrozen(claim.subject)).toBe(true);
				return claim.subject.productId === "email-send";
			},
		);
		expect(result).toMatchObject({
			status: "coverage-complete",
			subjects: [{ productId: "email-send" }],
		});
	});
	it("rejects subject identities that collide with a resource or another subject", () => {
		const collide = {
			...separate,
			subject: { ...subject, resourceId: "worker" },
		};
		expect(
			assessBindingFinancialInventory(owners, [binding], [collide], () => true)
				.status,
		).toBe("coverage-incomplete");
		const second = { ...binding, bindingId: "other" };
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding, second],
				[separate, { ...separate, ...second }],
				() => true,
			).status,
		).toBe("coverage-incomplete");
	});
	it("bounds the inventory and rejects duplicate observations", () => {
		expect(
			assessBindingFinancialInventory(
				owners,
				[binding, binding],
				[included],
				() => true,
			).status,
		).toBe("coverage-incomplete");
		expect(
			assessBindingFinancialInventory(
				owners,
				Array(257).fill(binding),
				[],
				() => true,
			).status,
		).toBe("coverage-incomplete");
		expect(
			assessBindingFinancialInventory(Array(1), [], [], () => true).status,
		).toBe("coverage-incomplete");
	});
	it("enforces the pricing inventory limit across owners and separate subjects", () => {
		const resourceIds = Array.from({ length: 256 }, (_, index) =>
			index === 0 ? "worker" : `resource-${index}`,
		);
		expect(
			assessBindingFinancialInventory(
				resourceIds,
				[binding],
				[separate],
				() => true,
			),
		).toMatchObject({
			status: "coverage-incomplete",
			reason: "inventory-limit",
		});
		expect(
			assessBindingFinancialInventory(
				resourceIds.slice(0, 255),
				[binding],
				[separate],
				() => true,
			).status,
		).toBe("coverage-complete");
	});
	it("keeps a separate binding unavailable until a pricing model covers it", () => {
		const bindingSubject = {
			resourceId: "worker/email",
			providerId: "sandbox",
			providerAccountRef: "account-a",
			productId: "sandbox",
		};
		const coverage = assessBindingFinancialInventory(
			owners,
			[binding],
			[{ ...separate, subject: bindingSubject }],
			() => true,
		);
		if (coverage.status !== "coverage-complete")
			throw new Error("coverage incomplete");
		const digest = `sha256:${"c".repeat(64)}`;
		const inventory = createTargetPricingInventory({
			targetId: "target-a",
			tenantId: "tenant-a",
			planDigest: digest,
			complete: true,
			evidenceRef: "inventory:1",
			resources: [
				{
					resourceId: "worker",
					providerId: "sandbox",
					providerAccountRef: "account-a",
					productId: "sandbox",
				},
				...coverage.subjects,
			],
		});
		expect(
			quoteTargetPricing(inventory, targetPricingUnavailable("no terms")),
		).toMatchObject({ ok: false, code: "PRICING_MODEL_UNAVAILABLE" });
		const candidate = workload("agreement-a", [usage("minute", "1", "minute")]);
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "1")],
			candidate: [candidate, candidate],
		});
		const model = (
			bindings: { resourceId: string; candidateIndex: number }[],
		) =>
			targetPricingModel({
				modelId: "terms",
				revision: "1",
				planDigest: digest,
				scenario,
				bindings,
			});
		expect(
			quoteTargetPricing(
				inventory,
				model([{ resourceId: "worker", candidateIndex: 0 }]),
			),
		).toMatchObject({ ok: false, code: "TARGET_PRICING_INCOMPLETE" });
		expect(
			quoteTargetPricing(
				inventory,
				model([
					{ resourceId: "worker", candidateIndex: 0 },
					{ resourceId: "worker/email", candidateIndex: 1 },
				]),
			),
		).toMatchObject({ ok: true });
	});
	it("matches every two-binding coverage combination before verification", () => {
		const second = { ...binding, bindingId: "other" };
		const observations = [binding, second];
		for (let observedMask = 0; observedMask < 4; observedMask++) {
			for (let declaredMask = 0; declaredMask < 4; declaredMask++) {
				for (const verified of [false, true]) {
					const selected = observations.filter(
						(_, index) => observedMask & (1 << index),
					);
					const declarations = observations
						.filter((_, index) => declaredMask & (1 << index))
						.map((entry) => ({ ...entry, coverage: "included" as const }));
					const result = assessBindingFinancialInventory(
						owners,
						selected,
						declarations,
						() => verified,
					);
					const expected =
						observedMask !== declaredMask
							? "coverage-incomplete"
							: declaredMask !== 0 && !verified
								? "coverage-unverified"
								: "coverage-complete";
					expect(
						result.status,
						`${observedMask}:${declaredMask}:${verified}`,
					).toBe(expected);
				}
			}
		}
	});
});
