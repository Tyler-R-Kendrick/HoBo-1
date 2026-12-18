import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBroker } from "../src/broker.js";
import { type CapacityDemand, openLaunchCapacity } from "../src/capacity.js";
import {
	createLocalHostCatalog,
	createLocalHostPricingAuthority,
	defaultLocalPolicySet,
	LOCAL_HOST_PROVIDER_ID,
} from "../src/local-host.js";

const resources = {
	cpuMilli: 500,
	memoryMib: 256,
	serviceSlots: 1,
	storageMib: 16,
};
const supply = {
	generation: 1,
	usable: { cpuMilli: 1200, memoryMib: 512, serviceSlots: 3, storageMib: 64 },
	canSleep: true,
	canWake: true,
	scheduledWake: true,
};
function demand(workload: string): CapacityDemand {
	return {
		environment: "prod",
		workload,
		resources,
		phase: "running",
		statefulWriter: false,
		activeJob: false,
		scheduled: false,
		runningMicros: 180,
		idleMicros: 30,
		retainedMicros: 20,
	};
}

type Pool = ReturnType<typeof openLaunchCapacity>;
async function exercise(
	run: (left: Pool, right: Pool) => Promise<void> | void,
) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-launch-"));
	const connect = () =>
		openLaunchCapacity(join(dir, "journal.sqlite"), LOCAL_HOST_PROVIDER_ID);
	const left = connect();
	try {
		const right = connect();
		try {
			left.observe(supply);
			await run(left, right);
		} finally {
			right.close();
		}
	} finally {
		left.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("shared launch capacity", () => {
	it("protects delivery against competing environments and stale previews", () =>
		exercise(async (a, b) => {
			const broker = createBroker({
				pricingAuthority: createLocalHostPricingAuthority(),
				stationId: "station:test",
				railHash: `sha256:${"a".repeat(64)}`,
				policies: defaultLocalPolicySet("broker:test"),
				catalog: createLocalHostCatalog("machine"),
			});
			const { receipt } = await broker.resolve({
				schemaVersion: "hobo.broker/v1",
				requestId: "web",
				scope: { bindleId: "app" },
				requirements: [{ resourceId: "svc", port: "hobo:http-service" }],
				spendEstimateUsd: 0,
			});
			if (!receipt) throw new Error("Expected broker receipt");
			const app = demand("web"),
				worker = demand("worker"),
				build = { ...demand("build"), environment: "ci" };
			a.reserve(worker, a.preview(worker).revision);
			const reviewed = a.preview(app);
			expect(reviewed).toMatchObject({
				admitted: true,
				proposed: { memoryMib: 512 },
				usdMicrosPerHour: { running: 200, idle: 50, stopped: 20 },
			});
			b.reserve(build, reviewed.revision);
			await expect(
				a.deliver(broker, receipt, app, reviewed.revision),
			).rejects.toThrow("Capacity changed");
			const blocked = a.preview(app);
			expect(blocked).toMatchObject({
				admitted: false,
				firstLimit: "cpuMilli",
				reason: expect.stringContaining("CPU"),
			});
			expect(blocked.environments.map((e) => e.environment)).toEqual([
				"ci",
				"prod",
			]);
			expect(
				(await a.deliver(broker, receipt, app, blocked.revision)).plan.admitted,
			).toBe(false);
			const revision = b.releaseConfirmed("ci", "build", blocked.revision);
			const started = a.deliver(broker, receipt, app, revision);
			const pending = b.preview(app);
			expect(pending.pendingRevision).toBe(pending.revision);
			expect(pending.admitted).toBe(false);
			expect(
				b.confirmQuiescent({ ...app, phase: "stopped" }, pending.revision)
					.admitted,
			).toBe(false);
			expect(() => b.releaseConfirmed("prod", "web", pending.revision)).toThrow(
				"pending",
			);
			expect(b.reserve(build, pending.revision).admitted).toBe(false);
			const launched = await started;
			expect(b.preview(app).pendingRevision).toBeUndefined();
			await expect(
				b.deliver(broker, receipt, app, launched.plan.revision),
			).rejects.toThrow("already running");
			expect(launched.delivery?.ticket.reconcilerMode).toBe("conductor");
			expect(b.preview(app).used.memoryMib).toBe(512);
		}));
	it("keeps uncertain dispatches across restarts until the original attempt is reconciled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-uncertain-"));
		const path = join(dir, "journal.sqlite");
		try {
			const first = openLaunchCapacity(path, LOCAL_HOST_PROVIDER_ID);
			const app = demand("web");
			try {
				const broker = createBroker({
					pricingAuthority: createLocalHostPricingAuthority(),
					stationId: "station:test",
					railHash: `sha256:${"a".repeat(64)}`,
					policies: defaultLocalPolicySet("broker:test"),
					catalog: createLocalHostCatalog("machine"),
					deliveryPlane: {
						submit() {
							throw new Error("Lost delivery response");
						},
					},
				});
				const { receipt } = await broker.resolve({
					schemaVersion: "hobo.broker/v1",
					requestId: "web",
					scope: { bindleId: "app" },
					requirements: [{ resourceId: "svc", port: "hobo:http-service" }],
					spendEstimateUsd: 0,
				});
				if (!receipt) throw new Error("Missing broker receipt");
				await expect(
					first.deliver(broker, receipt, app, first.observe(supply)),
				).rejects.toThrow("Lost delivery response");
			} finally {
				first.close();
			}
			let known = false;
			const next = openLaunchCapacity(
				path,
				LOCAL_HOST_PROVIDER_ID,
				() => known,
			);
			try {
				const { pendingRevision } = next.preview(app);
				if (pendingRevision === undefined) throw new Error("Missing dispatch");
				expect(() =>
					next.reconcileDelivery("prod", "web", pendingRevision),
				).toThrow("Reconcile");
				expect(
					next.reserve({ ...app, phase: "stopped" }, pendingRevision).admitted,
				).toBe(false);
				next.observe({ ...supply, generation: 2 });
				known = true;
				const revision = next.reconcileDelivery("prod", "web", pendingRevision);
				expect(() =>
					next.reconcileDelivery("prod", "web", pendingRevision),
				).toThrow("no longer pending");
				expect(next.preview(app).used.memoryMib).toBe(resources.memoryMib);
				next.releaseConfirmed("prod", "web", revision);
				expect(next.preview(app).used.memoryMib).toBe(0);
			} finally {
				next.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("retains storage, refuses unsupported sleep and rechecks wake against live limits", () =>
		exercise((a, b) => {
			const app = demand("app");
			const paused = { ...app, phase: "idle" } as const;
			for (const guard of [{ statefulWriter: true }, { activeJob: true }])
				expect(a.preview({ ...paused, ...guard }).admitted).toBe(false);
			a.observe({ ...supply, generation: 2, scheduledWake: false });
			expect(a.preview({ ...paused, scheduled: true }).canSleep).toBe(false);
			const admitted = a.reserve(app, a.preview(app).revision);
			expect(() => a.reserve(paused, admitted.revision)).toThrow("quiescence");
			const idle = a.confirmQuiescent(paused, admitted.revision);
			expect(idle.proposed).toEqual({
				...resources,
				cpuMilli: 0,
				memoryMib: 0,
				serviceSlots: 0,
			});
			b.observe({
				...supply,
				generation: 3,
				usable: { ...resources, storageMib: 16 },
			});
			expect(a.preview(demand("other")).firstLimit).toBe("storageMib");
			b.observe({
				...supply,
				generation: 4,
				usable: { ...resources, memoryMib: 64 },
			});
			expect(a.preview(app)).toMatchObject({
				admitted: false,
				firstLimit: "memoryMib",
			});
			expect(() => b.observe(supply)).toThrow("Stale");
			b.observe({ ...supply, generation: 5 });
			const wake = a.reserve(app, a.preview(app).revision);
			expect(wake.admitted).toBe(true);
			expect(
				a.confirmQuiescent({ ...app, phase: "stopped" }, wake.revision)
					.usdMicrosPerHour.stopped,
			).toBe(20);
		}));
	it("checks every wake capability and workload combination on the admission path", () =>
		exercise((a) => {
			for (let bits = 0; bits < 64; bits++) {
				const canSleep = Boolean(bits & 1),
					canWake = Boolean(bits & 2),
					scheduledWake = Boolean(bits & 4);
				const scheduled = Boolean(bits & 8),
					activeJob = Boolean(bits & 16),
					statefulWriter = Boolean(bits & 32);
				const revision = a.observe({
					...supply,
					generation: bits + 2,
					canSleep,
					canWake,
					scheduledWake,
				});
				const candidate = {
					...demand("x"),
					phase: "idle",
					scheduled,
					activeJob,
					statefulWriter,
				} as const;
				const result = a.reserve(candidate, revision);
				expect(result.admitted).toBe(
					(bits & 3) === 3 && (bits & 48) === 0 && (bits & 12) !== 8,
				);
				if (result.admitted) a.releaseConfirmed("prod", "x", result.revision);
			}
			expect(() =>
				a.preview({
					...demand("x"),
					resources: { ...resources, serviceSlots: 0 },
				}),
			).toThrow();
		}));
	it("never oversubscribes any dimension across alternate connections", () =>
		exercise((a, b) => {
			fc.assert(
				fc.property(
					fc.array(fc.integer({ min: 1, max: 1024 }), {
						minLength: 1,
						maxLength: 12,
					}),
					(values) => {
						const held: string[] = [];
						for (const [index, memoryMib] of values.entries()) {
							const pool = index % 2 ? a : b;
							const item = {
								...demand(String(index)),
								resources: { ...resources, memoryMib },
							};
							const plan = pool.reserve(item, pool.preview(item).revision);
							if (plan.admitted) held.push(item.workload);
							const used = a.preview(item).used;
							expect(
								used.memoryMib <= supply.usable.memoryMib &&
									used.cpuMilli <= supply.usable.cpuMilli &&
									used.serviceSlots <= supply.usable.serviceSlots &&
									used.storageMib <= supply.usable.storageMib,
							).toBe(true);
						}
						for (const id of held)
							b.releaseConfirmed("prod", id, a.preview(demand(id)).revision);
					},
				),
				{ numRuns: 32, seed: 993 },
			);
		}));
});
