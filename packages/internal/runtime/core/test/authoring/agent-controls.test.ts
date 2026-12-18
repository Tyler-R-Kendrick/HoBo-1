import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
	AgentCapacity,
	AgentDelivery,
	AgentRoute,
	AgentTask,
} from "../../src/_generated/cue/data_models/types.js";
import { createAgentBudget } from "../../src/agent-budget.js";
import { createOutboundWorker } from "../../src/agent-outbound.js";
import {
	type AgentWorkerServicePorts,
	startAgentWorkerService,
} from "../../src/agent-service.js";
import { agentTaskDigest, registerAgentRole } from "../../src/agent-task.js";
import { createAgentWorker } from "../../src/agent-worker.js";
import { createWorkflowEngine } from "../../src/workflow.js";

const task: AgentTask = {
	tenant: "tenant",
	principal: "developer",
	owner: "team",
	trigger: "review-1",
	role: "review",
	version: "v1",
	target: "org/repo",
	revision: "a".repeat(40),
	policy: "p1",
	context: "b".repeat(64),
	deadline: 5000,
	maxAttempts: 2,
	maxTokens: 100,
};
const claim: AgentDelivery = {
	version: "v1",
	worker: "host",
	epoch: 1,
	taskDigest: agentTaskDigest(task),
	leaseUntil: 1000,
};
const route: AgentRoute = { provider: "first", billing: "subscription" };
const request: AgentCapacity = {
	concurrent: 1,
	tokens: 80,
	toolCalls: 2,
	attempts: 1,
	contextBytes: 100,
	durationMs: 200,
	spendMicros: 0,
};
function budget() {
	return createAgentBudget({
		nowMs: () => 20,
		permit: (_, r) => r.billing === "subscription",
		limit: () => ({
			...request,
			attempts: 4,
			durationMs: 1000,
			contextBytes: 500,
			toolCalls: 10,
			tokens: 250,
		}),
	});
}
function host(current: (() => Promise<boolean>) | null = async () => true) {
	const evidence = {
		tenant: task.tenant,
		target: task.target,
		revision: task.revision,
		digest: "c".repeat(64),
		capturedAt: 10,
		source: "snapshot",
	};
	const proposal = {
		taskDigest: claim.taskDigest,
		action: "report",
		target: task.target,
		revision: task.revision,
		policy: task.policy,
		evidenceDigest: evidence.digest,
		expiresAt: 900,
		reversal: "withdraw",
		intentDigest: "d".repeat(64),
	};
	const reason = vi.fn(async () => proposal);
	const runtime = registerAgentRole(
		{
			role: task.role,
			version: task.version,
			profile: "reasoning",
			capabilities: ["report"],
		},
		{
			engine: createWorkflowEngine(),
			nowMs: () => 20,
			authorize: async () => evidence,
			reason,
		},
	);
	const worker = createAgentWorker({
		current: current ?? undefined,
		worker: claim.worker,
		capacity: 1,
		runtime,
		nowMs: () => 20,
		verify: (delivery, _, signature) =>
			delivery.epoch === 1 && signature[0] === 42,
	});
	return { worker, reason };
}

describe("agent budget", () => {
	it("reserves all scopes atomically and refunds only reported unused capacity", () => {
		const pool = budget();
		const pending = pool.reserve(task, route, request);
		expect(() =>
			pool.reserve({ ...task, trigger: "different" }, route, request),
		).toThrow();
		const usage = { ...request, tokens: 20, concurrent: 0 };
		expect(pending.settle(usage).kind).toBe("subscription");
		expect(() => pending.settle(usage)).toThrow();
		expect(pool.reserve(task, route, request).settle(null).kind).toBe(
			"unknown",
		);
		expect(() => pool.reserve(task, route, request)).toThrow();
		expect(
			pool
				.reserve({ ...task, trigger: "different" }, route, request)
				.settle(null).kind,
		).toBe("unknown");
	});
	it("isolates throttled providers and refuses changes to billing", () => {
		const pool = budget();
		pool.throttle(route, 40);
		pool.throttle(route, 5);
		expect(() => pool.reserve(task, route, request)).toThrow("cooling");
		expect(() =>
			pool.reserve(
				task,
				{ provider: "backup", billing: "metered" },
				{ ...request, spendMicros: 1 },
			),
		).toThrow();
		pool.reserve(task, { ...route, provider: "backup" }, request).settle(null);
	});
});

describe("agent worker lifecycle", () => {
	const proof = new Uint8Array([42]);
	it("checks delivery proof, enrollment and heartbeat before duplicate-safe reasoning", async () => {
		const { worker, reason } = host();
		expect(() => worker.receive(task, claim, proof)).toThrow();
		worker.setConnected(true);
		expect(() => worker.receive(task, claim, new Uint8Array())).toThrow();
		expect(() => worker.receive(task, { ...claim, epoch: 2 }, proof)).toThrow();
		const run = worker.receive(task, claim, proof);
		expect(worker.receive(task, claim, proof)).toBe(run);
		expect(worker.status().ready).toBe(false);
		expect((await run).status).toBe("completed");
		worker.setConnected(false);
		worker.setConnected(true);
		await worker.receive(task, claim, proof);
		expect(reason).toHaveBeenCalledOnce();
	});
	it("fences outstanding guards on stop and refuses new work during drain", async () => {
		const { worker } = host();
		worker.setConnected(true);
		worker.setWrites(true);
		const guard = worker.publicationGuard(task, claim, proof);
		expect(await guard()).toBe(true);
		worker.setWrites(false);
		worker.setWrites(true);
		expect(await guard()).toBe(false);
		const run = worker.receive(task, claim, proof);
		await worker.drain();
		expect((await run).status).toBe("completed");
		expect(worker.status().writable).toBe(false);
		expect(() => worker.receive(task, claim, proof)).toThrow();
	});
});

import { budgetedAgentReasoning } from "../../src/agent-budget.js";

it("charges an interrupted inference once and releases capacity conservatively", async () => {
	const infer = vi.fn(async () => {
		throw new Error("service offline");
	});
	const reason = budgetedAgentReasoning({
		budget: budget(),
		route,
		estimate: () => request,
		infer,
	});
	const signal = new AbortController().signal;
	const evidence = {
		tenant: task.tenant,
		target: task.target,
		revision: task.revision,
		digest: "c".repeat(64),
		capturedAt: 10,
		source: "snapshot",
	};
	await expect(reason(task, evidence, signal)).rejects.toThrow(
		"inference failed",
	);
	await expect(reason(task, evidence, signal)).rejects.toThrow(
		"budget exhausted",
	);
	await expect(
		reason({ ...task, trigger: "retry" }, evidence, signal),
	).rejects.toThrow("inference failed");
	expect(infer).toHaveBeenCalledTimes(2);
});

import { AgentProviderFailure } from "../../src/agent-pressure.js";

const evidence = {
	tenant: task.tenant,
	target: task.target,
	revision: task.revision,
	digest: "c".repeat(64),
	capturedAt: 10,
	source: "snapshot",
};
const proposal = {
	taskDigest: claim.taskDigest,
	action: "report",
	target: task.target,
	revision: task.revision,
	policy: task.policy,
	evidenceDigest: evidence.digest,
	expiresAt: 900,
	reversal: "withdraw",
	intentDigest: "d".repeat(64),
};
const targets = {
	baseline: { costPerSuccessMicros: 3, meanQueueWaitMs: 10 },
	threshold: { costPerSuccessMicros: 5, meanQueueWaitMs: 12 },
};
const partial = { ...request, concurrent: 0, tokens: 10 };
const metered: AgentRoute = { ...route, billing: "metered" };
const priced = { ...request, spendMicros: 8 };
function poolAt(nowMs: () => number, consent = () => false) {
	return createAgentBudget({
		nowMs,
		permit: () => true,
		consent,
		limit: () => ({
			...request,
			attempts: 6,
			concurrent: 2,
			durationMs: 2000,
			contextBytes: 1000,
			tokens: 600,
			toolCalls: 20,
			spendMicros: 10,
		}),
	});
}

describe("provider backpressure", () => {
	it.each([
		[429, "rate limited", "1", 1020],
		[503, "unavailable", "Thu, 01 Jan 1970 00:00:02 GMT", 2000],
	] as const)(
		"blocks only the affected provider on HTTP %i until Retry-After",
		async (status, reason, retry, until) => {
			let now = 20;
			const pool = poolAt(() => now);
			const infer = vi.fn(async () => {
				throw new Response("secret", {
					status,
					headers: { "Retry-After": retry },
				});
			});
			const run = budgetedAgentReasoning({
				budget: pool,
				route,
				estimate: () => request,
				infer,
			});
			const signal = new AbortController().signal;
			await expect(run(task, evidence, signal)).rejects.toThrow(reason);
			const other = { ...task, trigger: "retry" };
			now = until - 1;
			await expect(run(other, evidence, signal)).rejects.toThrow("cooling");
			pool
				.reserve(other, { ...route, provider: "backup" }, request)
				.settle(partial);
			expect(infer).toHaveBeenCalledOnce();
			now = until;
			pool.reserve(other, route, request).settle(partial);
			expect(pool.measures(task.role, route, targets)).toMatchObject({
				unknown: 1,
				costPerSuccessMicros: null,
			});
		},
	);
	it("isolates exhausted quotas to the affected tenant and billing source", async () => {
		const pool = poolAt(() => 20);
		const run = budgetedAgentReasoning({
			budget: pool,
			route,
			estimate: () => request,
			infer: async () => {
				throw new AgentProviderFailure("quota", undefined, partial);
			},
		});
		await expect(
			run(task, evidence, new AbortController().signal),
		).rejects.toThrow("quota exhausted");
		expect(() =>
			pool.reserve({ ...task, trigger: "second" }, route, request),
		).toThrow("quota exhausted");
		pool
			.reserve({ ...task, tenant: "another" }, route, request)
			.settle(partial);
		pool.reserve({ ...task, trigger: "second" }, metered, priced).settle(null);
	});
	it("requires explicit consent on source changes even if each route is permitted", () => {
		let allowed = false;
		const pool = poolAt(
			() => 20,
			() => allowed,
		);
		pool.reserve(task, route, request).settle(partial);
		expect(() => pool.reserve(task, metered, priced)).toThrow("denied");
		allowed = true;
		pool.reserve(task, metered, priced).settle(null);
	});
	it("refuses concurrent overcommit and includes partial attempts in metered cost per success", async () => {
		const pool = poolAt(() => 20);
		const control = new AbortController();
		const run = budgetedAgentReasoning({
			budget: pool,
			route: metered,
			estimate: () => priced,
			queuedAtMs: () => 5,
			infer: async () => {
				throw new AgentProviderFailure("cancelled", undefined, {
					...partial,
					spendMicros: 2,
				});
			},
		});
		const first = run(task, evidence, control.signal);
		expect(() =>
			pool.reserve({ ...task, trigger: "second" }, metered, priced),
		).toThrow("exhausted");
		await expect(first).rejects.toThrow("cancelled");
		const retry = budgetedAgentReasoning({
			budget: pool,
			route: metered,
			estimate: () => priced,
			queuedAtMs: () => 7,
			infer: async () => ({
				proposal,
				reported: { ...partial, spendMicros: 6 },
			}),
		});
		await expect(retry(task, evidence, control.signal)).resolves.toEqual(
			proposal,
		);
		expect(pool.measures(task.role, metered, targets)).toEqual({
			owner: "Platform economics",
			dimensions: { role: task.role, ...metered },
			...targets,
			attempts: 2,
			successes: 1,
			unknown: 0,
			queued: 2,
			costPerSuccessMicros: 8,
			meanQueueWaitMs: 14,
			overCost: true,
			overWait: true,
		});
		expect(() =>
			pool.reserve(task, metered, { ...priced, spendMicros: 1 }),
		).toThrow("exhausted");
	});
	it("redacts rejected values, charging unknown metered use without asserting a price", async () => {
		const pool = poolAt(() => 20);
		const run = budgetedAgentReasoning({
			budget: pool,
			route: metered,
			estimate: () => priced,
			infer: async () => {
				throw new Error("unsafe access token");
			},
		});
		await expect(
			run(task, evidence, new AbortController().signal),
		).rejects.toThrow(/^inference failed$/);
		expect(pool.measures(task.role, metered, targets)).toMatchObject({
			attempts: 1,
			unknown: 1,
			successes: 0,
			costPerSuccessMicros: null,
			meanQueueWaitMs: null,
		});
		expect(() =>
			pool.reserve({ ...task, trigger: "other" }, metered, priced),
		).toThrow("exhausted");
	});
	it("rejects cancelled responses and never forwards the caller's abort reason", async () => {
		const pool = poolAt(() => 20);
		const control = new AbortController();
		const infer = vi.fn(async () => {
			control.abort("unsafe");
			return { proposal, reported: partial };
		});
		const run = budgetedAgentReasoning({
			budget: pool,
			route,
			estimate: () => request,
			infer,
		});
		for (let i = 0; i < 2; i++)
			await expect(run(task, evidence, control.signal)).rejects.toThrow(
				/^inference cancelled$/,
			);
		expect(infer).toHaveBeenCalledOnce();
		expect(pool.measures(task.role, route, targets)).toMatchObject({
			attempts: 1,
			successes: 0,
			unknown: 0,
		});
		pool.reserve(task, route, request).settle(null);
	});
	it("times out within the reserved duration and releases worker capacity on provider termination", async () => {
		const pool = budget();
		const run = budgetedAgentReasoning({
			budget: pool,
			route,
			estimate: () => ({ ...request, durationMs: 5 }),
			infer: async (_, __, signal) =>
				new Promise((_, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					}),
				),
		});
		await expect(
			run(task, evidence, new AbortController().signal),
		).rejects.toThrow("timed out");
		pool.reserve({ ...task, trigger: "new" }, route, request).settle(null);
	});
});
it("redacts adapter setup errors before charging and closes malformed usage once", async () => {
	const pool = budget();
	const setup = {
		budget: pool,
		route,
		estimate: () => request,
		infer: async () => ({ proposal, reported: request }),
	};
	const signal = new AbortController().signal;
	const bad = budgetedAgentReasoning({
		...setup,
		estimate: () => {
			throw new Error("private provider error");
		},
	});
	await expect(bad(task, evidence, signal)).rejects.toThrow(
		/^invalid inference estimate$/,
	);
	const run = budgetedAgentReasoning(setup);
	await expect(run(task, evidence, signal)).rejects.toThrow(
		/^invalid inference usage$/,
	);
	expect(pool.measures(task.role, route, targets)).toMatchObject({
		attempts: 1,
		unknown: 1,
		successes: 0,
	});
	pool.reserve({ ...task, trigger: "other" }, route, request).settle(null);
});

describe("outbound worker admission", () => {
	const response = {
		version: "v1" as const,
		generation: "g1",
		authorized: true,
		providerReady: true,
		expiresAtMs: 2000,
	};
	const proof = new Uint8Array([42]);
	it("holds writes across disconnection, reconnect, expired subscription and key rotation", async () => {
		const { worker, reason } = host();
		let now = 20;
		const heartbeat = vi.fn(async () => ({
			...response,
			expiresAtMs: now + 2000,
		}));
		const service = createOutboundWorker({
			worker,
			generation: "g1",
			heartbeat,
			nowMs: () => now,
		});
		expect(() => service.setWrites(true)).toThrow();
		expect(await service.pulse()).toBe(true);
		service.setWrites(true);
		const guard = service.publicationGuard(task, claim, proof);
		expect(await guard()).toBe(true);
		const run = service.receive(task, claim, proof);
		expect(service.receive(task, claim, proof)).toBe(run);
		await run;
		expect(reason).toHaveBeenCalledTimes(1);
		heartbeat.mockRejectedValueOnce(new Error("private"));
		expect(await service.pulse()).toBe(false);
		expect(await guard()).toBe(false);
		expect(await service.pulse()).toBe(false);
		expect(heartbeat).toHaveBeenCalledTimes(2);
		now += 1000;
		expect(await service.pulse()).toBe(true);
		expect(service.status().writable).toBe(false);
		heartbeat.mockResolvedValueOnce({
			...response,
			generation: "g2",
			expiresAtMs: now + 2000,
		});
		expect(await service.pulse()).toBe(false);
		now += 1000;
		heartbeat.mockResolvedValueOnce({
			...response,
			providerReady: false,
			expiresAtMs: now + 2000,
		});
		expect(await service.pulse()).toBe(false);
		expect(service.status()).toMatchObject({
			connected: false,
			writable: false,
			retryAfterMs: 2000,
		});
		await service.stop();
	});
	it("bounds an unresponsive heartbeat, rejects overlapping polls and never reopens after stop", async () => {
		vi.useFakeTimers();
		try {
			const { worker } = host();
			const service = createOutboundWorker({
				worker,
				generation: "g1",
				nowMs: Date.now,
				heartbeat: async () => new Promise(() => {}),
			});
			const first = service.pulse();
			expect(await service.pulse()).toBe(false);
			await vi.advanceTimersByTimeAsync(5000);
			expect(await first).toBe(false);
			await vi.advanceTimersByTimeAsync(1000);
			const next = service.pulse();
			await service.stop();
			expect(await next).toBe(false);
			expect(service.status()).toMatchObject({
				ready: false,
				connected: false,
				stopped: true,
			});
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
	it("fences stale proof, overlong leases and missing heartbeats independently of inference", async () => {
		vi.useFakeTimers();
		try {
			const { worker } = host();
			const service = createOutboundWorker({
				worker,
				generation: "g1",
				nowMs: () => 20,
				heartbeat: async () => response,
			});
			expect(await service.pulse()).toBe(true);
			expect(() => service.receive(task, claim, new Uint8Array([0]))).toThrow();
			expect(() =>
				service.receive(task, { ...claim, leaseUntil: 3000 }, proof),
			).toThrow();
			service.setWrites(true);
			const guard = service.publicationGuard(task, claim, proof);
			await vi.advanceTimersByTimeAsync(1980);
			expect(service.status().connected).toBe(false);
			expect(await guard()).toBe(false);
			await service.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

it("checks fresh authority for each publication without waiting for another pulse", async () => {
	const current = vi.fn(async () => true);
	const { worker } = host(current);
	worker.setConnected(true);
	worker.setWrites(true);
	const guard = worker.publicationGuard(task, claim, new Uint8Array([42]));
	expect(await guard()).toBe(true);
	current.mockResolvedValueOnce(false);
	expect(await guard()).toBe(false);
	current.mockRejectedValueOnce(new Error("unavailable"));
	expect(await guard()).toBe(false);
	expect(current).toHaveBeenCalledTimes(3);
});

it("fences a successful response if writes were disabled while authority was loading", async () => {
	const check = Promise.withResolvers<boolean>();
	const { worker } = host(() => check.promise);
	worker.setConnected(true);
	worker.setWrites(true);
	const pending = worker.publicationGuard(task, claim, new Uint8Array([42]))();
	worker.setWrites(false);
	worker.setWrites(true);
	check.resolve(true);
	expect(await pending).toBe(false);
});

it("keeps unbound workers read-only", async () => {
	const { worker } = host(null);
	worker.setConnected(true);
	worker.setWrites(true);
	expect(worker.status().writable).toBe(false);
	expect(
		await worker.publicationGuard(task, claim, new Uint8Array([42]))(),
	).toBe(false);
});

it("denies publication when a live authority check times out", async () => {
	const { worker } = host(() => new Promise<boolean>(() => {}));
	worker.setConnected(true);
	worker.setWrites(true);
	const controller = new AbortController();
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValueOnce(controller.signal);
	try {
		const pending = worker.publicationGuard(
			task,
			claim,
			new Uint8Array([42]),
		)();
		expect(timeout).toHaveBeenCalledWith(3000);
		controller.abort();
		expect(await pending).toBe(false);
	} finally {
		timeout.mockRestore();
	}
});

describe("supervised worker", () => {
	function supervise(ports: Partial<AgentWorkerServicePorts> = {}) {
		vi.useFakeTimers();
		vi.setSystemTime(20);
		const { worker, reason } = host();
		const controller = new AbortController();
		const heartbeat = vi.fn(async () => ({
			version: "v1" as const,
			generation: "g1",
			authorized: true,
			providerReady: true,
			expiresAtMs: Date.now() + 5000,
		}));
		const next = vi.fn(
			async () =>
				[task, { ...claim, leaseUntil: 4500 }, new Uint8Array([42])] as const,
		);
		const checks: boolean[] = [];
		const service = startAgentWorkerService({
			worker,
			signal: controller.signal,
			generation: "g1",
			nowMs: Date.now,
			heartbeat,
			next,
			settle: async ({ guard }) => {
				checks.push(await guard());
			},
			...ports,
		});
		onTestFinished(async () => {
			await service.stop();
			vi.useRealTimers();
		});
		return { service, controller, reason, next, heartbeat, checks };
	}
	it("starts read-only, settles a lease once, and stops on shutdown", async () => {
		const { service, controller, reason, next, checks } = supervise();
		await vi.advanceTimersByTimeAsync(2000);
		expect(next).toHaveBeenCalledTimes(3);
		expect(reason).toHaveBeenCalledTimes(1);
		expect(checks).toEqual([false]);
		controller.abort();
		await service.done;
		expect(service.status()).toMatchObject({
			stopped: true,
			draining: true,
			connected: false,
			writable: false,
		});
		expect(vi.getTimerCount()).toBe(0);
	});
	it("continues heartbeats during work and fences settlement on provider loss", async () => {
		const gates: Array<() => Promise<boolean>> = [];
		let admit = false;
		const { service, heartbeat } = supervise({
			next: async () =>
				admit
					? [task, { ...claim, leaseUntil: 4500 }, new Uint8Array([42])]
					: undefined,
			settle: async ({ guard, signal }) => {
				gates.push(guard);
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
			},
		});
		await vi.advanceTimersByTimeAsync(0);
		service.setWrites(true);
		admit = true;
		await vi.advanceTimersByTimeAsync(1000);
		expect(await gates[0]?.()).toBe(true);
		heartbeat.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(1000);
		expect(heartbeat).toHaveBeenCalledTimes(3);
		expect(service.status().connected).toBe(false);
		await vi.advanceTimersByTimeAsync(1000);
		expect(service.status()).toMatchObject({
			connected: true,
			writable: false,
		});
		expect(await gates[0]?.()).toBe(false);
	});
	it("bounds transport waits and backs off failed polls", async () => {
		const next = vi.fn(async () => {
			throw new Error("offline");
		});
		supervise({ next });
		await vi.advanceTimersByTimeAsync(6999);
		expect(next).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(next).toHaveBeenCalledTimes(4);
	});
	it("abandons stalled transport on timeout or shutdown", async () => {
		const pending: AbortSignal[] = [];
		const { service, controller } = supervise({
			next: async (signal) => {
				pending.push(signal);
				return new Promise(() => {});
			},
		});
		await vi.advanceTimersByTimeAsync(7000);
		expect(pending[0]?.aborted).toBe(true);
		expect(pending[1]?.aborted).toBe(false);
		controller.abort();
		await service.done;
		expect(pending[1]?.aborted).toBe(true);
	});
	it("cancels unfinished reasoning at lease expiry even with healthy heartbeats", async () => {
		const { service, reason, checks, heartbeat } = supervise();
		reason.mockImplementationOnce(async () => new Promise<never>(() => {}));
		await vi.advanceTimersByTimeAsync(4000);
		expect(heartbeat).toHaveBeenCalledTimes(5);
		expect(service.status().active).toBe(1);
		await vi.advanceTimersByTimeAsync(480);
		expect(service.status()).toMatchObject({ active: 0, connected: false });
		expect(checks).toEqual([]);
	});
	it("keeps a disconnected claim fenced across reconnect before settlement", async () => {
		const { service, reason, heartbeat, checks, next } = supervise();
		reason.mockImplementationOnce(async () => new Promise<never>(() => {}));
		await vi.advanceTimersByTimeAsync(0);
		expect(service.status().active).toBe(1);
		heartbeat.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(1000);
		expect(service.status()).toMatchObject({ connected: false, active: 0 });
		await vi.advanceTimersByTimeAsync(2000);
		expect(service.status().connected).toBe(true);
		expect(next).toHaveBeenCalledTimes(3);
		expect(reason).toHaveBeenCalledTimes(1);
		expect(checks).toEqual([]);
	});
	it("does not retry an ambiguous settlement within a lease", async () => {
		const settle = vi.fn(async () => {
			throw new Error("lost acknowledgement");
		});
		const { reason } = supervise({ settle });
		await vi.advanceTimersByTimeAsync(3000);
		expect(settle).toHaveBeenCalledTimes(1);
		expect(reason).toHaveBeenCalledTimes(1);
	});
	it("drains active reasoning on supervisor cancellation", async () => {
		const { controller, reason, service, checks } = supervise();
		reason.mockImplementationOnce(async () => new Promise<never>(() => {}));
		await vi.advanceTimersByTimeAsync(0);
		expect(service.status().active).toBe(1);
		controller.abort();
		await service.done;
		expect(service.status()).toMatchObject({ active: 0, stopped: true });
		expect(checks).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("refuses invalid proofs without invoking inference", async () => {
		const { reason, checks } = supervise({
			next: async () => [task, claim, new Uint8Array([1])],
		});
		await vi.advanceTimersByTimeAsync(100);
		expect(reason).not.toHaveBeenCalled();
		expect(checks).toEqual([]);
	});
});
