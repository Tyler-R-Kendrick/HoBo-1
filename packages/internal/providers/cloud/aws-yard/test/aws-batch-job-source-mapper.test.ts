import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { alchemySourceFor } from "@hobo/iac-alchemy/adapter-support";
import * as Output from "alchemy/Output";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import { defineAwsBatchJobSource } from "../src/aws-batch-job-source.js";
import {
	awsBatchJobSourceRequirement,
	awsBoundBatchJobMappers,
	awsBoundBatchJobsMappers,
} from "../src/aws-batch-job-source-mapper.js";
import type { AwsHttpEntrypoint } from "../src/aws-http-runtime.js";
import {
	awsDynamoKvBindleMappers,
	withAwsDynamoKv,
} from "../src/aws-kv-mapper.js";

function fixture() {
	const definition = bindle("shop", (b) => ({
		worker: b
			.job(() => async () => new Response("ok"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	const selected = withAwsBatchJobs(definition, { worker: true });
	const source = defineAwsBatchJobSource({
		bindle: selected,
		jobName: "worker",
	});
	let trusted = true;
	const path = realpathSync(fileURLToPath(import.meta.url));
	const options = {
		image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
		executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
		maxvCpus: 4,
		source,
		sourcePath: path,
		sourceFence: {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:test",
			verify: () => trusted,
		},
		verifyImage: () => trusted,
	};
	return {
		selected,
		source,
		options,
		revoke: () => {
			trusted = false;
		},
	};
}
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
it("binds the exact entrypoint to an attested immutable image and revalidates it", async () => {
	const f = fixture();
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			f.selected,
			awsBoundBatchJobMappers(f.options),
			requirements,
		).pipe(
			Effect.provideService(StackContext, testStack("shop")),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const definition = mapped.resources.find(
		(item) => item.Type === "AWS.Batch.JobDefinition",
	);
	if (!definition) throw new Error("job definition missing");
	const source = alchemySourceFor(definition);
	expect(source?.claim).toMatchObject(
		awsBatchJobSourceRequirement("shop", "worker", f.options.sourcePath),
	);
	expect(source?.verify(source.claim)).toBe(true);
	f.revoke();
	expect(source?.verify(source.claim)).toBe(false);
});
it("rejects changed source identity, unattested images, and mutable tags", () => {
	const f = fixture();
	const other = bindle("shop", (b) => ({
		worker: b
			.job(() => async () => new Response("different"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	expect(() =>
		mapBindleToAlchemy(
			withAwsBatchJobs(other, { worker: true }),
			awsBoundBatchJobMappers(f.options),
			requirements,
		),
	).toThrow("SOURCE_FENCE_UNVERIFIED");
	expect(() =>
		awsBoundBatchJobMappers({ ...f.options, image: "example/worker:latest" }),
	).toThrow("immutable image");
	expect(() =>
		awsBoundBatchJobMappers({ ...f.options, verifyImage: () => false }),
	).toThrow("SOURCE_FENCE_UNVERIFIED");
	let authorized = true;
	expect(() =>
		awsBoundBatchJobMappers({
			...f.options,
			sourceFence: { ...f.options.sourceFence, verify: () => authorized },
			verifyImage: () => {
				authorized = false;
				return true;
			},
		}),
	).toThrow("SOURCE_FENCE_UNVERIFIED");
});

it("binds multiple exact job sources and rejects missing or duplicate sources", async () => {
	const definition = bindle("shop", (b) => ({
		first: b
			.job(() => async () => new Response("first"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
		second: b
			.job(() => async () => new Response("second"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	const selected = withAwsBatchJobs(definition, { first: true, second: true });
	const path = realpathSync(fileURLToPath(import.meta.url));
	let secondTrusted = true;
	const option = (jobName: "first" | "second") => ({
		image: `public.ecr.aws/example/${jobName}@sha256:${"c".repeat(64)}`,
		executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
		maxvCpus: 4,
		source: defineAwsBatchJobSource({ bindle: selected, jobName }),
		sourcePath: path,
		sourceFence: {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:test",
			verify: () => jobName === "first" || secondTrusted,
		},
		verifyImage: () => true,
	});
	const first = option("first");
	const second = option("second");
	const mapping = await Effect.runPromise(
		mapBindleToAlchemy(
			selected,
			awsBoundBatchJobsMappers([first, second]),
			requirements,
		).pipe(
			Effect.provideService(StackContext, testStack("shop")),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const definitions = mapping.resources.filter(
		(item) => item.Type === "AWS.Batch.JobDefinition",
	);
	expect(definitions).toHaveLength(2);
	expect(
		definitions.map((item) => alchemySourceFor(item)?.claim.applicationName),
	).toEqual(["first", "second"]);
	expect(
		definitions.map((item) => (item.Props as { image?: string }).image),
	).toEqual([first.image, second.image]);
	const [firstDefinition, secondDefinition] = definitions;
	if (!firstDefinition || !secondDefinition)
		throw new Error("job definitions missing");
	const firstClaim = alchemySourceFor(firstDefinition);
	const secondClaim = alchemySourceFor(secondDefinition);
	if (!firstClaim || !secondClaim) throw new Error("job claims missing");
	secondTrusted = false;
	expect(firstClaim.verify(firstClaim.claim)).toBe(true);
	expect(secondClaim.verify(secondClaim.claim)).toBe(false);
	secondTrusted = true;
	expect(() => awsBoundBatchJobsMappers([first, first])).toThrow("unique");
	const sparse: (typeof first)[] = [];
	sparse.length = 1;
	expect(() => awsBoundBatchJobsMappers(sparse)).toThrow("own data");
	expect(() =>
		mapBindleToAlchemy(
			selected,
			awsBoundBatchJobsMappers([first]),
			requirements,
		),
	).toThrow("Every Batch job");
	expect(() => awsBoundBatchJobsMappers([])).toThrow("between one and 32");
});

it("maps a job dependency into the attested Batch definition", async () => {
	const definition = bindle("shop", (b) => {
		const sessions = b.kv().allow("get");
		return {
			sessions,
			worker: b
				.job(() => async () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.allow("submit")
				.dependsOn(sessions),
		};
	});
	const selected = withAwsBatchJobs(
		withAwsDynamoKv(definition, { sessions: true }),
		{ worker: true },
	);
	const source = defineAwsBatchJobSource({
		bindle: selected,
		jobName: "worker",
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const path = realpathSync(fileURLToPath(import.meta.url));
	const options = {
		image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
		executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
		jobRoleArn: "arn:aws:iam::000000000000:role/job-access",
		maxvCpus: 4,
		source,
		sourcePath: path,
		sourceFence: {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:test",
			verify: () => true,
		},
		verifyImage: () => true,
	};
	const { jobRoleArn, ...withoutRole } = options;
	expect(() => awsBoundBatchJobMappers(withoutRole)).toThrow(
		"ENTRYPOINT_UNSUPPORTED",
	);
	expect(() =>
		awsBoundBatchJobMappers({
			...options,
			jobRoleArn: "arn:aws:iam::999999999999:role/other",
		}),
	).toThrow("ENTRYPOINT_UNSUPPORTED");
	const jobs = awsBoundBatchJobMappers(options);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			selected,
			{
				...awsDynamoKvBindleMappers<
					AwsHttpEntrypoint,
					typeof selected.requirements
				>(),
				job: jobs.job,
			},
			requirements,
		).pipe(
			Effect.provideService(StackContext, testStack("shop")),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const jobDefinition = mapped.resources.find(
		(resource) => resource.Type === "AWS.Batch.JobDefinition",
	);
	const sessions = mapped.primary.sessions;
	if (!jobDefinition || !sessions) throw new Error("mapped resources missing");
	const environment = (
		jobDefinition.Props as { environment: { HOBO_RESOURCE_0: unknown } }
	).environment;
	expect(Output.resolveUpstream(environment.HOBO_RESOURCE_0)).toEqual({
		sessions,
	});
	expect((jobDefinition.Props as { jobRoleArn?: string }).jobRoleArn).toBe(
		jobRoleArn,
	);
	expect(alchemySourceFor(jobDefinition)?.claim.applicationName).toBe("worker");
});
