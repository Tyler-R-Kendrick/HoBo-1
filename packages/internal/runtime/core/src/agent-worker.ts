import {
	parseAgentDelivery,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentDelivery,
	AgentProposal,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import { agentTaskDigest, type registerAgentRole } from "./agent-task.js";
import { FatalError } from "./errors.js";
import type { WorkflowRunHandle } from "./workflow.js";

export interface AgentWorkerPorts {
	worker: string;
	capacity: number;
	nowMs(): number;
	verify(
		delivery: Readonly<AgentDelivery>,
		task: Readonly<AgentTask>,
		signature: Uint8Array,
	): boolean;
	current?(
		delivery: Readonly<AgentDelivery>,
		signal: AbortSignal,
	): Promise<boolean>;
	runtime: ReturnType<typeof registerAgentRole>;
}

export function createAgentWorker(ports: AgentWorkerPorts) {
	const { capacity, worker, runtime } = ports;
	if (
		!Number.isSafeInteger(capacity) ||
		capacity < 1 ||
		capacity > 1024 ||
		!worker
	)
		throw new FatalError("invalid worker configuration");
	let draining = false;
	let connected = false;
	let writeEpoch = 0;
	let writable = false;
	const active = new Map<
		string,
		{
			task: AgentTask;
			delivery: AgentDelivery;
			result: Promise<WorkflowRunHandle<AgentProposal>>;
		}
	>();
	function invalidate() {
		writable = false;
		writeEpoch++;
	}
	function setConnected(value: boolean) {
		connected = value;
		if (!connected) {
			invalidate();
			for (const { task } of active.values()) runtime.cancel(task);
		}
	}
	function accepts(
		task: AgentTask,
		delivery: AgentDelivery,
		signature: Uint8Array,
	) {
		const now = ports.nowMs();
		return (
			connected &&
			delivery.worker === worker &&
			delivery.taskDigest === agentTaskDigest(task) &&
			Number.isSafeInteger(now) &&
			now > 0 &&
			delivery.leaseUntil > now &&
			task.deadline > now &&
			ports.verify(delivery, task, signature) === true
		);
	}
	function receive(value: AgentTask, claim: AgentDelivery, proof: Uint8Array) {
		const task = parseAgentTask(value);
		const delivery = parseAgentDelivery(claim);
		const signature = new Uint8Array(proof);
		if (draining || !accepts(task, delivery, signature))
			throw new FatalError("agent delivery denied");
		const current = active.get(delivery.taskDigest);
		if (current) {
			if (current.delivery.epoch !== delivery.epoch)
				throw new FatalError("agent claim changed");
			return current.result;
		}
		if (active.size >= capacity) throw new FatalError("agent worker busy");
		const run = delivery.epoch > 1 ? runtime.resume : runtime.submit;
		const result = run(task)
			.then((handle) => {
				if (!accepts(task, delivery, signature))
					throw new FatalError("agent delivery fenced");
				return handle;
			})
			.finally(() => active.delete(delivery.taskDigest));
		active.set(delivery.taskDigest, { task, delivery, result });
		return result;
	}
	return {
		receive,
		setConnected,
		status: () => ({
			connected,
			draining,
			writable,
			active: active.size,
			ready: connected && !draining && active.size < capacity,
		}),
		setWrites(enabled: boolean) {
			invalidate();
			writable = enabled && connected && !draining && !!ports.current;
		},
		publicationGuard(
			value: AgentTask,
			claim: AgentDelivery,
			proof: Uint8Array,
		) {
			const task = parseAgentTask(value);
			const delivery = parseAgentDelivery(claim);
			const signature = new Uint8Array(proof);
			const epoch = writeEpoch;
			const valid = () =>
				writable && epoch === writeEpoch && accepts(task, delivery, signature);
			return async () => {
				try {
					if (!valid() || !ports.current) return false;
					const signal = AbortSignal.timeout(3000);
					const allowed = await Promise.race([
						new Promise<false>((resolve) =>
							signal.addEventListener("abort", () => resolve(false), {
								once: true,
							}),
						),
						ports.current({ ...delivery }, signal),
					]);
					return allowed === true && !signal.aborted && valid();
				} catch {
					return false;
				}
			};
		},
		async drain(cancelActive = false) {
			draining = true;
			invalidate();
			if (cancelActive)
				for (const { task } of active.values()) runtime.cancel(task);
			await Promise.allSettled(
				Array.from(active.values(), (entry) => entry.result),
			);
		},
	};
}
