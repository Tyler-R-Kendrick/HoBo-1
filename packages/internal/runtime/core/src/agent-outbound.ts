import type { createAgentWorker } from "./agent-worker.js";
import { FatalError } from "./errors.js";

type Worker = ReturnType<typeof createAgentWorker>;
type Pulse = Readonly<{
	version: "v1";
	generation: string;
	authorized: boolean;
	providerReady: boolean;
	expiresAtMs: number;
}>;
export interface OutboundWorkerPorts {
	worker: Worker;
	generation: string;
	nowMs(): number;
	heartbeat(input: {
		version: "v1";
		generation: string;
		active: number;
		signal: AbortSignal;
	}): Promise<Pulse>;
}

export function createOutboundWorker(ports: OutboundWorkerPorts) {
	const { worker, generation } = ports;
	if (
		!/^[A-Za-z0-9_.-]{1,96}$/.test(generation) ||
		worker.status().connected ||
		worker.status().draining
	)
		throw new FatalError("invalid worker startup");
	let controller: AbortController | undefined;
	let stopped = false;
	let cutoff = 0;
	let previous = 0;
	let failures = 0;
	let retryAt = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	function fence() {
		clearTimeout(timer);
		cutoff = 0;
		worker.setConnected(false);
	}
	function time() {
		const now = ports.nowMs();
		if (
			!Number.isSafeInteger(now) ||
			now <= 0 ||
			now < previous ||
			!Number.isSafeInteger(now + 60000)
		) {
			fence();
			throw new FatalError("invalid heartbeat clock");
		}
		previous = now;
		if (now >= cutoff && cutoff) fence();
		return now;
	}
	function status() {
		const now = time();
		const state = worker.status();
		return {
			...state,
			ready: !stopped && state.ready && now < cutoff,
			retryAfterMs: Math.max(0, retryAt - now),
			stopped,
		};
	}
	async function pulse() {
		const now = time();
		if (stopped || controller || now < retryAt) return false;
		const attempt = new AbortController();
		controller = attempt;
		const deadline = setTimeout(() => attempt.abort(), 5000);
		try {
			const result = await Promise.race([
				new Promise<undefined>((done) =>
					attempt.signal.addEventListener("abort", () => done(undefined), {
						once: true,
					}),
				),
				ports.heartbeat({
					version: "v1",
					generation,
					active: worker.status().active,
					signal: attempt.signal,
				}),
			]);
			const at = time();
			if (
				!result ||
				attempt.signal.aborted ||
				stopped ||
				result.version !== "v1" ||
				result.generation !== generation ||
				result.authorized !== true ||
				result.providerReady !== true ||
				!Number.isSafeInteger(result.expiresAtMs) ||
				result.expiresAtMs <= at ||
				result.expiresAtMs > now + 60000 ||
				at - now >= 5000
			)
				throw new FatalError("heartbeat denied");
			clearTimeout(timer);
			cutoff = result.expiresAtMs;
			timer = setTimeout(fence, cutoff - at);
			timer.unref();
			worker.setConnected(true);
			failures = 0;
			retryAt = 0;
			return true;
		} catch {
			fence();
			failures = Math.min(6, failures + 1);
			retryAt = time() + Math.min(30000, 1000 * 2 ** (failures - 1));
			return false;
		} finally {
			clearTimeout(deadline);
			controller = undefined;
		}
	}
	function admit(args: Parameters<Worker["receive"]>) {
		const state = status();
		if (
			!state.connected ||
			state.stopped ||
			args[1].version !== "v1" ||
			args[1].leaseUntil > cutoff
		)
			throw new FatalError("worker not admitted");
	}
	return {
		status,
		pulse,
		receive(...args: Parameters<Worker["receive"]>) {
			admit(args);
			return worker.receive(...args);
		},
		setWrites(enabled: boolean) {
			if (enabled && (!status().connected || stopped))
				throw new FatalError("worker offline");
			worker.setWrites(enabled);
		},
		publicationGuard(...args: Parameters<Worker["publicationGuard"]>) {
			admit(args);
			const guard = worker.publicationGuard(...args);
			return async () =>
				!stopped &&
				time() < cutoff &&
				(await guard()) &&
				!stopped &&
				time() < cutoff;
		},
		async stop() {
			stopped = true;
			controller?.abort();
			fence();
			await worker.drain();
		},
	};
}
