import { describe, expect, it } from "vitest";

import { canonicalText } from "../src/suites/cd-kit.js";

describe("cd-kit canonical text", () => {
	it("keeps a parsed __proto__ key and its subtree as data", () => {
		expect(canonicalText(JSON.parse('{"__proto__":{"user":"reader"}}'))).toBe(
			'{"__proto__":{"user":"reader"}}',
		);
	});

	it("keeps a Map entry keyed __proto__ as data", () => {
		expect(canonicalText(new Map([["__proto__", "kept"]]))).toBe(
			'{"__proto__":"kept"}',
		);
	});
});
