import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { JobSubmitRequestRecordSchema } from "../src/_generated/job_submission_pb.js";
import {
	JOB_MAX_PAYLOAD_BYTES,
	JOB_SUBMISSION_CONTRACT,
	parseJobSubmitRequest,
} from "../src/ports/job.js";

const attemptId = "job_attempt_123456";

describe("job submission requests", () => {
	it("uses the current core protobuf namespace", () => {
		expect(create(JobSubmitRequestRecordSchema).$typeName).toBe(
			"hobo.core.JobSubmitRequestRecord",
		);
	});
	it("captures the payload before the caller can mutate it", () => {
		const payload = new Uint8Array([0, 127, 255]);
		const request = parseJobSubmitRequest({ attemptId, payload });
		payload[0] = 9;
		expect(JOB_SUBMISSION_CONTRACT).toBe("hobo.job-submission/v1");
		expect(request.attemptId).toBe(attemptId);
		expect([...request.payload]).toEqual([0, 127, 255]);
		expect(Object.isFrozen(request)).toBe(true);
	});

	it("accepts the inclusive bound and rejects oversized payloads", () => {
		expect(
			parseJobSubmitRequest({
				attemptId,
				payload: new Uint8Array(JOB_MAX_PAYLOAD_BYTES),
			}).payload,
		).toHaveLength(JOB_MAX_PAYLOAD_BYTES);
		expect(() =>
			parseJobSubmitRequest({
				attemptId,
				payload: new Uint8Array(JOB_MAX_PAYLOAD_BYTES + 1),
			}),
		).toThrow("job.invalid_request");
	});

	it("rejects malformed identities, extra fields, accessors, proxies and shared buffers", () => {
		for (const value of [
			{ attemptId: "short", payload: new Uint8Array() },
			{ attemptId: "abcdefghijklmnop\n", payload: new Uint8Array() },
			{ attemptId, payload: new Uint8Array(), extra: true },
			{ attemptId, payload: new Uint8Array(new SharedArrayBuffer(1)) },
			new Proxy({ attemptId, payload: new Uint8Array() }, {}),
			Object.defineProperty({ attemptId }, "payload", {
				enumerable: true,
				get() {
					throw new Error("invoked");
				},
			}),
		])
			expect(() => parseJobSubmitRequest(value)).toThrow("job.invalid_request");
	});

	it("rejects detached buffers", () => {
		const payload = new Uint8Array([1]);
		structuredClone(payload.buffer, { transfer: [payload.buffer] });
		expect(() => parseJobSubmitRequest({ attemptId, payload })).toThrow(
			"job.invalid_request",
		);
	});
});
