import type { OneTimeActionStore, PutOneTimeActionInput } from "@hobo/claims";
import { describe, expect, it } from "vitest";
import { sealClaimAction } from "../src/index.js";

const NOW = Date.UTC(2026, 11, 17);

const sealed: PutOneTimeActionInput[] = [];
const store: OneTimeActionStore = {
	put: async (input) => {
		sealed.push(input);
		return {
			id: input.id,
			audience: input.audience,
			expiresAt: input.expiresAt,
		};
	},
	redeem: async () => {
		throw new Error("not redeemed in this test");
	},
	revoke: async () => {},
	expire: async () => 0,
	audit: () => [],
};

const seal = (expiresAtMs: number, nowMs: number) =>
	sealClaimAction({
		store,
		scope: { tenantId: "t", projectId: "p", sessionId: "s" },
		id: "owner-claim",
		audience: "infisical",
		value: "bearer",
		expiresAtMs,
		nowMs,
	});

describe("sealClaimAction", () => {
	it("seals an action that expires in the future", async () => {
		await expect(seal(NOW + 60_000, NOW)).resolves.toBe("owner-claim");
	});

	it.each([
		["an unknown expiry", Number.NaN, NOW],
		["an infinite expiry", Number.POSITIVE_INFINITY, NOW],
		["a fractional expiry", NOW + 0.5, NOW],
		["an unknown clock", NOW + 60_000, Number.NaN],
		["an already passed expiry", NOW, NOW],
	])("refuses %s", async (_name, expiresAtMs, nowMs) => {
		sealed.length = 0;
		await expect(seal(expiresAtMs, nowMs)).rejects.toMatchObject({
			code: "SECRET_STORE_INVALID",
		});
		expect(sealed).toEqual([]);
	});
});
