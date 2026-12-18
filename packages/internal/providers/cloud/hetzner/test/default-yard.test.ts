import { type CapabilitySlot, capability } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { describeDefaultYard } from "../../../../testing/conformance/test/default-yard.js";

import {
	DEFAULT_REGIONS,
	HETZNER_DEFAULT_BINDINGS,
	hetznerYardSpec,
} from "../src/index.js";

const REAL_PROFILES: readonly string[] = Object.values(capability).flatMap(
	(family) => Object.values(family),
);

function slotEntries(slot: CapabilitySlot) {
	return HETZNER_DEFAULT_BINDINGS[slot] ?? [];
}

describe("the Hetzner Yard is an allocatable catalog", () => {
	it.each([
		["web", "web.hosted/v1", "hetzner.cloud-server/v1"],
		["api", "api.http/v1", "hetzner.load-balancer/v1"],
		["service", "service.worker/v1", "hetzner.cloud-server/v1"],
		["bucket", "bucket.s3-compatible/v1", "hetzner.object-storage/v1"],
	] as const)(
		"declares %s from the landed factories",
		(slot, profile, productId) => {
			const entries = slotEntries(slot);
			expect(entries.map((entry) => entry.profile)).toContain(profile);
			expect(entries.map((entry) => entry.productId)).toContain(productId);
		},
	);

	it("holds a non-empty list per slot", () => {
		for (const entries of Object.values(HETZNER_DEFAULT_BINDINGS)) {
			expect(Array.isArray(entries)).toBe(true);
			expect(entries.length).toBeGreaterThan(0);
		}
	});

	it("leaves the five slots Hetzner sells nothing for empty", () => {
		for (const slot of ["data", "kv", "queue", "topic", "secretRef"] as const) {
			expect(slotEntries(slot)).toEqual([]);
		}
	});

	it("declares both file-storage products beside the S3 one", () => {
		expect(slotEntries("bucket").map((entry) => entry.productId)).toEqual(
			expect.arrayContaining([
				"hetzner.object-storage/v1",
				"hetzner.storage-box/v1",
				"hetzner.volume/v1",
			]),
		);
	});
});

describe("hetznerYardSpec emits raw, canonical rows", () => {
	it("keeps one product reached through two profiles as two rows", () => {
		const rows = hetznerYardSpec().bindings.filter(
			(row) => row.productId === "hetzner.cloud-server/v1",
		);
		expect(rows.map((row) => row.profile).sort()).toEqual([
			"service.worker/v1",
			"web.hosted/v1",
		]);
	});
});

describeDefaultYard(
	"hetzner",
	HETZNER_DEFAULT_BINDINGS,
	REAL_PROFILES,
	DEFAULT_REGIONS,
	hetznerYardSpec,
);
