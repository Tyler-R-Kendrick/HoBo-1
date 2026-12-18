import type { JobPort } from "@hobo/core/job";
import type { JobWitHost } from "@hobo/runtime-core/job-wit-host";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createAwsBatchJobSubmitter } from "../src/aws-batch-job.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import { awsHttpBindings } from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import { localAwsLayer } from "./local-fixture.js";

const queueArn = "arn:aws:batch:us-east-1:000000000000:job-queue/jobs";
const definitionArn =
	"arn:aws:batch:us-east-1:000000000000:job-definition/worker:3";
const request = {
	attemptId: "job_attempt_123456",
	payload: new Uint8Array([0, 255]),
};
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
function submitter(fetch: typeof globalThis.fetch) {
	const layer = localAwsLayer(fetch);
	return createAwsBatchJobSubmitter({ grant, verify: () => true, layer });
}
const accepted = () =>
	Response.json({
		jobId: "12345678-abcd",
		jobName: `hobo-${request.attemptId}`,
	});
it("scopes a job component host to the declared resource and request", async () => {
	let retained: JobWitHost | undefined;
	let calls = 0;
	const port = submitter(async () => {
		calls++;
		return accepted();
	});
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web((context) => async () => {
					const bindings = awsHttpBindings(context);
					retained = bindings.jobWit("worker");
					expect(bindings.jobWit("worker")).toBe(retained);
					expect(() => bindings.jobWit("other")).toThrow(
						"job binding is unavailable",
					);
					return Response.json(await retained.submit(request));
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const app = defineAwsHttpSource({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		applicationName: "web",
		environment: {
			HOBO_RESOURCE_0: queueArn,
			HOBO_RESOURCE_0_DEFINITION: definitionArn,
		},
		resolveStores: () => ({ worker: port }),
		verifyBinding: () => true,
	});
	const response = await app.fetch(new Request("https://app.test"));
	expect(await response.json()).toEqual({
		tag: "accepted",
		val: { attemptId: request.attemptId, receipt: "12345678-abcd" },
	});
	expect(await retained?.submit(request)).toEqual({
		tag: "rejected",
		val: "unauthorized",
	});
	expect(calls).toBe(1);
});

it("reports an unknown component job when its request ends during dispatch", async () => {
	let finish!: (value: Response) => void;
	let started!: () => void;
	const dispatched = new Promise<void>((resolve) => {
		started = resolve;
	});
	const port = submitter(
		async () =>
			new Promise<Response>((resolve) => {
				finish = resolve;
				started();
			}),
	);
	let sent: ReturnType<JobWitHost["submit"]> | undefined;
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web((context) => async () => {
					sent = awsHttpBindings(context).jobWit("worker").submit(request);
					await dispatched;
					return new Response("ok");
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const app = defineAwsHttpSource({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		applicationName: "web",
		environment: {
			HOBO_RESOURCE_0: queueArn,
			HOBO_RESOURCE_0_DEFINITION: definitionArn,
		},
		resolveStores: () => ({ worker: port }),
		verifyBinding: () => true,
	});
	expect((await app.fetch(new Request("https://app.test"))).status).toBe(200);
	finish(accepted());
	expect(await sent).toEqual({ tag: "unknown", val: request.attemptId });
});
it("binds the genuine submitter only to the mapped queue and definition", async () => {
	let retained: JobPort | undefined;
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web((context) => async () => {
					retained = awsHttpBindings(context).job("worker");
					return Response.json(await retained.submit(request));
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const selected = withAwsBatchJobs(definition, { worker: true });
	let calls = 0;
	const port = submitter(async () => {
		calls++;
		return accepted();
	});
	const make = (
		queue: string,
		jobDefinition: string,
		store: JobPort = port,
		verifyBinding: () => boolean = () => true,
	) =>
		defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {
				HOBO_RESOURCE_0: queue,
				HOBO_RESOURCE_0_DEFINITION: jobDefinition,
			},
			resolveStores: () => ({ worker: store }),
			verifyBinding,
		});
	const response = await make(queueArn, definitionArn).fetch(
		new Request("https://app.test"),
	);
	expect(await response.json()).toEqual({
		status: "accepted",
		attemptId: request.attemptId,
		receipt: "12345678-abcd",
	});
	expect(await retained?.submit(request)).toEqual({
		status: "rejected",
		code: "unauthorized",
	});
	for (const [queue, definition] of [
		["arn:aws:batch:us-east-1:000000000000:job-queue/other", definitionArn],
		[queueArn, "arn:aws:batch:us-east-1:000000000000:job-definition/worker:4"],
		[queueArn, "arn:aws:batch:us-west-2:000000000000:job-definition/worker:3"],
	] as const)
		expect(
			(await make(queue, definition).fetch(new Request("https://app.test")))
				.status,
		).toBe(503);
	expect(
		(
			await make(queueArn, definitionArn, { ...port }).fetch(
				new Request("https://app.test"),
			)
		).status,
	).toBe(503);
	expect(
		(
			await make(queueArn, definitionArn, port, () => false).fetch(
				new Request("https://app.test"),
			)
		).status,
	).toBe(503);
	expect(calls).toBe(1);
});

it("keeps an in-flight job unknown if the mapped definition changes", async () => {
	let finish!: (value: Response) => void;
	let started!: () => void;
	const dispatched = new Promise<void>((resolve) => {
		started = resolve;
	});
	const port = submitter(
		async () =>
			new Promise<Response>((resolve) => {
				finish = resolve;
				started();
			}),
	);
	let sent: ReturnType<JobPort["submit"]> | undefined;
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web((context) => async () => {
					sent = awsHttpBindings(context).job("worker").submit(request);
					await sent;
					return new Response("ok");
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const environment = {
		HOBO_RESOURCE_0: queueArn,
		HOBO_RESOURCE_0_DEFINITION: definitionArn,
	};
	const source = defineAwsHttpSource({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		applicationName: "web",
		environment,
		resolveStores: () => ({ worker: port }),
		verifyBinding: () => true,
	});
	const incoming = source.fetch(new Request("https://app.test"));
	await dispatched;
	environment.HOBO_RESOURCE_0_DEFINITION =
		"arn:aws:batch:us-east-1:000000000000:job-definition/worker:4";
	finish(accepted());
	expect(await sent).toEqual({
		status: "unknown",
		attemptId: request.attemptId,
	});
	expect((await incoming).status).toBe(503);
});

it("rejects a response when the job definition changes after final authorization", async () => {
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web(() => async () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const environment = {
		HOBO_RESOURCE_0: queueArn,
		HOBO_RESOURCE_0_DEFINITION: definitionArn,
	};
	let authorizations = 0;
	const source = defineAwsHttpSource({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		applicationName: "web",
		environment,
		resolveStores: () => ({ worker: submitter(async () => accepted()) }),
		verifyBinding: () => {
			if (++authorizations === 4)
				queueMicrotask(() => {
					environment.HOBO_RESOURCE_0_DEFINITION =
						"arn:aws:batch:us-east-1:000000000000:job-definition/worker:4";
				});
			return true;
		},
	});
	expect((await source.fetch(new Request("https://app.test"))).status).toBe(
		503,
	);
	expect(authorizations).toBe(4);
});
