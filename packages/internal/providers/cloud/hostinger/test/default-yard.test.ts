import { type CapabilitySlot, capability } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { describeDefaultYard } from "../../../../testing/conformance/test/default-yard.js";

import {
	DEFAULT_REGIONS,
	HOSTINGER_DEFAULT_BINDINGS,
	hostingerYardSpec,
} from "../src/index.js";

const REAL_PROFILES: readonly string[] = Object.values(capability).flatMap(
	(family) => Object.values(family),
);

function slotEntries(slot: CapabilitySlot) {
	return HOSTINGER_DEFAULT_BINDINGS[slot] ?? [];
}

describe("the Hostinger Yard is an allocatable catalog", () => {
	it.each([
		["web", "web.hosted/v1", "hostinger.vps/v1"],
		["api", "api.http/v1", "hostinger.dns-zone/v1"],
		["service", "service.worker/v1", "hostinger.vps/v1"],
		["data", "data.mysql/v1", "hostinger.mysql/v1"],
	] as const)(
		"declares %s from the landed factories",
		(slot, profile, productId) => {
			const entries = slotEntries(slot);
			expect(entries.map((entry) => entry.profile)).toContain(profile);
			expect(entries.map((entry) => entry.productId)).toContain(productId);
		},
	);

	it("holds a non-empty list per slot", () => {
		for (const entries of Object.values(HOSTINGER_DEFAULT_BINDINGS)) {
			expect(Array.isArray(entries)).toBe(true);
			expect(entries.length).toBeGreaterThan(0);
		}
	});

	it("leaves the slots Hostinger sells nothing for empty", () => {
		for (const slot of [
			"bucket",
			"kv",
			"queue",
			"topic",
			"secretRef",
		] as const) {
			expect(slotEntries(slot)).toEqual([]);
		}
	});

	it("declares every way Hostinger can host a web capability", () => {
		expect(slotEntries("web").map((entry) => entry.productId)).toEqual(
			expect.arrayContaining([
				"hostinger.vps/v1",
				"hostinger.web-hosting/v1",
				"hostinger.static-site/v1",
			]),
		);
	});
});

describe("hostingerYardSpec emits raw, canonical rows", () => {
	it("keeps one product reached through two profiles as two rows", () => {
		const rows = hostingerYardSpec().bindings.filter(
			(row) => row.productId === "hostinger.vps/v1",
		);
		expect(rows.map((row) => row.profile).sort()).toEqual([
			"service.worker/v1",
			"web.hosted/v1",
		]);
	});
});

describeDefaultYard(
	"hostinger",
	HOSTINGER_DEFAULT_BINDINGS,
	REAL_PROFILES,
	DEFAULT_REGIONS,
	hostingerYardSpec,
);
