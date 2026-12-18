import { createEventEnvelope, type EventEnvelope } from "@hobo/core";
import { expect, it, vi } from "vitest";
import {
	advanceAgentCheckpoint,
	initialAgentCheckpoint,
} from "../../src/agent-checkpoint.js";
import {
	type AgentDispatchPorts,
	type AgentEnrollment,
	type AgentWork,
	createAgentDispatch,
} from "../../src/agent-dispatch.js";
import { registerAgentRole } from "../../src/agent-task.js";
import { createAgentWorker } from "../../src/agent-worker.js";
import { createWorkflowEngine } from "../../src/workflow.js";

function request(trigger: string, owner = "one"): AgentWork {
	return {
		task: {
			tenant: "tenant",
			owner,
			principal: "agent",
			role: "review",
			version: "v1",
			revision: "a".repeat(40),
			context: "b".repeat(64),
			policy: "p1",
			maxAttempts: 2,
			maxTokens: 100,
			target: "org/repo",
			trigger,
			deadline: 500,
		},
		route: { provider: "first", billing: "metered" },
		priority: "normal",
		trigger: "immediate",
		lane: "shared",
		availableAt: 10,
	};
}
function fixture() {
	const rows: EventEnvelope[] = [];
	const store: AgentDispatchPorts["store"] = {
		async *read(_stream, fromSeq = 1) {
			yield* rows.slice(fromSeq - 1);
		},
		async append(streamId, events, opts) {
			if (opts.expectedSeq !== rows.length) throw new Error("OCC");
			const appended = events.map((event, i) =>
				createEventEnvelope({
					...event,
					streamId,
					tenant: opts.tenant,
					actor: opts.actor,
					id: `id-${rows.length + i + 1}`,
					ts: "2026-01-01T00:00:00.000Z",
					seq: rows.length + i + 1,
				}),
			);
			rows.push(...appended);
			return { streamId, appended, deduped: [] };
		},
	};
	const registration: AgentEnrollment = {
		worker: "first",
		tenant: "tenant",
		role: "review",
		version: "v1",
		target: "org/repo",
		owners: ["one", "two"],
		lane: "shared",
		route: request("a").route,
		ready: true,
		capacity: 1,
		validUntil: 400,
		generation: "g1",
	};
	const ports: AgentDispatchPorts = {
		authority: {
			tenant: "tenant",
			actor: { id: "scheduler", kind: "service" },
		},
		limit: 4,
		perOwner: 2,
		leaseMs: 20,
		retryMs: 5,
		nowMs: () => 20,
		authorize: () => true,
		enrollment: (worker) => ({ ...registration, worker }),
		providerReady: () => true,
		checkpoint: async (task) => initialAgentCheckpoint(task),
		store,
	};
	return { rows, ports, registration, queue: createAgentDispatch(ports) };
}
async function take(
	queue: ReturnType<typeof createAgentDispatch>,
	worker = "first",
) {
	const next = await queue.claim(worker);
	if (!next) throw new Error("no dispatch");
	return next;
}

it("limits noisy owners, prioritizes urgent work and rotates owners across restarts", async () => {
	const { queue, ports } = fixture();
	await queue.submit(request("ordinary"));
	await queue.submit({ ...request("urgent"), priority: "urgent" });
	await expect(queue.submit(request("overflow"))).rejects.toThrow("full");
	await queue.submit({ ...request("hook", "two"), trigger: "event" });
	const first = await take(queue);
	expect(first.work.task.trigger).toBe("urgent");
	expect(await queue.claim("first")).toBeUndefined();
	await queue.settle(first.delivery, "complete");
	const next = await take(createAgentDispatch(ports));
	expect(next.work.task.trigger).toBe("hook");
	await queue.settle(next.delivery, "complete");
	expect((await take(queue)).work.task.trigger).toBe("ordinary");
});

it("isolates enrollment, owner, capabilities, target, provider readiness and heartbeat", async () => {
	const { queue, ports, registration } = fixture();
	const work = request("start");
	await expect(
		queue.submit({
			...work,
			route: { ...work.route, billing: "subscription" },
		}),
	).rejects.toThrow("scope");
	await expect(
		queue.submit({ ...work, task: { ...work.task, tenant: "different" } }),
	).rejects.toThrow("denied");
	await queue.submit(work);
	for (const change of [
		{ tenant: "other" },
		{ owners: ["other"] },
		{ role: "deploy" },
		{ version: "v2" },
		{ target: "other" },
		{ capacity: 0 },
		{ ready: false },
		{ validUntil: 20 },
		{ route: { ...work.route, provider: "other" } },
		{ worker: "fake" },
		{ lane: "developer" },
	] as const) {
		ports.enrollment = () => ({ ...registration, ...change });
		expect(await queue.claim("first")).toBeUndefined();
	}
	ports.enrollment = () => registration;
	ports.providerReady = () => false;
	expect(await queue.claim("first")).toBeUndefined();
	ports.providerReady = () => true;
	const { delivery } = await take(queue);
	ports.enrollment = () => ({ ...registration, generation: "g2" });
	expect(await queue.current(delivery)).toBe(false);
	ports.enrollment = () => undefined;
	await expect(queue.settle(delivery, "complete")).rejects.toThrow("fenced");
});

it("recovers a checkpoint after lease expiry and fences stale epochs despite a changed retry policy", async () => {
	const { queue, ports } = fixture();
	const work = request("resume");
	await queue.submit(work);
	const { delivery } = await take(queue);
	const initial = initialAgentCheckpoint(work.task);
	const saved = advanceAgentCheckpoint(
		initial,
		initial,
		"authorizing",
		work.task.context,
	);
	ports.checkpoint = async () => saved;
	ports.nowMs = () => 40;
	const next = createAgentDispatch({
		...ports,
		retryMs: 90,
		nowMs: () => ports.nowMs(),
	});
	expect(await next.claim("second")).toBeUndefined();
	ports.nowMs = () => 45;
	const replacement = await take(next, "second");
	expect(replacement.checkpoint).toEqual(saved);
	expect(replacement.mode).toBe("resume");
	expect(replacement.delivery.epoch).toBe(2);
	expect(await queue.current(delivery)).toBe(false);
	await expect(queue.settle(delivery, "complete")).rejects.toThrow("fenced");
	await next.settle(replacement.delivery, "complete");
	expect(await queue.current(replacement.delivery)).toBe(false);
});

it("enforces scheduled eligibility, retry delay, dead letters and single supervised recovery", async () => {
	const { queue, ports } = fixture();
	const id = await queue.submit({
		...request("later"),
		trigger: "scheduled",
		availableAt: 30,
	});
	expect(await queue.claim("first")).toBeUndefined();
	ports.nowMs = () => 30;
	await queue.settle((await take(queue)).delivery, "retry");
	expect(await queue.claim("first")).toBeUndefined();
	ports.nowMs = () => 35;
	await queue.settle((await take(queue)).delivery, "retry");
	expect(await queue.deadLetters()).toEqual([{ taskDigest: id, attempts: 2 }]);
	await expect(queue.submit(request("bad", "two"), id)).rejects.toThrow(
		"recovery denied",
	);
	ports.authorize = (_, action) => action !== "recover";
	await expect(queue.submit(request("bad"), id)).rejects.toThrow("denied");
	ports.authorize = () => true;
	await queue.submit(request("replacement"), id);
	expect(await createAgentDispatch(ports).deadLetters()).toEqual([]);
	await expect(queue.submit(request("duplicate"), id)).rejects.toThrow(
		"recovery denied",
	);
});

it("serializes simultaneous claims and safely replays cancellation", async () => {
	const { queue, ports } = fixture();
	const task = await queue.submit(request("race"));
	const claims = await Promise.allSettled([
		take(queue),
		take(createAgentDispatch(ports), "second"),
	]);
	expect(claims.filter((x) => x.status === "fulfilled")).toHaveLength(1);
	await queue.cancel(task);
	for (const result of claims)
		if (result.status === "fulfilled")
			expect(await queue.current(result.value.delivery)).toBe(false);
	expect(await queue.claim("first")).toBeUndefined();
});

it("recovers timed-out final attempts without reopening prior task IDs", async () => {
	const { queue, ports } = fixture();
	const work = request("expired");
	const id = await queue.submit({
		...work,
		task: { ...work.task, maxAttempts: 1 },
	});
	await take(queue);
	ports.nowMs = () => 40;
	expect(await queue.deadLetters()).toEqual([{ taskDigest: id, attempts: 1 }]);
	await queue.submit(request("new"), id);
	expect((await take(createAgentDispatch(ports))).work.task.trigger).toBe(
		"new",
	);
});

it("cancels active runtime work during drain and invalidates outstanding write guards", async () => {
	const { queue } = fixture();
	await queue.submit(request("drain"));
	const { work, delivery } = await take(queue);
	const runtime = registerAgentRole(
		{
			role: "review",
			profile: "reasoning",
			version: "v1",
			capabilities: ["report"],
		},
		{
			engine: createWorkflowEngine(),
			nowMs: () => 20,
			authorize: async () => {
				throw new Error("stopped");
			},
			reason: async () => {
				throw new Error("never");
			},
		},
	);
	const cancel = vi.spyOn(runtime, "cancel");
	const worker = createAgentWorker({
		runtime,
		current: async () => true,
		worker: "first",
		capacity: 1,
		nowMs: () => 20,
		verify: () => true,
	});
	worker.setConnected(true);
	worker.setWrites(true);
	const signature = new Uint8Array([1]);
	const guard = worker.publicationGuard(work.task, delivery, signature);
	const operation = worker.receive(work.task, delivery, signature);
	await worker.drain(true);
	expect(cancel).toHaveBeenCalledWith(work.task);
	expect((await operation).status).toBe("failed");
	expect(await guard()).toBe(false);
	expect(worker.status().active).toBe(0);
});

it("does not redispatch terminal checkpoints or share dedicated subscriptions between owners", async () => {
	const { queue, ports, registration } = fixture();
	const initial = request("terminal");
	const work: AgentWork = {
		...initial,
		lane: "dedicated",
		route: { provider: "first", billing: "subscription" },
	};
	const id = await queue.submit(work);
	ports.enrollment = () => ({
		...registration,
		lane: work.lane,
		route: work.route,
	});
	expect(await queue.claim("first")).toBeUndefined();
	ports.enrollment = () => ({
		...registration,
		lane: work.lane,
		route: work.route,
		owners: ["one"],
	});
	const start = initialAgentCheckpoint(work.task);
	ports.checkpoint = async () =>
		advanceAgentCheckpoint(start, start, "failed", work.task.context);
	expect(await queue.claim("first")).toBeUndefined();
	expect(await createAgentDispatch(ports).deadLetters()).toEqual([
		{ taskDigest: id, attempts: 0 },
	]);
});

it("rejects a mismatched checkpoint and revocation while the checkpoint was loading", async () => {
	const { queue, ports } = fixture();
	await queue.submit(request("one"));
	ports.checkpoint = async () =>
		initialAgentCheckpoint(request("different").task);
	await expect(queue.claim("first")).rejects.toThrow("checkpoint denied");
	ports.checkpoint = async (task) => {
		ports.enrollment = () => undefined;
		return initialAgentCheckpoint(task);
	};
	await expect(queue.claim("first")).rejects.toThrow("dispatch expired");
});

it("reads the last committed row and only the suffix written by other schedulers", async () => {
	const { queue, ports } = fixture();
	const read = vi.spyOn(ports.store, "read");
	const original = request("complete");
	await queue.submit(original);
	const first = await take(queue);
	await queue.settle(first.delivery, "complete");
	const peer = createAgentDispatch(ports);
	await peer.submit(request("remote"));
	expect(await queue.current(first.delivery)).toBe(false);
	expect((await take(queue)).work.task.trigger).toBe("remote");
	await expect(queue.submit(original)).rejects.toThrow("already queued");
	expect(read.mock.calls.map(([, from]) => from)).toEqual([
		1, 1, 2, 2, 1, 3, 4, 5, 5,
	]);
});

it("fails closed on truncation or same-sequence mutation of an acknowledged row", async () => {
	const { queue, rows } = fixture();
	await queue.submit(request("tampered"));
	const delivery = (await take(queue)).delivery;
	const head = rows.pop();
	if (!head) throw new Error("missing stream head");
	await expect(queue.current(delivery)).rejects.toThrow("truncated");
	rows.push({ ...head, meta: { ...head.meta, generation: "g2" } });
	await expect(queue.current(delivery)).rejects.toThrow("history changed");
});

it("prevents two callers from claiming the same cached projection and invalidates stale writes", async () => {
	const { queue, ports } = fixture();
	const id = await queue.submit(request("cancel"));
	ports.checkpoint = async (task) => {
		await queue.cancel(id);
		return initialAgentCheckpoint(task);
	};
	await expect(queue.claim("first")).rejects.toThrow("sequence conflict");
	expect(await queue.claim("first")).toBeUndefined();
	await expect(queue.submit(request("cancel"))).rejects.toThrow(
		"already queued",
	);
	ports.checkpoint = async (task) => initialAgentCheckpoint(task);
	await queue.submit(request("race"));
	const two = await Promise.allSettled([take(queue), take(queue, "second")]);
	expect(two.filter((v) => v.status === "fulfilled")).toHaveLength(1);
});

it("recovers a lost append acknowledgement by following the durable suffix", async () => {
	const { queue, ports } = fixture();
	const append = ports.store.append.bind(ports.store);
	vi.spyOn(ports.store, "append").mockImplementationOnce(async (...args) => {
		await append(...args);
		throw new Error("ack lost");
	});
	await expect(queue.submit(request("lost"))).rejects.toThrow("ack lost");
	await expect(queue.submit(request("lost"))).rejects.toThrow("already queued");
	const { delivery } = await take(queue);
	expect(delivery.epoch).toBe(1);
	await queue.cancel(delivery.taskDigest);
	expect(await queue.current(delivery)).toBe(false);
});
