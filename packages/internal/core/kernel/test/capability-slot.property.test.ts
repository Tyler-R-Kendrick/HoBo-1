// Property tests for the `slotBinding()` parse boundary (ADR-0157).
//
// The example-based suite in `capability-slot.test.ts` pins named refusals.
// These properties pin the claims that only hold over *all* inputs: the
// credential screen is total at every depth, the canonical form is a function
// of the configuration rather than of key insertion order, and the result is
// deep-frozen and key-sorted wherever a property bag appears.
//
// Determinism: every run is seeded so a failure reproduces exactly. Re-running
// with the same fast-check version and seed replays the same inputs.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	CAPABILITY_SLOTS,
	SLOT_BINDING_CONTRACT,
	type SlotBindingInput,
	slotBinding,
} from "../src/index.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../src/json.js";

import {
	hiddenCredentialArb,
	safePropertiesArb,
} from "./credential-arbitraries.js";

/** Fixed seed: a counterexample found here is reproducible verbatim. */
const SEED = 20260817;
const RUNS = 300;

const slotArb = fc.constantFrom(...CAPABILITY_SLOTS);

const inputArb = fc
	.record({
		slot: slotArb,
		profile: fc.constantFrom(
			"data.postgres/v1",
			"web.static/v2",
			"kv.redis/v10",
		),
		productId: fc.constantFrom("aws.rds-postgres/v1", "gcp.cloud-sql/v1"),
		properties: safePropertiesArb,
	})
	.map((value): SlotBindingInput => value);

function byCodeUnit(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function assertKeysSortedDeep(value: JsonValue): void {
	if (Array.isArray(value)) {
		for (const entry of value) assertKeysSortedDeep(entry);
		return;
	}
	if (value === null || !isJsonObject(value)) return;
	const keys = Object.keys(value);
	expect(keys).toStrictEqual([...keys].sort(byCodeUnit));
	for (const entry of Object.values(value)) assertKeysSortedDeep(entry);
}

function assertFrozenDeep(value: JsonValue): void {
	if (value === null || !isJsonObject(value)) return;
	expect(Object.isFrozen(value)).toBe(true);
	for (const entry of Object.values(value)) assertFrozenDeep(entry);
}

/** Rebuild with every object's keys reversed: same configuration, other order. */
function reverseKeyOrder(value: JsonValue) {
	if (Array.isArray(value)) return value.map(reverseKeyOrder);
	if (value === null || !isJsonObject(value)) return value;
	const out: JsonObject = Object.fromEntries(
		Object.entries(value)
			.reverse()
			.map(([key, entry]) => [key, reverseKeyOrder(entry)]),
	);
	return out;
}

function refusalOf(fn: () => JsonValue) {
	try {
		fn();
		return { code: "NO_THROW", message: "" };
	} catch (error) {
		// SAFETY: assertion required at this I/O or test boundary.
		const failure = error as { code?: string; message?: string };
		return { code: failure.code ?? "NO_CODE", message: failure.message ?? "" };
	}
}

describe("slotBinding is a total, canonical parse boundary", () => {
	it("freezes the record and sorts property keys at every depth", () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				const binding = slotBinding(input);
				expect(binding.contract).toBe(SLOT_BINDING_CONTRACT);
				assertFrozenDeep(binding);
				assertKeysSortedDeep(binding.properties);
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("refuses a credential-shaped key at any depth", () => {
		fc.assert(
			fc.property(
				slotArb,
				hiddenCredentialArb,
				(slot, { credentialKey, properties }) => {
					const { code, message } = refusalOf(() =>
						slotBinding({
							slot,
							profile: "data.postgres/v1",
							productId: "aws.rds-postgres/v1",
							properties,
						}),
					);
					expect(code).toBe("SLOT_BINDING_CREDENTIAL_PROPERTY");
					// The refusal must name the offending key and the fix, not
					// just fail: a code with an empty message is not remediation.
					expect(message).toContain(credentialKey);
					expect(message).toContain("secretRef");
				},
			),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("is deterministic: the same input twice is deep-equal", () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				expect(slotBinding(input)).toStrictEqual(slotBinding(input));
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("ignores key insertion order at every depth", () => {
		fc.assert(
			fc.property(inputArb, (input) => {
				const reordered = {
					...input,
					// SAFETY: assertion required at this I/O or test boundary.
					properties: reverseKeyOrder(input.properties) as JsonObject,
				};
				expect(slotBinding(reordered)).toStrictEqual(slotBinding(input));
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});
});
