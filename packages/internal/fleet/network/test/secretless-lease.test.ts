import { describe, expect, it } from "vitest";
import { createSecretlessConnector } from "../src/index.js";

const OPENED = Date.parse("2026-06-25T15:00:00.000Z");

function connectorAt(clock: { ms: number }) {
	return createSecretlessConnector({
		leaseTtlSeconds: 60,
		maxLeaseLifetimeSeconds: 150,
		now: () => new Date(clock.ms).toISOString(),
	});
}

describe("secretless leases are bound to their holder", () => {
	const holder = { tenantId: "t-acme", workloadId: "w-api" };

	it("mediates, renews and closes only for the holder it was opened for", () => {
		const clock = { ms: OPENED };
		const connector = connectorAt(clock);
		const lease = connector.openLease({
			protocol: "postgres",
			targetRef: "postgres://db.internal:5432/app",
			credentialMaterial: "db-password",
			...holder,
		});
		for (const other of [
			{},
			{ tenantId: "t-other", workloadId: "w-api" },
			{ tenantId: "t-acme", workloadId: "w-other" },
			{ tenantId: "t-acme" },
		]) {
			expect(connector.mediate(lease.leaseId, other).ok).toBe(false);
			expect(connector.renewLease(lease.leaseId, other)).toBeNull();
			expect(connector.closeLease(lease.leaseId, other)).toBe(false);
		}
		expect(connector.mediate(lease.leaseId, holder).ok).toBe(true);
		expect(connector.renewLease(lease.leaseId, holder)?.leaseId).toBe(
			lease.leaseId,
		);
		expect(connector.closeLease(lease.leaseId, holder)).toBe(true);
		expect(connector.mediate(lease.leaseId, holder).ok).toBe(false);
	});

	it("never renews a lease past its maximum lifetime", () => {
		const clock = { ms: OPENED };
		const connector = connectorAt(clock);
		const lease = connector.openLease({
			protocol: "tcp",
			targetRef: "tcp://service:9000",
			credentialMaterial: "service-token",
			...holder,
		});
		const expiries: string[] = [];
		for (let step = 1; step <= 4; step++) {
			clock.ms = OPENED + step * 50_000;
			const renewed = connector.renewLease(lease.leaseId, holder);
			if (renewed) expiries.push(renewed.expiresAt);
			else expiries.push("refused");
		}
		expect(expiries).toEqual([
			"2026-06-25T15:01:50.000Z",
			"2026-06-25T15:02:30.000Z",
			"refused",
			"refused",
		]);
		expect(connector.mediate(lease.leaseId, holder).ok).toBe(false);
	});
});
