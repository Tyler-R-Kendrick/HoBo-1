/* oxlint-disable anti-slop/no-runtime-typeof */
import { createHash } from "node:crypto";
import { type JobPort, parseJobSubmitRequest } from "@hobo/core/job";
import {
	JOB_WIT_ALIAS,
	JOB_WIT_INTERFACE,
	type JobAsyncComponent,
	type JobWitHost,
} from "@hobo/runtime-wit/host/job";
import type * as Wit from "@hobo/runtime-wit/job";
import {
	type AsyncComponentLifecycle,
	type AsyncComponentStart,
	registerAsyncComponentHost,
	revokeAsyncComponentHost,
	startAsyncComponent,
} from "./bindle-async-component.js";
import { synchronousResult } from "./synchronous-result.js";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";

export {
	JOB_WIT_ALIAS,
	JOB_WIT_INTERFACE,
	type JobAsyncComponent,
	type JobAsyncImports,
	type JobWitHost,
} from "@hobo/runtime-wit/host/job";

export function instantiateJobAsync<T>(
	host: JobWitHost,
	options: {
		readonly component: JobAsyncComponent<T>;
		readonly verify: (
			component: JobAsyncComponent<T>,
			host: JobWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	return startAsyncComponent(host, options, {
		interfaceName: JOB_WIT_INTERFACE,
		alias: JOB_WIT_ALIAS,
		errorPrefix: "job",
	});
}

export function createJobWitHost(
	port: JobPort,
	options: Readonly<{
		maxInFlight: number;
		timeoutMs: number;
		verify: (attemptId: string) => boolean;
	}>,
): JobWitHost {
	const { maxInFlight, timeoutMs, verify } = options;
	const submit = port.submit;
	const invoke = submit.bind(port);
	if (
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	)
		throw new RangeError("invalid job host limits");
	const boundary = createTimedOperationBoundary(maxInFlight, timeoutMs);
	let revoked = false;
	let quarantined = false;
	const lifecycle: AsyncComponentLifecycle = {
		available: () => !revoked && !quarantined,
		occupied: boundary.occupied,
		fail: () => {
			revoked = true;
		},
		starting: false,
		unresolved: false,
		deadline: 0,
	};
	const permitted = (id: string) => {
		try {
			if (
				revoked ||
				quarantined ||
				(lifecycle.starting && performance.now() >= lifecycle.deadline) ||
				port.submit !== submit
			)
				return false;
			const decision: unknown = synchronousResult(verify(id));
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			)
				quarantined = true;
			return decision === true && port.submit === submit;
		} catch {
			return false;
		}
	};
	const unknown = (id: string): Wit.SubmitOutcome => ({
		tag: "unknown",
		val: id,
	});
	const host: JobWitHost = Object.freeze({
		async submit(request: Wit.SubmitRequest): Promise<Wit.SubmitOutcome> {
			let input: ReturnType<typeof parseJobSubmitRequest>;
			try {
				input = parseJobSubmitRequest(request);
			} catch {
				return { tag: "rejected", val: "invalid-argument" };
			}
			const id = input.attemptId;
			if (!permitted(id)) return { tag: "rejected", val: "unauthorized" };
			const digest = createHash("sha256").update(input.payload).digest("hex");
			return boundary.run<Wit.SubmitOutcome>(
				{ tag: "rejected", val: "capacity" },
				unknown(id),
				() => {
					if (!permitted(id))
						return Promise.resolve({ tag: "rejected", val: "unauthorized" });
					return Promise.resolve(invoke(input)).then(
						(outcome): Wit.SubmitOutcome => {
							try {
								if (
									!permitted(id) ||
									createHash("sha256").update(input.payload).digest("hex") !==
										digest
								)
									return unknown(id);
								if (
									outcome.status === "rejected" &&
									[
										"invalid-argument",
										"unauthorized",
										"capacity",
										"unavailable",
									].includes(outcome.code)
								)
									return { tag: "rejected", val: outcome.code };
								if (
									outcome.status !== "accepted" ||
									outcome.attemptId !== id ||
									typeof outcome.receipt !== "string" ||
									outcome.receipt.length < 1 ||
									outcome.receipt.length > 256
								)
									return unknown(id);
								encodeURIComponent(outcome.receipt);
								return {
									tag: "accepted",
									val: { attemptId: id, receipt: outcome.receipt },
								};
							} catch {
								return unknown(id);
							}
						},
						() => unknown(id),
					);
				},
			);
		},
		revoke() {
			revoked = true;
			revokeAsyncComponentHost(host);
		},
	});
	registerAsyncComponentHost(host, lifecycle, "job");
	return host;
}
/* oxlint-enable anti-slop/no-runtime-typeof */
