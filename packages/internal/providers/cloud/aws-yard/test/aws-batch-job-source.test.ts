import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import {
	awsJobBindings,
	defineAwsBatchJobSource,
	inspectAwsBatchJobSource,
} from "../src/aws-batch-job-source.js";
import { createAwsDynamoKvStore } from "../src/aws-kv.js";
import { withAwsDynamoKv } from "../src/aws-kv-mapper.js";

function sourceFor(
	handler: (request: Request) => Response | Promise<Response>,
) {
	const definition = bindle("shop", (b) => ({
		worker: b
			.job(() => handler)
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	return defineAwsBatchJobSource({
		bindle: withAwsBatchJobs(definition, { worker: true }),
		jobName: "worker",
	});
}
const env = {
	HOBO_JOB_ATTEMPT_ID: "job_attempt_123456",
	HOBO_JOB_PAYLOAD_BASE64: "AP8H",
};
it("runs the bound job once with exact bytes and the submission identity", async () => {
	let observed: number[] = [];
	let attempt = "";
	const source = sourceFor(async (request) => {
		observed = [...new Uint8Array(await request.arrayBuffer())];
		attempt = request.headers.get("hobo-job-attempt") ?? "";
		return new Response(null, { status: 204 });
	});
	expect(inspectAwsBatchJobSource(source)?.applicationName).toBe("worker");
	expect(inspectAwsBatchJobSource({ ...source })).toBeUndefined();
	await source.run(env);
	expect(observed).toEqual([0, 255, 7]);
	expect(attempt).toBe(env.HOBO_JOB_ATTEMPT_ID);
	await expect(source.run(env)).rejects.toThrow("already_started");
});
it("rejects invalid input before invoking the job", async () => {
	let calls = 0;
	const source = sourceFor(() => {
		calls++;
		return new Response("ok");
	});
	for (const bad of [
		{ ...env, HOBO_JOB_ATTEMPT_ID: "short" },
		{ ...env, HOBO_JOB_PAYLOAD_BASE64: "AP8H!" },
		{ ...env, HOBO_JOB_PAYLOAD_BASE64: "AAAA".repeat(1400) },
		{ ...env, HOBO_JOB_PAYLOAD_BASE64: "AB==" },
	])
		await expect(source.run(bad)).rejects.toThrow();
	expect(calls).toBe(0);
	await source.run(env);
	expect(calls).toBe(1);
});
it("reports a failed handler rather than declaring completion", async () => {
	const source = sourceFor(() => new Response(null, { status: 500 }));
	await expect(source.run(env)).rejects.toThrow("job_failed");
});

it("resolves job dependencies only when their identities and grants match", async () => {
	const layer = Layer.mergeAll(
		Endpoint.of("http://localhost:4566"),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		FetchHttpClient.layer,
		Layer.succeed(FetchHttpClient.Fetch, () =>
			Promise.resolve(
				Response.json({ Item: { pk: { S: "key" }, value: { B: "AQI=" } } }),
			),
		),
	);
	const store = createAwsDynamoKvStore({
		grant: {
			tableName: "sessions",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
			allow: ["get"],
		},
		verify: () => true,
		layer,
	});
	let observed: number[] = [];
	const definition = bindle("shop", (b) => {
		const sessions = b.kv().allow("get");
		const worker = b
			.job((context) => async () => {
				observed = [
					...((await awsJobBindings(context).kv("sessions").get("key")) ?? []),
				];
				return new Response(null, { status: 204 });
			})
			.with(sessionReplay({ enabled: false }))
			.allow("submit")
			.dependsOn(sessions);
		return { sessions, worker };
	});
	const selected = withAwsBatchJobs(
		withAwsDynamoKv(definition, { sessions: true }),
		{ worker: true },
	);
	expect(() =>
		defineAwsBatchJobSource({ bindle: selected, jobName: "worker" }),
	).toThrow("dependencies_unsupported");
	const make = (verifyBinding: () => boolean) =>
		defineAwsBatchJobSource({
			bindle: selected,
			jobName: "worker",
			resolveStores: () => ({ sessions: store }),
			verifyBinding,
		});
	const environment = {
		...env,
		HOBO_RESOURCE_0: "arn:aws:dynamodb:us-east-1:000000000000:table/sessions",
	};
	await make(() => true).run(environment);
	expect(observed).toEqual([1, 2]);
	observed = [];
	await expect(
		make(() => true).run({
			...environment,
			HOBO_RESOURCE_0: "arn:aws:dynamodb:us-east-1:000000000000:table/other",
		}),
	).rejects.toThrow("job_failed");
	await expect(make(() => false).run(environment)).rejects.toThrow(
		"job_failed",
	);
	expect(observed).toEqual([]);
});

it("fails a job when a dependency identity changes during a read", async () => {
	let dispatched!: () => void;
	let finish!: (response: Response) => void;
	const started = new Promise<void>((resolve) => {
		dispatched = resolve;
	});
	const layer = Layer.mergeAll(
		Endpoint.of("http://localhost:4566"),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		FetchHttpClient.layer,
		Layer.succeed(
			FetchHttpClient.Fetch,
			() =>
				new Promise<Response>((resolve) => {
					finish = resolve;
					dispatched();
				}),
		),
	);
	const store = createAwsDynamoKvStore({
		grant: {
			tableName: "sessions",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
			allow: ["get"],
		},
		verify: () => true,
		layer,
	});
	const definition = bindle("shop", (b) => {
		const sessions = b.kv().allow("get");
		return {
			sessions,
			worker: b
				.job((context) => async () => {
					await awsJobBindings(context).kv("sessions").get("key");
					return new Response(null, { status: 204 });
				})
				.with(sessionReplay({ enabled: false }))
				.allow("submit")
				.dependsOn(sessions),
		};
	});
	const source = defineAwsBatchJobSource({
		bindle: withAwsBatchJobs(withAwsDynamoKv(definition, { sessions: true }), {
			worker: true,
		}),
		jobName: "worker",
		resolveStores: () => ({ sessions: store }),
		verifyBinding: () => true,
	});
	const environment = {
		...env,
		HOBO_RESOURCE_0: "arn:aws:dynamodb:us-east-1:000000000000:table/sessions",
	};
	const run = source.run(environment);
	await started;
	environment.HOBO_RESOURCE_0 =
		"arn:aws:dynamodb:us-east-1:000000000000:table/other";
	finish(Response.json({ Item: { pk: { S: "key" }, value: { B: "AQI=" } } }));
	await expect(run).rejects.toThrow("job_failed");
});
