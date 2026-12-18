import { Yard as cloudflare } from "@hobo/yard-cloudflare";
import { Yard as vercel } from "@hobo/yard-vercel";
import { defineStation, isYard } from "@hobo/yards";
import { expect, it } from "vitest";

it("registers both public provider factories with no aggregate catalog import", () => {
	const coast = cloudflare({
		name: "custom-edge",
		primitives: { workerModules: {} },
		labels: { greeting: "coast" },
	});
	const origin = vercel({
		name: "custom-origin",
		labels: { greeting: "origin" },
	});
	expect([coast, origin].every(isYard)).toBe(true);
	expect(defineStation("checkout", { yards: [coast, origin] }).yards).toEqual([
		coast,
		origin,
	]);
	expect(coast.labels.greeting).toBe("coast");
	expect(origin.labels.greeting).toBe("origin");
});
