import { types } from "node:util";
import type {
	JobAcceptedRecord,
	JobRejectedRecord,
	JobSubmissionRecord,
	JobSubmitRequestRecord,
	JobUnknownRecord,
} from "../_generated/job_submission_pb.js";

export const JOB_SUBMISSION_CONTRACT = "hobo.job-submission/v1";
export const JOB_MAX_PAYLOAD_BYTES = 4096;
export type JobSubmitRequest = Readonly<
	Pick<JobSubmitRequestRecord, "attemptId" | "payload">
>;
type Outcome = JobSubmissionRecord["outcome"];
type OutcomeCase<Name extends string> = Extract<
	Outcome,
	{ case: Name }
>["case"];
export type JobSubmitOutcome =
	| Readonly<
			{ status: OutcomeCase<"accepted"> } & Pick<
				JobAcceptedRecord,
				"attemptId" | "receipt"
			>
	  >
	| Readonly<
			{ status: OutcomeCase<"rejected"> } & {
				code: JobRejectedRecord["code"] &
					("invalid-argument" | "unauthorized" | "capacity" | "unavailable");
			}
	  >
	| Readonly<
			{ status: OutcomeCase<"unknown"> } & Pick<JobUnknownRecord, "attemptId">
	  >;
export interface JobPort {
	submit(input: JobSubmitRequest): Promise<JobSubmitOutcome>;
}

const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const own = Object.hasOwn;
const ownKeys = Reflect.ownKeys;
const getPrototype = Object.getPrototypeOf;
const typedArrayPrototype = getPrototype(Uint8Array.prototype);
const byteLength = descriptor(typedArrayPrototype, "byteLength")?.get;
const buffer = descriptor(typedArrayPrototype, "buffer")?.get;
const copy = Uint8Array.prototype.set;
const exec = RegExp.prototype.exec;
const attemptPattern = /^[A-Za-z0-9_-]{16,64}$/u;
const objectPrototype = Object.prototype;
const freeze = Object.freeze;

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
export function parseJobSubmitRequest(value: unknown): JobSubmitRequest {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value) ||
		(getPrototype(value) !== objectPrototype && getPrototype(value) !== null) ||
		ownKeys(value).length !== 2
	)
		throw new TypeError("job.invalid_request");
	const attempt = descriptor(value, "attemptId");
	const body = descriptor(value, "payload");
	if (
		!attempt?.enumerable ||
		!own(attempt, "value") ||
		typeof attempt.value !== "string" ||
		apply(exec, attemptPattern, [attempt.value])?.[0] !== attempt.value ||
		!body?.enumerable ||
		!own(body, "value") ||
		!types.isUint8Array(body.value) ||
		types.isProxy(body.value) ||
		!byteLength ||
		!buffer
	)
		throw new TypeError("job.invalid_request");
	try {
		const size: number = apply(byteLength, body.value, []);
		const underlying: ArrayBuffer | SharedArrayBuffer = apply(
			buffer,
			body.value,
			[],
		);
		if (size > JOB_MAX_PAYLOAD_BYTES || types.isSharedArrayBuffer(underlying))
			throw new TypeError("job.invalid_request");
		const payload = new Uint8Array(size);
		apply(copy, payload, [body.value]);
		return freeze({ attemptId: attempt.value, payload });
	} catch {
		throw new TypeError("job.invalid_request");
	}
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
