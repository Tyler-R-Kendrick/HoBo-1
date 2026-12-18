import { createHash } from "node:crypto";
import {
	type JobPort,
	type JobSubmitOutcome,
	type JobSubmitRequest,
	parseJobSubmitRequest,
} from "@hobo/core/job";
import { createTimedOperationBoundary } from "@hobo/runtime-core/timed-operation-boundary";
import { isRivetJobBinding, type RivetJobBinding } from "./job-actor.js";
import { synchronousResult } from "./synchronous-result.js";

export interface RivetJobTransport {
	readonly submit: (input: JobSubmitRequest) => Promise<JobSubmitOutcome>;
}
export interface RivetJobClientOptions {
	readonly binding: RivetJobBinding;
	readonly transport: RivetJobTransport;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verify: (
		claim: Readonly<{
			binding: RivetJobBinding;
			transport: RivetJobTransport;
			attemptId: string;
			phase: "dispatch" | "disclose";
		}>,
	) => boolean;
}
export function createRivetJobClient(options: RivetJobClientOptions): JobPort {
	const { binding, transport, maxInFlight, timeoutMs, verify } = options;
	const send = transport.submit;
	const invoke = send.bind(transport);
	if (
		!isRivetJobBinding(binding) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	)
		throw new TypeError("rivet_job.invalid_client_options");
	const boundary = createTimedOperationBoundary(maxInFlight, timeoutMs);
	const allowed = (attemptId: string, phase: "dispatch" | "disclose") => {
		try {
			return (
				isRivetJobBinding(binding) &&
				transport.submit === send &&
				synchronousResult(verify({ binding, transport, attemptId, phase })) ===
					true
			);
		} catch {
			return false;
		}
	};
	const unknown = (attemptId: string): JobSubmitOutcome => ({
		status: "unknown",
		attemptId,
	});
	return Object.freeze({
		async submit(value: JobSubmitRequest): Promise<JobSubmitOutcome> {
			let input: ReturnType<typeof parseJobSubmitRequest>;
			try {
				input = parseJobSubmitRequest(value);
			} catch {
				return { status: "rejected", code: "invalid-argument" };
			}
			if (!allowed(input.attemptId, "dispatch"))
				return { status: "rejected", code: "unauthorized" };
			const hash = createHash("sha256").update(input.payload).digest("hex");
			return boundary.run<JobSubmitOutcome>(
				{ status: "rejected", code: "capacity" },
				unknown(input.attemptId),
				() => {
					if (!allowed(input.attemptId, "dispatch"))
						return Promise.resolve({
							status: "rejected",
							code: "unauthorized",
						});
					return invoke(input).then(
						(result): JobSubmitOutcome => {
							try {
								if (
									!allowed(input.attemptId, "disclose") ||
									hash !==
										createHash("sha256").update(input.payload).digest("hex")
								)
									return unknown(input.attemptId);
								if (
									result.status === "rejected" &&
									[
										"invalid-argument",
										"unauthorized",
										"capacity",
										"unavailable",
									].includes(result.code)
								)
									return { status: "rejected", code: result.code };
								if (
									result.status !== "accepted" ||
									result.attemptId !== input.attemptId ||
									!/^[A-Za-z0-9-]{1,128}$/u.test(result.receipt)
								)
									return unknown(input.attemptId);
								return {
									status: "accepted",
									attemptId: input.attemptId,
									receipt: result.receipt,
								};
							} catch {
								return unknown(input.attemptId);
							}
						},
						() => unknown(input.attemptId),
					);
				},
			);
		},
	});
}
