import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { ReasonRecordSchema } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createReleaseActionService,
	type ReleaseActionRequest,
	type ReleaseActionService,
} from "@hobo/cd-core/service";
import { describe, expect, it } from "vitest";
import {
	createReleaseCapacity,
	releaseWithinBudget,
} from "../src/cd-release-capacity.js";
import { openCdStore } from "../src/cd-store.js";

const seed = 1093;
const expiresAt = Date.now() + 1800000;
const hash = (value: string) => sha256Digest(new TextEncoder().encode(value));
const planDigest = hash("reviewed");
const targetId = hash("linux");
const ctx = (tenant: string) => ({
	tenant,
	principal: { kind: "user" as const, id: "operator" },
	now: Date.now,
});
const inspect: Extract<ReleaseActionRequest, { verb: "inspect-source" }> = {
	v: 1,
	verb: "inspect-source",
	app: "shop",
	subjectId: "registry",
	params: { subscription: "stable" },
};
const execute: ReleaseActionRequest = {
	v: 1,
	verb: "execute",
	app: "shop",
	subjectId: hash("revision"),
	expectedVersion: 3,
	params: { planDigest },
	idempotencyKey: "key-1",
	reason: "Scheduled rollout",
};
function percentiles(samples: number[]) {
	const sorted = [...samples].sort((a, b) => a - b);
	function at(p: number) {
		const result = sorted[Math.ceil(sorted.length * p) - 1];
		if (result === undefined) throw new Error("No observations");
		return result;
	}
	return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
describe("release capacity", () => {
	it("admits a second tenant by round two, drains aborted jobs and bounds a flood before dispatch", async () => {
		const queue = createReleaseCapacity({
			running: 1,
			perTenant: 1,
			perApp: 1,
			queued: 10,
			queuedPerTenant: 9,
		});
		const seen: string[] = [];
		const latch = new AbortController();
		const first = new Promise<void>((resolve) =>
			latch.signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		const service = queue.wrap({
			async dispatch(_, context) {
				seen.push(context.tenant);
				await first;
				return {
					v: 1,
					decision: "inspected",
					reason: "INSPECTED",
					observedAt: 0,
					evidenceRefs: [],
					remediation: "Review the scoped source evidence.",
				};
			},
		});
		const requests = Array.from({ length: 10 }, () =>
			service.dispatch(inspect, ctx("busy")),
		);
		expect(await service.dispatch(inspect, ctx("busy"))).toMatchObject({
			reason: "THROTTLED",
			decision: "denied",
		});
		const cancellation = new AbortController();
		const abandoned = service.dispatch(inspect, {
			...ctx("aborted"),
			signal: cancellation.signal,
		});
		cancellation.abort();
		expect(await abandoned).toMatchObject({ reason: "UNAVAILABLE" });
		const peer = service.dispatch(inspect, ctx("other"));
		expect(queue.stats()).toEqual({
			running: 1,
			queued: 10,
			tenants: 2,
			rejected: 1,
		});
		latch.abort();
		await Promise.all([...requests, peer]);
		expect(seen.slice(0, 3)).toEqual(["busy", "busy", "other"]);
		expect(seen).toHaveLength(11);
		expect(queue.stats()).toEqual({
			running: 0,
			queued: 0,
			tenants: 0,
			rejected: 1,
		});
	});
	it("blocks missing, stale and one-unit-over prices and never prevents a stop", async () => {
		const price = {
			planDigest,
			costMinor: 10,
			ceilingMinor: 10,
			currency: "USD",
			reviewedCurrency: "USD",
		};
		expect(await releaseWithinBudget(execute, ctx("shop"))).toBe(false);
		for (const delta of [
			{ costMinor: 11 },
			{ costMinor: -1 },
			{ costMinor: 0.5 },
			{ currency: "GBP" },
			{ planDigest: hash("changed") },
		]) {
			expect(
				await releaseWithinBudget(execute, ctx("shop"), async () => ({
					...price,
					...delta,
				})),
			).toBe(false);
		}
		expect(
			await releaseWithinBudget(execute, ctx("shop"), async () => price),
		).toBe(true);
		expect(
			await releaseWithinBudget({ ...execute, verb: "pause" }, ctx("shop")),
		).toBe(true);
	});
	it("measures reads and durable decisions with bounded clients and separate provider time", async () => {
		const full = process.env.HOBO_RELEASE_CAPACITY === "qualification";
		const dir = await mkdtemp(join(tmpdir(), "hobo-capacity-"));
		const store = await openCdStore(
			{ backend: "sqlite", path: join(dir, "journal.sqlite") },
			{ now: Date.now },
		);
		try {
			const queue = createReleaseCapacity({
				running: 20,
				perTenant: 4,
				perApp: 2,
				queued: 160,
				queuedPerTenant: 32,
			});
			const tenants = full ? 100 : 4;
			const retained = full ? 10000 : 40;
			const clients = full ? 20 : 4;
			const sessions = new Map<
				string,
				Pick<ReleaseActionService, "dispatch">
			>();
			const providers: number[] = [];
			let decisions = 0;
			let stress = false;
			let calls = 0;
			let throttled = 0;
			let stalled = 0;
			for (let t = 0; t < tenants; t++) {
				const tenant = `tenant-${t}`;
				const actor = ctx(tenant);
				const ok = () => ({ ok: true as const, value: [planDigest] });
				for (let i = t; i < retained; i += tenants) {
					await store.store.append(
						hash(String(i)),
						[
							{
								type: "release.Recorded",
								data: { releaseId: hash(String(i)), app: "shop" },
							},
						],
						{ tenant, actor: actor.principal, expectedSeq: 0 },
					);
				}
				sessions.set(
					tenant,
					queue.wrap(
						createReleaseActionService({
							tenant,
							journal: store.store,
							role: async () => "proposal-agent",
							async current(req) {
								const key =
									req.verb === "inspect-source"
										? hash(req.params.subscription.slice(9))
										: req.subjectId;
								for await (const event of store.store.read(key)) {
									if (event.tenant !== tenant) return;
									return {
										tenant,
										app: "shop",
										subjectId: req.subjectId,
										generation: 1,
										version: 3,
										stepId: "deploy",
										planDigest,
										targetId,
										expiresAt,
										state: "ready",
									};
								}
								return;
							},
							authorize: async () => ({ allowed: true, reason: "AUTHORIZED" }),
							providerEvidence: async () => ({ status: "unknown" }),
							sources: {
								async inspect() {
									const start = performance.now();
									if (stress) {
										calls++;
										if (calls % 97 === 0) {
											throttled++;
											return {
												ok: false,
												reasons: [
													create(ReasonRecordSchema, {
														code: "THROTTLED",
														message: "Retry after one second",
														remediation: "Back off",
													}),
												],
											};
										}
										if (calls === 2) {
											stalled++;
											await delay(500);
										}
									}
									await delay(1);
									providers.push(performance.now() - start);
									return ok();
								},
							},
							releases: { adopt: async () => ok() },
							decisions: {
								async review() {
									decisions++;
									return ok();
								},
							},
							controller: { dispatch: async () => ok() },
						}),
					),
				);
			}
			let sequence = 0;
			async function run(count: number, propose: boolean) {
				const samples: number[] = [];
				for (let offset = 0; offset < count; offset += clients) {
					await Promise.all(
						Array.from(
							{ length: Math.min(count - offset, clients) },
							async (_, n) => {
								const index = (seed + sequence++ * 31) % retained;
								const tenant = `tenant-${index % tenants}`;
								const service = sessions.get(tenant);
								if (!service) throw new Error("unknown tenant");
								const key = `retained-${index}`;
								const request: ReleaseActionRequest = propose
									? {
											v: 1,
											verb: "propose",
											app: "shop",
											params: { targetId },
											subjectId: hash(String(index)),
											reason: "Scheduled rollout",
											expectedVersion: 3,
											idempotencyKey: `proposal-${sequence}-${n}`,
										}
									: { ...inspect, params: { subscription: key } };
								const start = performance.now();
								const response = await service.dispatch(request, ctx(tenant));
								samples.push(performance.now() - start);
								if (stress && response.reason === "THROTTLED") return;
								if (response.reason !== (propose ? "ACCEPTED" : "INSPECTED"))
									throw new Error(response.reason);
							},
						),
					);
				}
				return percentiles(samples);
			}
			await run(clients, false);
			const startMemory = process.memoryUsage.rss();
			for (let sample = 1; sample <= (full ? 3 : 1); sample++) {
				providers.length = 0;
				const read = await run(full ? 1000 : 20, false);
				const accept = await run(full ? 200 : 8, true);
				expect(decisions).toBe(accept.count * sample);
				expect(queue.stats().running).toBe(0);
				expect(queue.stats().queued).toBe(0);
				if (full) {
					const provider = percentiles(providers);
					process.stdout.write(
						`${JSON.stringify({ seed, clients, tenants, retained, sample, read, accept, provider })}\n`,
					);
					expect(read.p95).toBeLessThanOrEqual(500);
					expect(accept.p95).toBeLessThanOrEqual(1000);
				}
			}
			if (full) {
				stress = true;
				const end = performance.now() + 600000;
				let rounds = 0;
				while (performance.now() < end) {
					await run(clients, false);
					providers.length = 0;
					await delay(100);
					rounds++;
				}
				const growth = process.memoryUsage.rss() - startMemory;
				process.stdout.write(
					`${JSON.stringify({ seed, clients, tenants, retained, rounds, growth, calls, throttled, stalled })}\n`,
				);
				expect(growth).toBeLessThanOrEqual(128 * 1024 * 1024);
				expect(stalled).toBe(1);
				expect(throttled).toBeGreaterThan(0);
				expect(calls).toBe(clients * rounds);
			}
		} finally {
			await store.close();
			await rm(dir, { recursive: true, force: true });
		}
	}, 720000);
});
