import { type CapabilitySlot, capability } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { describeDefaultYard } from "../../../../testing/conformance/test/default-yard.js";

import {
	DEFAULT_REGIONS,
	DIGITALOCEAN_DEFAULT_BINDINGS,
	digitaloceanYardSpec,
} from "../src/index.js";

const REAL_PROFILES: readonly string[] = Object.values(capability).flatMap(
	(family) => Object.values(family),
);

function slotEntries(slot: CapabilitySlot) {
	return DIGITALOCEAN_DEFAULT_BINDINGS[slot] ?? [];
}

describe("the DigitalOcean Yard is an allocatable catalog", () => {
	it.each([
		["web", "web.hosted/v1", "digitalocean.app-platform-service/v1"],
		["api", "api.http/v1", "digitalocean.load-balancer/v1"],
		["service", "service.worker/v1", "digitalocean.app-platform-worker/v1"],
		["data", "data.postgres/v1", "digitalocean.managed-postgres/v1"],
		["kv", "kv.valkey/v1", "digitalocean.managed-valkey/v1"],
		["bucket", "bucket.s3-compatible/v1", "digitalocean.spaces/v1"],
	] as const)(
		"declares %s from the landed factories",
		(slot, profile, productId) => {
			const entries = slotEntries(slot);
			expect(entries.map((entry) => entry.profile)).toContain(profile);
			expect(entries.map((entry) => entry.productId)).toContain(productId);
		},
	);

	it("holds a non-empty list per slot", () => {
		for (const entries of Object.values(DIGITALOCEAN_DEFAULT_BINDINGS)) {
			expect(Array.isArray(entries)).toBe(true);
			expect(entries.length).toBeGreaterThan(0);
		}
	});

	it("declares every way DigitalOcean can host a web capability", () => {
		expect(slotEntries("web").map((entry) => entry.productId)).toEqual(
			expect.arrayContaining([
				"digitalocean.app-platform-service/v1",
				"digitalocean.app-platform-static-site/v1",
				"digitalocean.droplet/v1",
				"digitalocean.kubernetes-cluster/v1",
			]),
		);
	});

	it("reaches one product through every capability it satisfies", () => {
		const rows = digitaloceanYardSpec().bindings.filter(
			(row) => row.productId === "digitalocean.droplet/v1",
		);
		expect(rows.map((row) => row.profile).sort()).toEqual([
			"service.worker/v1",
			"web.hosted/v1",
		]);
	});

	it("names the most specific true profile, not a familiar ancestor", () => {
		const valkey = slotEntries("kv").find(
			(entry) => entry.productId === "digitalocean.managed-valkey/v1",
		);
		expect(valkey?.profile).toBe("kv.valkey/v1");
	});

	it("offers alternatives on every capability DigitalOcean serves more than one way", () => {
		for (const slot of ["web", "service", "data", "bucket"]) {
			expect(slotEntries(slot).length).toBeGreaterThanOrEqual(2);
		}
	});

	it("leaves queue, topic and secretRef empty rather than inventing a near-miss", () => {
		for (const slot of ["queue", "topic", "secretRef", "webhook"] as const) {
			expect(slotEntries(slot)).toEqual([]);
		}
	});
});

describeDefaultYard(
	"digitalocean",
	DIGITALOCEAN_DEFAULT_BINDINGS,
	REAL_PROFILES,
	DEFAULT_REGIONS,
	digitaloceanYardSpec,
);
