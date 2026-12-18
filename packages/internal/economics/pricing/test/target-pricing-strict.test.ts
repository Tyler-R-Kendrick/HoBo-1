import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { TargetPricingBindingSchema } from "../src/_generated/pricing_pb.js";
import {
	assessTargetPricing,
	createTargetPricingInventory,
	quoteTargetPricing,
	targetPricingModel,
	targetPricingUnavailable,
} from "../src/target-pricing.js";
import { makeScenario, perUnitCharge, usage, workload } from "./fixtures.js";

const digest = `sha256:${"a".repeat(64)}`;
function fixture() {
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", "0.25")],
		candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
	});
	const input = {
		modelId: "terms",
		revision: "1",
		planDigest: digest,
		scenario,
		bindings: [{ resourceId: "r", candidateIndex: 0 }],
	};
	const inventory = createTargetPricingInventory({
		targetId: "yard",
		tenantId: "tenant-a",
		planDigest: digest,
		complete: true,
		evidenceRef: "inventory:1",
		resources: [
			{
				resourceId: "r",
				providerId: "sandbox",
				providerAccountRef: "account-a",
				productId: "sandbox",
			},
		],
	});
	return { scenario, input, inventory };
}

describe("strict developer target pricing data", () => {
	it("does not normalize unrecognized inventory fields into unpriced permission", () => {
		for (const location of ["inventory", "resource"] as const) {
			const { inventory } = fixture();
			const altered =
				location === "inventory" ? inventory : inventory.resources[0];
			if (altered === undefined) throw new Error("fixture resource missing");
			Object.defineProperty(altered, "unmodeledCharge", {
				value: "100",
				enumerable: true,
			});
			expect(
				quoteTargetPricing(inventory, targetPricingUnavailable("no model")),
				location,
			).toMatchObject({
				ok: false,
				code: "TARGET_INVENTORY_INCOMPLETE",
			});
			expect(() => createTargetPricingInventory(inventory), location).toThrow();
		}
	});

	it("returns an explicit rejection for malformed inventories", () => {
		const { inventory } = fixture();
		const unavailable = targetPricingUnavailable("no model");
		for (const malformed of [
			{},
			{ ...inventory, targetId: 123 },
			{ ...inventory, resources: [null] },
			{ ...inventory, $typeName: "foreign.Inventory" },
		]) {
			expect(
				// @ts-expect-error Exercise an untrusted JavaScript caller at the typed boundary.
				quoteTargetPricing(malformed, unavailable),
			).toMatchObject({
				ok: false,
				code: "TARGET_INVENTORY_INCOMPLETE",
			});
		}
	});

	it("rejects nested and revoked proxies before invoking their traps", () => {
		const { inventory, input } = fixture();
		let traps = 0;
		const resource = inventory.resources[0];
		if (resource === undefined) throw new Error("fixture resource missing");
		inventory.resources[0] = new Proxy(resource, {
			getPrototypeOf(target) {
				traps++;
				return Reflect.getPrototypeOf(target);
			},
			ownKeys(target) {
				traps++;
				return Reflect.ownKeys(target);
			},
		});
		expect(
			quoteTargetPricing(inventory, targetPricingUnavailable("no model")),
		).toMatchObject({ ok: false });
		expect(() => createTargetPricingInventory(inventory)).toThrow();
		const revoked = Proxy.revocable(input.scenario, {});
		revoked.revoke();
		expect(() =>
			targetPricingModel({ ...input, scenario: revoked.proxy }),
		).toThrow();
		expect(traps).toBe(0);
	});
	it.each([
		"surcharge",
		"length",
		"undefined",
		"array-property",
		"sparse-array",
		"wrapper-metadata",
	])("rejects unsupported nested %s before it can disappear", (kind) => {
		const { scenario, input, inventory } = fixture();
		const charges = scenario.catalog?.rateCards[0]?.charges;
		const charge = charges?.[0];
		if (!charges || !charge) throw new Error("fixture charge missing");
		if (kind === "surcharge")
			Object.defineProperty(charge, "surcharge", {
				value: { amount: "100", currency: "USD" },
				enumerable: true,
			});
		if (kind === "length")
			Object.defineProperty(charge, "length", { value: 100, enumerable: true });
		if (kind === "undefined")
			Object.defineProperty(charge, "unknown", {
				value: undefined,
				enumerable: true,
			});
		if (kind === "array-property")
			Object.defineProperty(charges, "extra", {
				value: "additional-charge",
				enumerable: true,
			});
		if (kind === "sparse-array") charges.length = 2;
		if (kind === "wrapper-metadata")
			Object.defineProperty(charge.variant, "$unknown", {
				value: [],
				enumerable: true,
			});
		expect(() => targetPricingModel(input)).toThrow();
		const valid = fixture();
		const availability = targetPricingModel(valid.input);
		if (
			availability.state.case !== "model" ||
			!availability.state.value.scenario
		)
			throw new Error("model missing");
		availability.state.value.scenario = scenario;
		const code =
			kind === "array-property" || kind === "sparse-array"
				? "PRICING_INPUT_TOO_LARGE"
				: "PRICING_MODEL_INVALID";
		expect(quoteTargetPricing(inventory, availability)).toMatchObject({
			ok: false,
			code,
		});
		const assessment = assessTargetPricing(inventory, availability);
		expect(assessment.quote).toMatchObject({ ok: false, code });
		expect(assessment.providerCoverage.providers).not.toContainEqual(
			expect.objectContaining({ status: "quoted" }),
		);
	});

	it("fails closed if an explicitly undefined optional field would disappear", () => {
		const { scenario, input } = fixture();
		const effective = scenario.catalog?.rateCards[0]?.effective;
		if (!effective) throw new Error("fixture interval missing");
		effective.end = undefined;
		expect(() => targetPricingModel(input)).toThrow();
	});

	it("does not turn malformed unavailable data into unpriced permission", () => {
		const { inventory } = fixture();
		const unavailable = targetPricingUnavailable("no model");
		if (unavailable.state.case !== "unavailable")
			throw new Error("unavailable missing");
		Object.defineProperty(unavailable.state.value, "unmodeledCharge", {
			value: "100",
			enumerable: true,
		});
		expect(quoteTargetPricing(inventory, unavailable)).toMatchObject({
			ok: false,
			code: "PRICING_MODEL_INVALID",
		});
	});

	it("rejects accessors, exotic prototypes, cycles and oversized raw scenarios without invoking getters", () => {
		for (const kind of [
			"accessor",
			"prototype",
			"cycle",
			"oversized",
		] as const) {
			const { scenario, input } = fixture();
			let called = false;
			if (kind === "accessor")
				Object.defineProperty(scenario, "extra", {
					enumerable: true,
					get: () => {
						called = true;
						return "x";
					},
				});
			if (kind === "prototype")
				Object.setPrototypeOf(scenario, { unsupported: true });
			if (kind === "cycle")
				Object.defineProperty(scenario, "extra", {
					enumerable: true,
					value: scenario,
				});
			if (kind === "oversized") {
				const first = scenario.candidate[0];
				if (first === undefined) throw new Error("scenario has no candidate");
				scenario.candidate = Array.from({ length: 1025 }, () => first);
			}
			expect(() => targetPricingModel(input), kind).toThrow();
			expect(called, kind).toBe(false);
		}
	});

	it("retains valid generated message metadata and rejects unknown wire data", () => {
		const { scenario, input, inventory } = fixture();
		Object.defineProperty(scenario, "$unknown", {
			value: [],
			enumerable: true,
		});
		const binding = create(TargetPricingBindingSchema, {
			resourceId: "r",
			candidateIndex: 0,
		});
		const availability = targetPricingModel({ ...input, bindings: [binding] });
		if (
			availability.state.case !== "model" ||
			!availability.state.value.scenario
		)
			throw new Error("model missing");
		expect(availability.state.value.scenario.$typeName).toBe(
			"hobo.pricing.QuoteScenario",
		);
		expect(availability.state.value.bindings[0]?.$typeName).toBe(
			"hobo.pricing.TargetPricingBinding",
		);
		expect(quoteTargetPricing(inventory, availability)).toMatchObject({
			ok: true,
		});
		const other = fixture();
		Object.defineProperty(other.scenario, "$unknown", {
			value: [{ no: 999, wireType: 0, data: new Uint8Array([1]) }],
			enumerable: true,
		});
		expect(() => targetPricingModel(other.input)).toThrow();
	});
});
