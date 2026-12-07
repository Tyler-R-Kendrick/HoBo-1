import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ConsumptionSchema } from "../../pricing/src/_generated/pricing_pb.js";
import { incrementalEntitlementClaims } from "../src/iac-incremental-claims.js";

const row = (kind: string, sourceId: string, decimal: string, unit: string) =>
	create(ConsumptionSchema, { kind, sourceId, quantity: { decimal, unit } });

describe("incrementalEntitlementClaims", () => {
	it.each([
		[
			"non-billing-currency",
			[row("commitment", "commitment-a", "1", "EUR")],
			[],
		],
		["unsupported-kind", [row("grant", "m", "1", "minute")], []],
		["empty-kind", [row("", "m", "1", "minute")], []],
		["uppercase-kind", [row("ALLOWANCE", "m", "1", "minute")], []],
		[
			"mixed-unsupported",
			[row("allowance", "a", "1", "minute"), row("grant", "m", "1", "minute")],
			[],
		],
		[
			"unsupported-in-base",
			[row("allowance", "a", "2", "minute")],
			[row("waiver", "m", "1", "minute")],
		],
	])("fails closed on %s", (_label, full, base) => {
		expect(incrementalEntitlementClaims(full, base, "USD")).toBeUndefined();
	});

	it("rounds native allowances up, separates bucket scales, and is order-independent", () => {
		expect(
			incrementalEntitlementClaims(
				[row("allowance", "allowance-a", "1.5", "minute")],
				[],
				"USD",
			),
		).toEqual([
			{ bucketId: "allowance-a", unit: "minute", units: 2, kind: "allowance" },
		]);
		expect(
			incrementalEntitlementClaims(
				[
					row("allowance", "allowance-a", "500000", "minute"),
					row("credit", "credit-a", "1.5", "USD"),
				],
				[row("allowance", "allowance-a", "400000", "minute")],
				"USD",
			),
		).toEqual([
			{
				bucketId: "allowance-a",
				unit: "minute",
				units: 100_000,
				kind: "allowance",
			},
			{
				bucketId: "credit-a",
				unit: "USD.micros",
				units: 1_500_000,
				kind: "credit",
			},
		]);
		const shared = [
			row("credit", "wallet-a", "1", "USD"),
			row("commitment", "wallet-a", "2", "USD"),
		];
		expect(incrementalEntitlementClaims(shared, [], "USD")).toEqual([
			{
				bucketId: "wallet-a",
				unit: "USD.micros",
				units: 2_000_000,
				kind: "commitment",
			},
			{
				bucketId: "wallet-a",
				unit: "USD.micros",
				units: 1_000_000,
				kind: "credit",
			},
		]);
		expect(
			incrementalEntitlementClaims([...shared].reverse(), [], "USD"),
		).toEqual(incrementalEntitlementClaims(shared, [], "USD"));
	});
});
