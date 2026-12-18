import {
	createOutboundWorker,
	type OutboundWorkerPorts,
} from "./agent-outbound.js";
import { FatalError } from "./errors.js";

type Receipt = Parameters<OutboundWorkerPorts["worker"]["receive"]>;
type Result = Awaited<ReturnType<OutboundWorkerPorts["worker"]["receive"]>>;

export interface AgentWorkerServicePorts extends OutboundWorkerPorts {
	signal: AbortSignal;
	next(signal: AbortSignal): Promise<readonly [...Receipt] | undefined>;
	settle(input: {
		delivery: Readonly<Receipt[1]>;
		result: Result;
		guard(): Promise<boolean>;
		signal: AbortSignal;
	}): Promise<void>;
}

async function exchange<T>(
	connection: AbortSignal,
	milliseconds: number,
	send: (signal: AbortSignal) => Promise<T>,
) {
	connection.throwIfAborted();
	const request = new AbortController();
	const signal = AbortSignal.any([connection, request.signal]);
	const timer = setTimeout(() => request.abort(), milliseconds);
	try {
		return await Promise.race([
			new Promise<never>((_, reject) =>
				signal.addEventListener(
					"abort",
					() => reject(new FatalError("worker exchange interrupted")),
					{ once: true },
				),
			),
			Promise.resolve().then(() => {
				signal.throwIfAborted();
				return send(signal);
			}),
		]);
	} finally {
		clearTimeout(timer);
		request.abort();
	}
}

export function startAgentWorkerService(ports: AgentWorkerServicePorts) {
	const { worker, signal } = ports;
	let connection = new AbortController();
	function disconnect() {
		worker.setConnected(false);
		connection.abort();
	}
	const outbound = createOutboundWorker({
		...ports,
		worker: {
			...worker,
			setConnected(value) {
				if (!value) return disconnect();
				if (connection.signal.aborted) connection = new AbortController();
				worker.setConnected(true);
			},
		},
	});
	let failures = 0;
	let retry = 0;
	const attempted = new Map<string, number>();
	async function poll(link: AbortSignal) {
		try {
			const input = await exchange(link, 5000, (signal) => ports.next(signal));
			link.throwIfAborted();
			if (!input) {
				failures = 0;
				return;
			}
			const [task, delivery, proof] = structuredClone(input);
			const key = `${delivery.taskDigest}:${delivery.epoch}`;
			if (attempted.has(key)) return;
			const guard = outbound.publicationGuard(task, delivery, proof);
			const until = Math.min(delivery.leaseUntil, task.deadline);
			const remaining = until - ports.nowMs();
			if (remaining <= 0) return;
			const run = outbound.receive(task, delivery, proof);
			attempted.set(key, until);
			const expiry = setTimeout(() => {
				if (!link.aborted) disconnect();
			}, remaining);
			const result = await run.finally(() => clearTimeout(expiry));
			const left = until - ports.nowMs();
			if (link.aborted || left <= 0 || !outbound.status().connected) return;
			await exchange(link, Math.min(5000, left), (signal) =>
				ports.settle({
					delivery: Object.freeze(delivery),
					result,
					guard: async () =>
						!signal.aborted && (await guard()) && !signal.aborted,
					signal,
				}),
			);
			failures = 0;
		} catch {
			if (link.aborted) return;
			disconnect();
			failures = Math.min(6, failures + 1);
			retry = ports.nowMs() + Math.min(30000, 1000 * 2 ** (failures - 1));
		}
	}
	let pending: Promise<void> | undefined;
	let wake: (() => void) | undefined;
	let shutdown: Promise<void> | undefined;
	function close() {
		wake?.();
		shutdown ??= outbound.stop();
	}
	async function run() {
		if (signal.aborted) close();
		else signal.addEventListener("abort", close, { once: true });
		try {
			while (!shutdown) {
				const healthy = await outbound.pulse();
				if (shutdown) break;
				const state = outbound.status();
				const now = ports.nowMs();
				for (const [key, until] of attempted)
					if (until <= now) attempted.delete(key);
				if (healthy && state.ready && !pending && now >= retry) {
					pending = poll(connection.signal)
						.catch(close)
						.finally(() => {
							pending = undefined;
						});
				}
				if (shutdown) break;
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, Math.max(1000, state.retryAfterMs));
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
			}
		} finally {
			signal.removeEventListener("abort", close);
			close();
			await Promise.all([shutdown, pending]);
		}
	}
	const done = run();
	return {
		status: outbound.status,
		setWrites: outbound.setWrites,
		stop() {
			close();
			return done;
		},
		done,
	};
}
