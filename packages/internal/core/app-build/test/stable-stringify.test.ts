import { describe, expect, it } from "vitest";
import { stableStringify } from "../src/events.js";

describe("stableStringify", () => {
	it("keeps a parsed key named __proto__ in sorted output", () => {
		const parsed = JSON.parse('{"b":2,"__proto__":{"a":1}}');
		expect(stableStringify(parsed)).toBe('{"__proto__":{"a":1},"b":2}\n');
	});
});
