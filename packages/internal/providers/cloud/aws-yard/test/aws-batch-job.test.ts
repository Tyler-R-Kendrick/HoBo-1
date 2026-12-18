import { describe, expect, it, vi } from "vitest";
import {
	createAwsBatchJobSubmitter,
	inspectAwsBatchJobSubmitter,
} from "../src/aws-batch-job.js";
import { localAwsLayer } from "./local-fixture.js";

const grant = {
	queueName: "jobs",
	definitionName: "worker",
	definitionRevision: "3",
	accountId: "000000000000",
	partition: "aws",
	region: "us-east-1",
	resourceEpoch: `sha256:${"a".repeat(64)}`,
	grantEpoch: `sha256:${"b".repeat(64)}`,
};
const request = {
	attemptId: "_abcdefghijklmnop",
	payload: new Uint8Array([0, 127, 255]),
};
const accepted = () =>
	Response.json({
		jobId: "ed01a9e1-3456-7890-abcd-123456789012",
		jobName: `hobo-${request.attemptId}`,
	});
function fixture(
	fetch: typeof globalThis.fetch,
	verify: () => boolean = () => true,
) {
	const layer = localAwsLayer(fetch);
	return createAwsBatchJobSubmitter({ grant, verify, layer });
}

describe("AWS Batch job submissions", () => {
	it("captures the exact grant and submits its revision-qualified definition and payload", async () => {
		let body = "";
		const submitter = fixture(async (_url, init) => {
			body = String(init?.body);
			return accepted();
		});
		expect(inspectAwsBatchJobSubmitter(submitter)).toEqual(grant);
		expect(inspectAwsBatchJobSubmitter({ ...submitter })).toBeUndefined();
		expect(await submitter.submit(request)).toEqual({
			status: "accepted",
			attemptId: request.attemptId,
			receipt: "ed01a9e1-3456-7890-abcd-123456789012",
		});
		expect(JSON.parse(body)).toMatchObject({
			jobName: `hobo-${request.attemptId}`,
			jobQueue: "arn:aws:batch:us-east-1:000000000000:job-queue/jobs",
			jobDefinition:
				"arn:aws:batch:us-east-1:000000000000:job-definition/worker:3",
			containerOverrides: {
				environment: [
					{ name: "HOBO_JOB_PAYLOAD_BASE64", value: "AH//" },
					{ name: "HOBO_JOB_ATTEMPT_ID", value: request.attemptId },
				],
			},
		});
	});
	it("rejects malformed requests and revoked grants before dispatch", async () => {
		let calls = 0;
		const submitter = fixture(
			async () => {
				calls++;
				return accepted();
			},
			() => false,
		);
		expect(await submitter.submit({ ...request, attemptId: "short" })).toEqual({
			status: "rejected",
			code: "invalid-argument",
		});
		expect(await submitter.submit(request)).toEqual({
			status: "rejected",
			code: "unauthorized",
		});
		expect(calls).toBe(0);
	});
	it("reports unknown without retry when the provider fails or authority is withdrawn in flight", async () => {
		let calls = 0;
		const failed = fixture(async () => {
			calls++;
			return Response.json({ message: "failed" }, { status: 500 });
		});
		expect(await failed.submit(request)).toEqual({
			status: "unknown",
			attemptId: request.attemptId,
		});
		expect(calls).toBe(1);
		let authorized = true;
		const revoked = fixture(
			async () => {
				authorized = false;
				return accepted();
			},
			() => authorized,
		);
		expect(await revoked.submit(request)).toEqual({
			status: "unknown",
			attemptId: request.attemptId,
		});
	});
	it("rejects excess work before dispatch while prior calls remain in flight", async () => {
		let calls = 0;
		let release!: () => void;
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		const submitter = fixture(async () => {
			calls++;
			await pending;
			return accepted();
		});
		const submissions = Array.from({ length: 32 }, () =>
			submitter.submit(request),
		);
		await vi.waitFor(() => expect(calls).toBe(32));
		expect(await submitter.submit(request)).toEqual({
			status: "rejected",
			code: "capacity",
		});
		expect(calls).toBe(32);
		release();
		expect(
			(await Promise.all(submissions)).every(
				(result) => result.status === "accepted",
			),
		).toBe(true);
	});
	it("does not report acceptance without a valid provider receipt", async () => {
		const submitter = fixture(async () =>
			Response.json({ jobId: "", jobName: `hobo-${request.attemptId}` }),
		);
		expect(await submitter.submit(request)).toEqual({
			status: "unknown",
			attemptId: request.attemptId,
		});
	});
});
