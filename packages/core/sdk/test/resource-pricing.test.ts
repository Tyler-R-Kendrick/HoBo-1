import { expect, it } from "vitest";
import { defineResource } from "../src/resource.js";

it("represents absent provider pricing as unknown instead of a zero estimate", () => {
	const resource = defineResource({
		type: "kv",
		with: { providerId: "example" },
	});
	expect(resource.cost).toEqual({
		sku: "example.kv",
		unit: "unknown",
		marginalPrice: "",
		pricingStatus: "unknown",
	});
});

it("preserves an explicitly verified zero price", () => {
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: {
				sku: "free",
				unit: "request",
				marginalPrice: "0",
				pricingStatus: "verified-zero",
			},
		},
	});
	expect(resource.cost).toEqual({
		sku: "free",
		unit: "request",
		marginalPrice: "0",
		pricingStatus: "verified-zero",
	});
});

it("makes unverified zero and positive estimates visible in the SDK", () => {
	for (const [marginalPrice, pricingStatus] of [
		["0.00", "unknown"],
		["1.25", "estimate"],
	] as const) {
		const resource = defineResource({
			type: "kv",
			with: {
				providerId: "example",
				cost: { sku: "rate", unit: "hour", marginalPrice },
			},
		});
		expect(resource.cost.pricingStatus).toBe(pricingStatus);
	}
});

it("reports incomplete terms as unknown even when marked verified zero", () => {
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: {
				sku: "free",
				unit: "",
				marginalPrice: "0",
				pricingStatus: "verified-zero",
			},
		},
	});
	expect(resource.cost.pricingStatus).toBe("unknown");
	const missingSku = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: { sku: "", unit: "hour", marginalPrice: "1" },
		},
	});
	expect(missingSku.cost.pricingStatus).toBe("unknown");
});
