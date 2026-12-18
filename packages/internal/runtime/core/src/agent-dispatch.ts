import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	AppendOptions,
	EventEnvelope,
	EventInput,
	EventStore,
} from "@hobo/core";
import {
	parseAgentCheckpoint,
	parseAgentDelivery,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentCheckpoint,
	AgentDelivery,
	AgentRoute,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import {
	type AgentWork,
	type Lane,
	positive,
	projection,
	recoverable,
	same,
	terminal,
	workFrom,
} from "./agent-dispatch-projection.js";
import { agentTaskDigest } from "./agent-task.js";
import { FatalError } from "./errors.js";
import { cloneAsJson } from "./json.js";

export type { AgentWork } from "./agent-dispatch-projection.js";
export interface AgentEnrollment {
	readonly worker: string;
	readonly tenant: string;
	readonly owners: readonly string[];
	readonly lane: Lane;
	readonly role: string;
	readonly version: string;
	readonly target: string;
	readonly route: AgentRoute;
	readonly capacity: number;
	readonly ready: boolean;
	readonly validUntil: number;
	readonly generation: string;
}
export interface AgentDispatchPorts {
	store: Pick<EventStore, "read" | "append">;
	authority: Omit<AppendOptions, "expectedSeq">;
	limit: number;
	perOwner: number;
	leaseMs: number;
	retryMs: number;
	nowMs(): number;
	authorize(
		work: AgentWork,
		action:
			| "submit"
			| "claim"
			| "current"
			| "settle"
			| "cancel"
			| "recover"
			| "inspect",
		worker?: string,
	): boolean;
	enrollment(worker: string): AgentEnrollment | undefined;
	providerReady(route: AgentRoute): boolean;
	checkpoint(task: AgentTask): Promise<AgentCheckpoint>;
}
export function createAgentDispatch(ports: AgentDispatchPorts) {
	const { limit, perOwner, leaseMs, retryMs, store } = ports;
	if (
		!positive(limit) ||
		!positive(perOwner) ||
		perOwner > limit ||
		!positive(leaseMs) ||
		!positive(retryMs)
	)
		throw new FatalError("invalid dispatch limits");
	const authority = structuredClone(ports.authority);
	const stream =
		"agent/dispatch/" +
		createHash("sha256")
			.update(JSON.stringify([authority.tenant, authority.project]))
			.digest("hex");
	function clock() {
		const now = ports.nowMs();
		if (!positive(now)) throw new FatalError("invalid dispatch clock");
		return now;
	}
	const cache = projection();
	let head: EventEnvelope | undefined;
	let pending = Promise.resolve();
	function exclusive<T>(run: () => Promise<T>) {
		const next = pending.then(run);
		pending = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
	function advance(row: EventEnvelope) {
		if (
			row.tenant !== authority.tenant ||
			row.project !== authority.project ||
			row.streamId !== stream ||
			row.v !== 1 ||
			row.seq !== (head?.seq ?? 0) + 1
		)
			throw new FatalError("corrupt dispatch stream");
		const copy = structuredClone(row);
		cache.apply(copy);
		head = copy;
	}
	function load() {
		return exclusive(async () => {
			let anchored = !head;
			for await (const row of store.read(stream, head?.seq ?? 1)) {
				if (!anchored) {
					if (!isDeepStrictEqual(head, row))
						throw new FatalError("dispatch history changed");
					anchored = true;
				} else advance(row);
			}
			if (!anchored) throw new FatalError("dispatch history truncated");
			const seq = head?.seq ?? 0;
			const now = clock();
			function write(event: EventInput) {
				return exclusive(async () => {
					if ((head?.seq ?? 0) !== seq)
						throw new FatalError("dispatch sequence conflict");
					const result = await store.append(
						stream,
						[{ ...event, meta: { ...event.meta, at: now } }],
						{ ...authority, expectedSeq: seq },
					);
					const row = result.appended[0];
					if (
						result.appended.length !== 1 ||
						result.deduped.length !== 0 ||
						row?.seq !== seq + 1 ||
						row.type !== event.type
					)
						throw new FatalError("dispatch outcome unknown");
					advance(row);
				});
			}
			return { ...cache.snapshot(now), now, write };
		});
	}
	function matches(
		work: AgentWork,
		worker: string,
		now: number,
		joining: boolean,
	) {
		const reg = ports.enrollment(worker);
		if (
			!reg ||
			reg.worker !== worker ||
			!reg.generation ||
			reg.tenant !== authority.tenant ||
			reg.lane !== work.lane ||
			!reg.owners.includes(work.task.owner) ||
			((reg.lane === "developer" || reg.lane === "dedicated") &&
				reg.owners.length !== 1) ||
			reg.role !== work.task.role ||
			reg.version !== work.task.version ||
			reg.target !== work.task.target ||
			reg.route.provider !== work.route.provider ||
			reg.route.billing !== work.route.billing ||
			!positive(reg.capacity) ||
			reg.capacity > 1024 ||
			!positive(reg.validUntil) ||
			reg.validUntil <= now ||
			(joining && reg.ready !== true) ||
			ports.providerReady(work.route) !== true
		)
			return;
		return reg;
	}
	async function submit(value: AgentWork, prior?: string) {
		const work = workFrom({
			type: "agent.WorkQueued",
			data: cloneAsJson(value),
		});
		if (
			work.task.tenant !== authority.tenant ||
			ports.authorize(work, prior === undefined ? "submit" : "recover") !== true
		)
			throw new FatalError("work denied");
		const { entries, write, now, retired } = await load();
		const id = agentTaskDigest(work.task);
		if (entries.has(id) || retired(id))
			throw new FatalError("work already queued");
		if (
			work.task.deadline <= now ||
			(work.trigger !== "scheduled" && work.availableAt > now)
		)
			throw new FatalError("work time denied");
		if (prior !== undefined) {
			const old = entries.get(prior);
			if (
				!old ||
				!recoverable(old, work) ||
				ports.authorize(old.work, "recover") !== true
			)
				throw new FatalError("recovery denied");
		}
		const active = Array.from(entries.values()).filter(
			(e) => e.state === "waiting" || e.state === "leased",
		);
		if (
			active.length >= limit ||
			active.filter((e) => e.work.task.owner === work.task.owner).length >=
				perOwner
		)
			throw new FatalError("agent queue full");
		await write({
			type: "agent.WorkQueued",
			v: 1,
			data: work,
			meta: prior === undefined ? {} : { prior },
		});
		return id;
	}
	async function current(value: AgentDelivery) {
		const lease = parseAgentDelivery(value);
		const { entries, now } = await load();
		const item = entries.get(lease.taskDigest);
		if (
			item?.state !== "leased" ||
			!same(item.lease, lease) ||
			ports.authorize(item.work, "current", lease.worker) !== true
		)
			return false;
		return (
			matches(item.work, lease.worker, now, false)?.generation ===
			item.generation
		);
	}
	async function claim(worker: string) {
		const { entries, turns, now, write } = await load();
		const list = Array.from(entries.values());
		const active = list.filter(
			(e) => e.state === "leased" && e.lease?.worker === worker,
		).length;
		const candidates = list.filter(
			(e) => e.state === "waiting" && e.available <= now,
		);
		candidates.sort(
			(a, b) =>
				(turns.get(a.work.task.owner) ?? 0) -
					(turns.get(b.work.task.owner) ?? 0) ||
				Number(b.work.priority === "urgent") -
					Number(a.work.priority === "urgent") ||
				a.available - b.available,
		);
		for (const item of candidates) {
			const work = item.work;
			const reg = matches(work, worker, now, true);
			if (
				!reg ||
				active >= reg.capacity ||
				ports.authorize(work, "claim", worker) !== true
			)
				continue;
			const checkpoint = parseAgentCheckpoint(
				await ports.checkpoint(work.task),
			);
			const taskDigest = agentTaskDigest(work.task);
			if (checkpoint.taskDigest !== taskDigest)
				throw new FatalError("checkpoint denied");
			if (terminal(checkpoint)) {
				await write({ type: "agent.WorkClosed", v: 1, data: checkpoint });
				return undefined;
			}
			const delivery = parseAgentDelivery({
				version: "v1",
				worker,
				taskDigest,
				epoch: item.attempt + 1,
				leaseUntil: Math.min(now + leaseMs, reg.validUntil, work.task.deadline),
			});
			if (
				!positive(delivery.leaseUntil + retryMs) ||
				clock() >= delivery.leaseUntil ||
				matches(work, worker, clock(), true)?.generation !== reg.generation ||
				ports.authorize(work, "claim", worker) !== true
			)
				throw new FatalError("dispatch expired");
			await write({
				type: "agent.WorkLeased",
				v: 1,
				data: delivery,
				meta: {
					generation: reg.generation,
					retryAt: delivery.leaseUntil + retryMs,
				},
			});
			if (!(await current(delivery))) throw new FatalError("dispatch fenced");
			const mode =
				checkpoint.state === "executing" || checkpoint.state === "verifying"
					? "verify"
					: checkpoint.state === "queued"
						? "start"
						: "resume";
			return { work, delivery, checkpoint, mode };
		}
		return undefined;
	}
	async function settle(
		value: AgentDelivery,
		outcome: "complete" | "retry" | "failed",
	) {
		const lease = parseAgentDelivery(value);
		const { entries, now, write } = await load();
		const item = entries.get(lease.taskDigest);
		if (
			item?.state !== "leased" ||
			!same(item.lease, lease) ||
			ports.authorize(item.work, "settle", lease.worker) !== true ||
			matches(item.work, lease.worker, now, false)?.generation !==
				item.generation
		)
			throw new FatalError("dispatch fenced");
		const available = now + retryMs;
		const retry =
			outcome === "retry" &&
			item.attempt < item.work.task.maxAttempts &&
			available < item.work.task.deadline;
		await write({
			type:
				outcome === "complete"
					? "agent.WorkCompleted"
					: retry
						? "agent.WorkDeferred"
						: "agent.WorkFailed",
			v: 1,
			data: lease,
			meta: retry ? { available } : {},
		});
	}
	return {
		submit,
		claim,
		current,
		settle,
		async cancel(task: string) {
			const { entries, write } = await load();
			const item = entries.get(task);
			if (
				!item ||
				(item.state !== "waiting" && item.state !== "leased") ||
				ports.authorize(item.work, "cancel") !== true
			)
				throw new FatalError("cancellation denied");
			await write({
				type: "agent.WorkCancelled",
				v: 1,
				meta: { task },
				data: {},
			});
		},
		async deadLetters() {
			const { entries } = await load();
			return Array.from(entries)
				.filter(
					([, entry]) =>
						entry.state === "dead" &&
						ports.authorize(entry.work, "inspect") === true,
				)
				.map(([taskDigest, entry]) => ({
					taskDigest,
					attempts: entry.attempt,
				}));
		},
	};
}
