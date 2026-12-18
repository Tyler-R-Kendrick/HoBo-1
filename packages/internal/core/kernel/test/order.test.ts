import { describe, expect, it } from "vitest";

import {
	compareCodeUnits,
	compareInstants,
	compareKeyTuples,
	compareSemver,
	compareSequences,
	instant,
	keyTuple,
	parseInstant,
	semver,
	sequence,
} from "../src/order.ts";
import {
	assertSortStableAndIdempotent,
	assertTotalOrder,
	fc,
} from "../src/order-laws.ts";

const MAX_INSTANT = 8_640_000_000_000_000;

const instants = fc
	.integer({ min: -MAX_INSTANT, max: MAX_INSTANT })
	.map(instant);

const numericIdentifier = fc.nat({ max: 10_000_000 }).map(String);
const alphanumericIdentifier = fc.stringMatching(
	/^[0-9A-Za-z-]{0,6}[A-Za-z-][0-9A-Za-z-]{0,6}$/u,
);
const prereleaseIdentifier = fc.oneof(
	numericIdentifier,
	alphanumericIdentifier,
);
const semvers = fc
	.record({
		core: fc.tuple(numericIdentifier, numericIdentifier, numericIdentifier),
		prerelease: fc.array(prereleaseIdentifier, { maxLength: 4 }),
		build: fc.option(
			fc.array(fc.stringMatching(/^[0-9A-Za-z-]{1,6}$/u), {
				minLength: 1,
				maxLength: 3,
			}),
			{
				nil: undefined,
			},
		),
	})
	.map(({ core, prerelease, build }) =>
		semver(
			`${core.join(".")}${prerelease.length === 0 ? "" : `-${prerelease.join(".")}`}${
				build === undefined ? "" : `+${build.join(".")}`
			}`,
		),
	);

const keySegments = fc.oneof(
	fc.string({ maxLength: 4 }),
	fc.double({ noNaN: true, noDefaultInfinity: true }),
	fc.integer({ min: -3, max: 3 }),
	fc.bigInt({ min: -3n, max: 3n }),
);
const keyTuples = fc
	.array(keySegments, { maxLength: 4 })
	.map((segments) => keyTuple(...segments));

function isoText(
	milliseconds: number,
	offsetMinutes: number,
	fractionDigits: number,
): string {
	const shifted = new Date(milliseconds + offsetMinutes * 60_000).toISOString();
	const [date, time] = shifted.slice(0, -1).split("T");
	const [clock = "", fraction = ""] = (time ?? "").split(".");
	const sign = offsetMinutes < 0 ? "-" : "+";
	const magnitude = Math.abs(offsetMinutes);
	const zone =
		offsetMinutes === 0
			? "Z"
			: `${sign}${String(Math.floor(magnitude / 60)).padStart(2, "0")}:${String(magnitude % 60).padStart(2, "0")}`;
	const digits =
		fractionDigits === 0
			? ""
			: `.${fraction.padEnd(fractionDigits, "0").slice(0, fractionDigits)}`;
	return `${date}T${clock}${digits}${zone}`;
}

describe("total orders", () => {
	it("compareCodeUnits is a total order on strings", () => {
		assertTotalOrder(compareCodeUnits, fc.string({ unit: "binary" }));
	});

	it("compareInstants is a total order on instants", () => {
		assertTotalOrder(compareInstants, instants);
	});

	it("compareSequences is a total order on sequences", () => {
		assertTotalOrder(compareSequences, fc.maxSafeInteger().map(sequence));
	});

	it("compareSemver is a total order on SemVer text", () => {
		assertTotalOrder(compareSemver, semvers);
	});

	it("compareKeyTuples is a total order on key tuples", () => {
		assertTotalOrder(compareKeyTuples, keyTuples);
	});
});

describe("instant", () => {
	it("orders ISO text by the instant it names, whatever its offset or precision", () => {
		const texts = fc
			.record({
				milliseconds: fc.integer({
					min: Date.UTC(1, 0, 1),
					max: Date.UTC(9998, 11, 31),
				}),
				offsetMinutes: fc.integer({ min: -14 * 60, max: 14 * 60 }),
				fractionDigits: fc.constantFrom(0, 3, 6, 9),
			})
			.map(({ milliseconds, offsetMinutes, fractionDigits }) => {
				const at =
					fractionDigits === 0
						? Math.floor(milliseconds / 1000) * 1000
						: milliseconds;
				return { at, text: isoText(at, offsetMinutes, fractionDigits) };
			});
		fc.assert(
			fc.property(texts, texts, (left, right) => {
				expect(
					compareInstants(parseInstant(left.text), parseInstant(right.text)),
				).toBe(Math.sign(left.at - right.at) || 0);
			}),
		);
	});

	it("orders instants that text comparison misorders", () => {
		const earlier = parseInstant("2026-01-01T10:00:00.5Z");
		const later = parseInstant("2026-01-01T10:00:00.25+00:00");
		const lateOffset = parseInstant("2026-01-01T09:30:00-01:00");
		expect(compareInstants(earlier, later)).toBe(1);
		expect(compareInstants(lateOffset, earlier)).toBe(1);
	});

	it("refuses text that names no calendar time", () => {
		for (const text of [
			"2026-02-30T00:00:00Z",
			"2026-01-01T24:00:00Z",
			"2026-01-01T00:00:00",
			"2026-01-01",
			"yesterday",
			"2026-01-01T00:00:00+19:00",
		]) {
			expect(() => parseInstant(text), text).toThrow(RangeError);
		}
		expect(() => instant(Number.NaN)).toThrow(RangeError);
		expect(() => instant(Number.POSITIVE_INFINITY)).toThrow(RangeError);
	});
});

describe("semver", () => {
	it("follows SemVer 2.0.0 precedence", () => {
		const ascending = [
			"1.0.0-0",
			"1.0.0-alpha",
			"1.0.0-alpha.1",
			"1.0.0-alpha.beta",
			"1.0.0-beta",
			"1.0.0-beta.2",
			"1.0.0-beta.11",
			"1.0.0-rc.1",
			"1.0.0",
			"1.0.0+build.1",
			"1.0.1",
			"1.2.0",
			"1.10.0",
			"2.0.0",
			"10.0.0",
		].map(semver);
		expect(ascending.toReversed().toSorted(compareSemver)).toEqual(ascending);
	});

	it("refuses text that is not SemVer 2.0.0", () => {
		for (const text of [
			"1.0",
			"01.0.0",
			"1.0.0-01",
			"1.0.0-",
			"v1.0.0",
			"1.0.0+",
		]) {
			expect(() => semver(text), text).toThrow(RangeError);
		}
	});
});

describe("sequence and key tuples", () => {
	it("refuses sequences that are not safe integers", () => {
		for (const value of [0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
			expect(() => sequence(value)).toThrow(RangeError);
		}
	});

	it("orders key segments by value, then by kind", () => {
		const ascending = [
			keyTuple(-1),
			keyTuple(1),
			keyTuple(1n),
			keyTuple(2),
			keyTuple("10"),
			keyTuple("9"),
		];
		expect(ascending.toReversed().toSorted(compareKeyTuples)).toEqual(
			ascending,
		);
		expect(compareKeyTuples(keyTuple("a"), keyTuple("a", 1))).toBe(-1);
		expect(() => keyTuple(Number.NaN)).toThrow(RangeError);
	});
});

describe("order laws reject comparators that are not total orders", () => {
	it("rejects a boolean comparator", () => {
		expect(() =>
			assertTotalOrder(
				(left: number, right: number) => Number(left > right),
				fc.integer(),
			),
		).toThrow();
	});

	it("rejects a comparator that calls distinct values equal", () => {
		expect(() =>
			assertTotalOrder(
				(left: string, right: string) =>
					Math.sign(Number(left) - Number(right)) || 0,
				fc.constantFrom("1", "1.0", "2"),
			),
		).toThrow(/equality/u);
	});

	it("rejects localeCompare, which calls distinct strings equal", () => {
		expect(() =>
			assertTotalOrder(
				(left: string, right: string) => left.localeCompare(right),
				fc.constantFrom("\u00e9", "e\u0301", "a", "b"),
			),
		).toThrow(/equality/u);
	});

	it("rejects an intransitive comparator", () => {
		const rock = (left: number, right: number) =>
			left === right ? 0 : (left + 1) % 3 === right ? -1 : 1;
		expect(() =>
			assertTotalOrder(rock, fc.integer({ min: 0, max: 2 })),
		).toThrow(/transitive/u);
	});

	it("rejects an unstable or non-idempotent sort", () => {
		let calls = 0;
		const flaky = (left: number, right: number) => {
			calls += 1;
			return calls % 2 === 0 ? left - right : right - left;
		};
		expect(() =>
			assertSortStableAndIdempotent(flaky, fc.integer({ min: 0, max: 3 })),
		).toThrow();
	});
});
