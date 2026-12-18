import { describe, expect, it } from "vitest";

import { diagnosticJson } from "../src/errors.js";

describe("diagnosticJson", () => {
	it("passes undefined through as absent", () => {
		expect(diagnosticJson(undefined)).toBeUndefined();
	});

	it("keeps a JSON value as its parsed copy", () => {
		const received = { name: "a", tags: ["x"], nested: { n: 1 } };
		const copy = diagnosticJson(received);
		expect(copy).toEqual(received);
		expect(copy).not.toBe(received);
	});

	it.each([
		["a bigint", 1n, "[unserializable bigint]"],
		["a function", () => undefined, "[unserializable function]"],
		["a symbol", Symbol("s"), "[unserializable symbol]"],
	])("names %s it cannot serialize", (_label, value, expected) => {
		expect(diagnosticJson(value)).toBe(expected);
	});

	it("names a circular object it cannot serialize", () => {
		const circular = { members: [{}] };
		circular.members.push(circular);
		expect(diagnosticJson(circular)).toBe("[unserializable object]");
	});
});
