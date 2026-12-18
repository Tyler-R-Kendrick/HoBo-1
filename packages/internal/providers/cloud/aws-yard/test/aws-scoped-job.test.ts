import { expect, it } from "vitest";
import { scopeAwsJob } from "../src/aws-scoped-job.js";

const request = {
	attemptId: "job_attempt_123456",
	payload: new Uint8Array([42]),
};
it("rejects after request scope closes and reports in-flight revocation as unknown", async () => {
	let live = true;
	let complete!: () => void;
	let dispatched!: () => void;
	const sent = new Promise<void>((resolve) => {
		dispatched = resolve;
	});
	const pending = new Promise<void>((resolve) => {
		complete = resolve;
	});
	let calls = 0;
	const scoped = scopeAwsJob(
		{
			submit: async () => {
				calls++;
				dispatched();
				await pending;
				return {
					status: "accepted",
					attemptId: request.attemptId,
					receipt: "job",
				};
			},
		},
		() => live,
	);
	const result = scoped.submit(request);
	await sent;
	live = false;
	complete();
	expect(await result).toEqual({
		status: "unknown",
		attemptId: request.attemptId,
	});
	expect(await scoped.submit(request)).toEqual({
		status: "rejected",
		code: "unauthorized",
	});
	expect(calls).toBe(1);
});
