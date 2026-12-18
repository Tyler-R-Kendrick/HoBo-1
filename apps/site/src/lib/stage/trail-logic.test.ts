import { describe, expect, it } from "vitest";
import { chapters, interpolate, placement } from "./trail-logic";

describe("Ridgeline", () => {
	const stops = [0, 1, 2, 3] as const;
	it.each(chapters)(
		"lands on the same marker in both directions at %s",
		(progress) => {
			const index = chapters.indexOf(progress);
			expect(interpolate(stops, progress)).toBe(index);
			const epsilon = 0.000001;
			expect(interpolate(stops, progress - epsilon)).toBeCloseTo(index, 4);
			expect(interpolate(stops, progress + epsilon)).toBeCloseTo(index, 4);
		},
	);
	it("keeps the ground moving monotonically between stops and clamps overscroll", () => {
		const positions = Array.from({ length: 101 }, (_, i) =>
			interpolate(stops, i / 100),
		);
		expect(positions.every((v, i) => !i || v > positions[i - 1])).toBe(true);
		expect(interpolate(stops, -1)).toBe(0);
		expect(interpolate(stops, 2)).toBe(3);
	});
	it.each([1, 2, 3, 5, 8, 10])("takes the credit at a $%s cap", (cap) =>
		expect(placement(cap, true)).toBe(0),
	);
	it.each([3, 5, 8, 10])(
		"uses the cheaper Worker at a $%s cap after the credit runs out",
		(cap) => expect(placement(cap, false)).toBe(1),
	);
	it.each([1, 2])("stops at the gateway at a $%s cap with no credit", (cap) =>
		expect(placement(cap, false)).toBe(2),
	);
});
