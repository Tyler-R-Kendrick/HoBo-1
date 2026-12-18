import { describe, expect, it } from "vitest";
import { slow } from "./support/slow.js";

describe("test timeouts for slow runners", () => {
	it("keeps the default minimum and accepts only a larger finite wall-clock limit", () => {
		expect(slow(60_000, {})).toBe(60_000);
		expect(slow(60_000, { HOBO_TEST_TIMEOUT: "300000" })).toBe(300_000);
		for (const value of ["1000", "invalid", "Infinity", "-1"])
			expect(slow(60_000, { HOBO_TEST_TIMEOUT: value })).toBe(60_000);
	});
});
