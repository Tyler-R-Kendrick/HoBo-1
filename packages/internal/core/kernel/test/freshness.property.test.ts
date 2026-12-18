import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { boundedExpiryMs, isFresh, LATEST_EPOCH_MS } from "../src/freshness.js";

const CHECK = { seed: 1219, numRuns: 2_000 };

const epochMs = fc.oneof(
	fc.integer({ min: 0, max: LATEST_EPOCH_MS }),
	fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
	fc.constantFrom(0, 1, LATEST_EPOCH_MS - 1, LATEST_EPOCH_MS),
);
const durationMs = fc.oneof(
	fc.integer({ min: 0, max: 86_400_000 }),
	fc.integer({ min: 0, max: LATEST_EPOCH_MS }),
	fc.constantFrom(0, 1, LATEST_EPOCH_MS),
);
const unusable = fc.oneof(
	fc.constantFrom(
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		-1,
		-Number.MIN_VALUE,
		LATEST_EPOCH_MS + 1,
		Number.MAX_VALUE,
		-Number.MAX_VALUE,
	),
	fc.double({ min: LATEST_EPOCH_MS + 1, noNaN: true }),
	fc.double({ max: -Number.MIN_VALUE, noNaN: true }),
);
const anyNumber = fc.oneof(epochMs, durationMs, unusable, fc.double());

function exactlyFresh(
	stamp: number,
	now: number,
	ttl: number,
	skew: number,
): boolean {
	const age = BigInt(now) - BigInt(stamp);
	return age >= -BigInt(skew) && age < BigInt(ttl);
}

describe("isFresh", () => {
	it("matches exact integer arithmetic for every in-range tuple", () => {
		fc.assert(
			fc.property(
				epochMs,
				epochMs,
				durationMs,
				durationMs,
				(stamp, now, ttl, skew) =>
					isFresh(stamp, now, ttl, skew) ===
					exactlyFresh(stamp, now, ttl, skew),
			),
			CHECK,
		);
	});

	it("refuses any tuple with a non-finite, negative or post-Date value", () => {
		fc.assert(
			fc.property(
				fc.tuple(anyNumber, anyNumber, anyNumber, anyNumber),
				fc.nat({ max: 3 }),
				unusable,
				(tuple, position, bad) => {
					const values: [number, number, number, number] = [...tuple];
					values[position] = bad;
					return !isFresh(...values);
				},
			),
			CHECK,
		);
	});

	it("refuses every stamp dated further ahead than the skew", () => {
		fc.assert(
			fc.property(epochMs, durationMs, durationMs, (now, ttl, skew) => {
				const stamp = now + skew + 1;
				fc.pre(stamp <= LATEST_EPOCH_MS);
				return !isFresh(stamp, now, ttl, skew);
			}),
			CHECK,
		);
	});

	it("includes the skew edge and excludes the expiry edge", () => {
		const now = 1_800_000_000_000;
		for (const ttl of [1, 2, 1_000]) {
			for (const skew of [0, 1, 500]) {
				expect(isFresh(now + skew, now, ttl, skew)).toBe(true);
				expect(isFresh(now + skew + 1, now, ttl, skew)).toBe(false);
				expect(isFresh(now - ttl + 1, now, ttl, skew)).toBe(true);
				expect(isFresh(now - ttl, now, ttl, skew)).toBe(false);
			}
		}
		expect(isFresh(now, now, 0, 0)).toBe(false);
	});
});

describe("boundedExpiryMs", () => {
	it("never outlives its source or its own lifetime", () => {
		fc.assert(
			fc.property(anyNumber, anyNumber, anyNumber, (now, ttl, source) => {
				const expiry = boundedExpiryMs(now, ttl, source);
				return (
					Number.isFinite(expiry) &&
					expiry >= 0 &&
					(expiry === 0 || (expiry <= source && expiry <= now + ttl))
				);
			}),
			CHECK,
		);
	});
});
