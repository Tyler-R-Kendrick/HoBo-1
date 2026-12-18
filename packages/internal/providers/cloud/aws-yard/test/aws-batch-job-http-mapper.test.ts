import { fileURLToPath } from "node:url";
import type { WebFunction } from "@alchemy.run/aws/Lambda";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import {
	awsBatchJobMappers,
	withAwsBatchJobs,
} from "../src/aws-batch-job-mapper.js";
import { awsHttpBindleMappers } from "../src/aws-http-mapper.js";
import type { AwsHttpEntrypoint } from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import { httpFixture } from "./http-fixture.js";

it("maps both Batch identities into the HTTP application environment", async () => {
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const selected = withAwsBatchJobs(definition, { worker: true });
	const source = defineAwsHttpSource({
		bindle: selected,
		applicationName: "web",
		environment: {},
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const mappers = awsHttpBindleMappers(
		httpFixture(source, fileURLToPath(import.meta.url)),
		awsBatchJobMappers<AwsHttpEntrypoint, unknown>({
			image: "public.ecr.aws/example/worker:1",
			executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
			maxvCpus: 4,
		}),
	);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(
			Effect.provideService(StackContext, testStack("Shop")),
			Effect.provideService(Stage, "test"),
			Effect.provideService(AlchemyContext, {
				dotAlchemy: "/tmp",
				dev: false,
				adopt: false,
			}),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const web = mapped.primary.web as WebFunction | undefined;
	if (!web?.Props.env) throw new Error("web mapping missing");
	expect(
		Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
	).toEqual(["worker"]);
	expect(
		Object.keys(
			Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0_DEFINITION),
		),
	).toEqual(["worker-definition"]);
});

it("composes the HTTP source with an attested HoBo job source", async () => {
	const { defineAwsBatchJobSource } = await import(
		"../src/aws-batch-job-source.js"
	);
	const { awsBoundBatchJobMappers } = await import(
		"../src/aws-batch-job-source-mapper.js"
	);
	const { alchemySourceFor } = await import(
		"@hobo/iac-alchemy/adapter-support"
	);
	const definition = bindle("shop", (b) => {
		const worker = b
			.job(() => async () => new Response("job"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web(() => () => new Response("web"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const selected = withAwsBatchJobs(definition, { worker: true });
	const jobSource = defineAwsBatchJobSource({
		bindle: selected,
		jobName: "worker",
	});
	const webSource = defineAwsHttpSource({
		bindle: selected,
		applicationName: "web",
		environment: {},
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const path = fileURLToPath(import.meta.url);
	const sourceFence = {
		sourceDigest: `sha256:${"a".repeat(64)}`,
		environmentDigest: `sha256:${"b".repeat(64)}`,
		proofRef: "host:test",
		verify: () => true,
	};
	const jobs = awsBoundBatchJobMappers<unknown>({
		image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
		executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
		maxvCpus: 4,
		source: jobSource,
		sourcePath: path,
		sourceFence,
		verifyImage: () => true,
	});
	const mappers = awsHttpBindleMappers(
		{
			source: webSource,
			main: path,
			authType: "IamAuth",
			maxEnvironments: 2,
			rateLimit: 100,
			sourceFence,
			verifySource: () => true,
		},
		jobs,
	);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(
			Effect.provideService(StackContext, testStack("Shop")),
			Effect.provideService(Stage, "test"),
			Effect.provideService(AlchemyContext, {
				dotAlchemy: "/tmp",
				dev: false,
				adopt: false,
			}),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const jobDefinition = mapped.resources.find(
		(resource) => resource.Type === "AWS.Batch.JobDefinition",
	);
	const web = mapped.primary.web as WebFunction | undefined;
	if (!jobDefinition || !web?.Props.env)
		throw new Error("mapped sources missing");
	expect(alchemySourceFor(jobDefinition)?.claim.sourceKind).toBe(
		"aws-batch-job",
	);
	expect(alchemySourceFor(web)?.claim.sourceKind).toBe("aws-web-function");
	expect(
		Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
	).toEqual(["worker"]);
	expect(
		Object.keys(
			Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0_DEFINITION),
		),
	).toEqual(["worker-definition"]);
});

it("maps two attested job sources to distinct HTTP queue and definition bindings", async () => {
	const { defineAwsBatchJobSource } = await import(
		"../src/aws-batch-job-source.js"
	);
	const { awsBoundBatchJobsMappers } = await import(
		"../src/aws-batch-job-source-mapper.js"
	);
	const { alchemySourceFor } = await import(
		"@hobo/iac-alchemy/adapter-support"
	);
	const definition = bindle("shop", (b) => {
		const first = b
			.job(() => async () => new Response("first"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		const second = b
			.job(() => async () => new Response("second"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			first,
			second,
			web: b
				.web(() => () => new Response("web"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(first, second),
		};
	});
	const selected = withAwsBatchJobs(definition, { first: true, second: true });
	const path = fileURLToPath(import.meta.url);
	const sourceFence = {
		sourceDigest: `sha256:${"a".repeat(64)}`,
		environmentDigest: `sha256:${"b".repeat(64)}`,
		proofRef: "host:test",
		verify: () => true,
	};
	const options = (jobName: "first" | "second") => ({
		image: `public.ecr.aws/example/${jobName}@sha256:${"c".repeat(64)}`,
		executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
		maxvCpus: 4,
		source: defineAwsBatchJobSource({ bindle: selected, jobName }),
		sourcePath: path,
		sourceFence,
		verifyImage: () => true,
	});
	const jobs = awsBoundBatchJobsMappers<unknown>([
		options("first"),
		options("second"),
	]);
	const webSource = defineAwsHttpSource({
		bindle: selected,
		applicationName: "web",
		environment: {},
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const mappers = awsHttpBindleMappers(
		{
			source: webSource,
			main: path,
			authType: "IamAuth",
			maxEnvironments: 2,
			rateLimit: 100,
			sourceFence,
			verifySource: () => true,
		},
		jobs,
	);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(
			Effect.provideService(StackContext, testStack("Shop")),
			Effect.provideService(Stage, "test"),
			Effect.provideService(AlchemyContext, {
				dotAlchemy: "/tmp",
				dev: false,
				adopt: false,
			}),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const web = mapped.primary.web as WebFunction | undefined;
	if (!web?.Props.env) throw new Error("web mapping missing");
	for (const [index, name] of ["first", "second"].entries()) {
		expect(
			Object.keys(
				Output.resolveUpstream(web.Props.env[`HOBO_RESOURCE_${index}`]),
			),
		).toEqual([name]);
		expect(
			Object.keys(
				Output.resolveUpstream(
					web.Props.env[`HOBO_RESOURCE_${index}_DEFINITION`],
				),
			),
		).toEqual([`${name}-definition`]);
		const jobDefinition = mapped.resources.find(
			(resource) => resource.FQN === `${name}-definition`,
		);
		if (!jobDefinition) throw new Error("job definition missing");
		expect(alchemySourceFor(jobDefinition)?.claim.applicationName).toBe(name);
	}
});
