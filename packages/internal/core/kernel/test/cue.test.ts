/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { describe, expect, it } from "vitest";
import {
	CueConstraintError,
	cueParser,
	type GeneratedValidator,
	type Parsed,
} from "../src/cue.js";

type Point = { x: number };

const validatePoint: GeneratedValidator = Object.assign(
	(value: unknown) => {
		const ok =
			typeof value === "object" &&
			value !== null &&
			typeof (value as { x?: unknown }).x === "number";
		validatePoint.errors = ok
			? null
			: [{ instancePath: "/x", keyword: "type", message: "must be number" }];
		return ok;
	},
	{ errors: null },
);

function holey(): number[] {
	const list: number[] = [];
	list[1] = 1;
	return list;
}

const point = cueParser<"Point", Point>("Point", validatePoint);

describe("cueParser", () => {
	it("returns a frozen copy branded with its definition", () => {
		const input = { x: 1, nested: { y: [1] } };
		const parsed: Parsed<"Point", Point> = point.parse(input);
		expect(parsed).toEqual(input);
		expect(parsed).not.toBe(input);
		expect(Object.isFrozen(parsed)).toBe(true);
		const [, nested] = Object.values(parsed);
		expect(Object.isFrozen(nested)).toBe(true);
		expect(Object.isFrozen(Object.values(nested)[0])).toBe(true);
	});

	it("reports the validator's violations as structured errors", () => {
		const result = point.check({ x: "1" });
		expect(result).toEqual({
			ok: false,
			violations: [{ path: "/x", keyword: "type", message: "must be number" }],
		});
		expect(() => point.parse({})).toThrow(CueConstraintError);
		expect(() => point.parse({})).toThrow(TypeError);
	});

	it.each([
		["lone surrogate", { x: 1, s: "\ud800" }, "/s", "utf8"],
		["lone surrogate key", { x: 1, "\udc00": 1 }, "/\udc00", "utf8"],
		["non-finite number", { x: Number.POSITIVE_INFINITY }, "/x", "number"],
		["array hole", { x: 1, a: holey() }, "/a/0", "json"],
		["class instance", { x: 1, d: new Date(0) }, "/d", "json"],
		["undefined", { x: 1, u: undefined }, "/u", "json"],
		["function", { x: 1, f: () => 1 }, "/f", "json"],
		["bigint", { x: 1n }, "/x", "json"],
	])("refuses a value JSON cannot carry: %s", (_name, value, path, keyword) => {
		const result = point.check(value);
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.violations[0]).toMatchObject({ path, keyword });
	});

	it("escapes JSON pointer segments", () => {
		const result = point.check({ x: 1, "a/b~c": Number.NaN });
		expect(!result.ok && result.violations[0]?.path).toBe("/a~1b~0c");
	});
});
