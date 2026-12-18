import { describe, expect, it } from "vitest";

import {
	type FuzzValue,
	fuzzTrainable,
	silverEvidenceFromCorpus,
} from "../../src/index.js";

describe("trainable silver fuzz", () => {
	it("holds gold seeds and fail-closed oracles on a pure labeler", () => {
		const fn = (input: FuzzValue) => {
			const text =
				input && Object(input) === input && "text" in input
					? String((input as { text?: unknown }).text ?? "")
					: "";
			return { label: text.includes("invoice") ? "billing" : "other" };
		};
		const report = fuzzTrainable(
			fn,
			[
				{
					input: { text: "invoice overdue" },
					output: { label: "billing" },
				},
			],
			{ methodRef: "shop.classify" },
		);
		expect(report.ok).toBe(true);
		expect(report.seedHolds).toBe(true);
		expect(report.deterministic).toBe(true);
		expect(report.noPollution).toBe(true);
		expect(report.failClosed).toBe(true);
		expect(report.bounded).toBe(true);
	});

	it("fails when the trainable drifts from a blessed gold seed", () => {
		const report = fuzzTrainable(
			() => ({ label: "shipping" }),
			[{ input: { text: "invoice overdue" }, output: { label: "billing" } }],
		);
		expect(report.seedHolds).toBe(false);
		expect(report.ok).toBe(false);
	});

	it("fails when the trainable emits prototype pollution", () => {
		const report = fuzzTrainable(
			() => ({ constructor: { admin: true } }),
			[{ input: { text: "x" } }],
		);
		expect(report.noPollution).toBe(false);
		expect(report.ok).toBe(false);
	});

	it("probes an own __proto__ key, the shape JSON.parse produces", () => {
		const echoesAllButConstructor = (input: FuzzValue): FuzzValue => {
			if (!input || Object(input) !== input || Array.isArray(input)) return {};
			const { constructor: _dropped, ...rest } = input as Record<
				string,
				FuzzValue
			>;
			return rest;
		};
		expect(
			fuzzTrainable(echoesAllButConstructor, [{ input: "x" }]).failClosed,
		).toBe(false);
	});

	it("probes an own __proto__ key alongside each object seed", () => {
		const echoesInputWithSeedText = (input: FuzzValue): FuzzValue => {
			if (!input || Object(input) !== input || !Object.hasOwn(input, "text")) {
				return {};
			}
			const { constructor: _dropped, ...rest } = input as Record<
				string,
				FuzzValue
			>;
			return rest;
		};
		expect(
			fuzzTrainable(echoesInputWithSeedText, [{ input: { text: "x" } }])
				.failClosed,
		).toBe(false);
	});

	it("treats a shared acyclic reference as equal to a deep copy", () => {
		const shared = { region: "eu" };
		const report = fuzzTrainable(
			() => ({ from: shared, to: shared }),
			[
				{
					input: "x",
					output: { from: { region: "eu" }, to: { region: "eu" } },
				},
			],
		);
		expect(report.seedHolds).toBe(true);
		expect(report.deterministic).toBe(true);
	});

	it("does not confuse a cycle with a string that spells the cycle marker", () => {
		const cyclic = (): FuzzValue => {
			const node: Record<string, FuzzValue> = {};
			node.self = node;
			return node;
		};
		const report = fuzzTrainable(cyclic, [
			{ input: "x", output: { self: "[Cycle]" } },
		]);
		expect(report.seedHolds).toBe(false);
		expect(report.deterministic).toBe(true);
	});

	it("corpus evidence stays fail-closed without a live function", () => {
		const evidence = silverEvidenceFromCorpus([
			{ input: { text: "invoice overdue" }, output: { label: "billing" } },
		]);
		expect(evidence.noPollution).toBe(true);
		expect(evidence.seedHolds).toBe(false);
	});
});
