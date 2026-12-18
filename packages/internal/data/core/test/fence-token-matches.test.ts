import { describe, expect, it } from "vitest";
import { fenceTokenMatches } from "../src/index.js";

describe("fenceTokenMatches", () => {
	it("accepts the held fence token", () => {
		expect(
			fenceTokenMatches("fence:orders:tenant-1:7", "fence:orders:tenant-1:7"),
		).toBe(true);
	});

	it("refuses another token of the same or a different length", () => {
		expect(
			fenceTokenMatches("fence:orders:tenant-1:7", "fence:orders:tenant-1:8"),
		).toBe(false);
		expect(
			fenceTokenMatches("fence:orders:tenant-1:7", "fence:orders:tenant-1:70"),
		).toBe(false);
	});

	it("matches a missing token only when none is held", () => {
		expect(fenceTokenMatches(undefined, undefined)).toBe(true);
		expect(fenceTokenMatches("fence:orders:tenant-1:7", undefined)).toBe(false);
		expect(fenceTokenMatches(undefined, "fence:orders:tenant-1:7")).toBe(false);
	});
});
