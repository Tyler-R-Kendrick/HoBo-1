import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { describeAwsPrimitiveSupport } from "../src/aws.js";
import {
	awsBatchJobMappers,
	withAwsBatchJobs,
} from "../src/aws-batch-job-mapper.js";

const options = {
	image: "public.ecr.aws/example/worker:1",
	executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
	maxvCpus: 4,
};
const run = (program: Effect.Effect<AlchemyBindleMapping, never, never>) =>
	Effect.runPromise(
		program.pipe(Effect.provideService(StackContext, testStack("shop"))),
	);
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};

describe("AWS Batch job mapping", () => {
	it("maps an explicitly selected job to all three Alchemy resources", async () => {
		const definition = bindle("shop", (b) => ({
			worker: b
				.job()
				.with(sessionReplay({ enabled: false }))
				.allow("submit"),
		}));
		const selected = withAwsBatchJobs(definition, { worker: true });
		const result = await run(
			mapBindleToAlchemy(
				selected,
				awsBatchJobMappers(options),
				requirements,
			) as Effect.Effect<AlchemyBindleMapping, never, never>,
		);
		expect(result.primary.worker?.Type).toBe("AWS.Batch.JobQueue");
		expect(result.resources.map((resource) => resource.Type)).toEqual([
			"AWS.Batch.ComputeEnvironment",
			"AWS.Batch.JobQueue",
			"AWS.Batch.JobDefinition",
		]);
	});
	it("reports submission as partial support with no application binding", () => {
		expect(
			describeAwsPrimitiveSupport(
				[{ factory: "job", allowVerbs: ["submit"] }],
				awsBatchJobMappers(options),
			)[0],
		).toMatchObject({
			status: "partial",
			supportedOperations: ["submit"],
			bindsEntrypoint: false,
			resourceTypes: [
				"AWS.Batch.ComputeEnvironment",
				"AWS.Batch.JobQueue",
				"AWS.Batch.JobDefinition",
			],
		});
	});
	it("rejects unselected jobs and invalid provisioning options", () => {
		const definition = bindle("shop", (b) => ({
			worker: b
				.job()
				.with(sessionReplay({ enabled: false }))
				.allow("submit"),
		}));
		expect(() =>
			mapBindleToAlchemy(definition, awsBatchJobMappers(options), requirements),
		).toThrow();
		for (const bad of [
			{ ...options, maxvCpus: 0 },
			{ ...options, maxvCpus: Infinity },
			{ ...options, image: "" },
			{ ...options, executionRoleArn: "role" },
		])
			expect(() => awsBatchJobMappers(bad)).toThrow();
	});
	it("refuses a job whose session replay remains enabled", () => {
		const definition = bindle("shop", (b) => ({
			worker: b.job().allow("submit"),
		}));
		expect(() => withAwsBatchJobs(definition, { worker: true })).toThrow(
			"compatible job resource",
		);
	});
	it("refuses an application entrypoint rather than silently dropping it", () => {
		const definition = bindle("shop", (b) => ({
			worker: b
				.job(() => async () => new Response())
				.with(sessionReplay({ enabled: false }))
				.allow("submit"),
		}));
		const selected = withAwsBatchJobs(definition, { worker: true });
		expect(() =>
			mapBindleToAlchemy(selected, awsBatchJobMappers(options), requirements),
		).toThrow();
	});
});
