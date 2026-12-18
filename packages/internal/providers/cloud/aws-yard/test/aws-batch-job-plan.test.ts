import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ComputeEnvironment,
	JobDefinition,
	JobQueue,
} from "@alchemy.run/aws/Batch";
import { Table } from "@alchemy.run/aws/DynamoDB";
import { Providers } from "@alchemy.run/aws/Providers";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import {
	makeScenario,
	perUnitCharge,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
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
import { testStateOwnership } from "./route-fixture.js";

function stub<R extends ResourceLike>(resource: ResourceClass<R>) {
	return Provider.succeed(resource, {
		reconcile: () => Effect.die(new Error("unexpected provider effect")),
		delete: () => Effect.void,
	});
}

type JobName = "worker" | "reporter";

it("includes all mapped Batch resources in financial assessment and rejects missing pricing", async () => {
	await assertFinancialCoverage(["worker"]);
});

it("includes every job and dependency in financial assessment and rejects missing pricing", async () => {
	await assertFinancialCoverage(["worker", "reporter"]);
});

async function assertFinancialCoverage(jobNames: readonly JobName[]) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-batch-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		const definition = bindle("shop", (b) => {
			const sessions = b.kv().allow("get");
			const worker = b
				.job(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.allow("submit")
				.dependsOn(sessions);
			if (!jobNames.includes("reporter")) return { sessions, worker };
			const reporter = b
				.job(() => () => new Response("report"))
				.with(sessionReplay({ enabled: false }))
				.allow("submit");
			return { sessions, worker, reporter };
		});
		const selected = withAwsBatchJobs(
			withAwsDynamoKv(definition, { sessions: true }),
			Object.fromEntries(jobNames.map((job) => [job, true as const])),
		);
		const sourcePath = realpathSync(fileURLToPath(import.meta.url));
		const sourceOptions = (jobName: JobName) => ({
			image: `public.ecr.aws/example/${jobName}@sha256:${"c".repeat(64)}`,
			executionRoleArn: "arn:aws:iam::123456789012:role/job-execution",
			jobRoleArn: "arn:aws:iam::123456789012:role/job-access",
			maxvCpus: 4,
			source: defineAwsBatchJobSource({
				bindle: selected,
				jobName,
				resolveStores: () => ({}),
				verifyBinding: () => true,
			}),
			sourcePath,
			sourceFence: {
				sourceDigest: `sha256:${"a".repeat(64)}`,
				environmentDigest: `sha256:${"b".repeat(64)}`,
				proofRef: "host:test",
				verify: () => true,
			},
			verifyImage: () => true,
		});
		const jobMappers =
			jobNames.length === 1
				? awsBoundBatchJobMappers(sourceOptions("worker"))
				: awsBoundBatchJobsMappers(jobNames.map(sourceOptions));
		const program = mapBindleToAlchemy(
			selected,
			{
				...awsDynamoKvBindleMappers<
					AwsHttpEntrypoint,
					typeof selected.requirements
				>(),
				job: jobMappers.job,
			},
			{ assessRequirements: () => ({ status: "supported" }) },
		);

		const providers = Layer.effect(
			Providers,
			Provider.collection([ComputeEnvironment, JobQueue, JobDefinition, Table]),
		).pipe(
			Layer.provide(
				Layer.mergeAll(
					stub(ComputeEnvironment),
					stub(JobQueue),
					stub(Table),
					Provider.succeed(JobDefinition, {
						reconcile: () =>
							Effect.die(new Error("unexpected provider effect")),
						delete: () => Effect.void,
					}),
				),
			),
		);
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const entries: readonly (readonly [string, string])[] = [
			["sessions", "AWS.DynamoDB.Table"],
			...jobNames.flatMap((job) => [
				[`${job}-compute`, "AWS.Batch.ComputeEnvironment"] as const,
				[job, "AWS.Batch.JobQueue"] as const,
				[`${job}-definition`, "AWS.Batch.JobDefinition"] as const,
			]),
		];
		const observed: FinancialPlan[] = [];
		const provider = createAlchemyIacProvider({
			stack,
			stateOwnership: testStateOwnership,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: join(dir, "runtime"),
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Demo",
				stage: "test",
				programResourceId: "app",
				sourceDigest: `sha256:${"a".repeat(64)}`,
				inventoryEvidenceRef: "inventory:1",
				resources: entries.map(([resourceId, resourceType]) => ({
					resourceId,
					resourceType,
					providerId: "sandbox",
					providerAccountRef: "account-a",
					productId: "sandbox",
				})),
			}),
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: jobNames.map((job) =>
					awsBatchJobSourceRequirement("shop", job, sourcePath),
				),
				verifyEnvironment: () => true,
				verifyPlan: ({ scope, effects, sourceClaims }) =>
					scope.length === entries.length &&
					effects.length === 0 &&
					sourceClaims.length === jobNames.length,
			},
			financial: {
				assess: (inventory) => {
					observed.push(inventory);
					return { inventory };
				},
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => false,
				uncertain: () => {},
			},
		});
		const preview = await provider.preview({
			programId: "p",
			deploymentId: "d",
			resourceId: "app",
			provider: "aws",
			driver: "external",
			action: "apply",
			stackName: "Demo",
		});
		expect(preview.changes).toBe(entries.length);
		const inventory = observed[0];
		if (!inventory) throw new Error("financial inventory missing");
		expect(inventory.resources.map((entry) => entry.resourceId).sort()).toEqual(
			entries.map(([id]) => id).sort(),
		);
		const financial = createIacFinancialServices({
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability");
			},
		});
		expect(financial.assess(inventory)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
		});
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability");
			},
		};
		const unpriced = {
			authorize: () => {
				throw new Error("unexpected unpriced authorization");
			},
		};
		expect(
			createIacFinancialServices({ ...base, unpriced }).assess(inventory),
		).toMatchObject({
			admissionPath: {
				kind: "unpriced-policy",
				budget: "bypassed-if-authorized",
			},
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: entries.map(() =>
				workload("agreement-a", [usage("minute", "4", "minute")]),
			),
		});
		const bindings = entries.map(([resourceId], candidateIndex) => ({
			resourceId,
			candidateIndex,
		}));
		const incomplete = createIacFinancialServices({
			...base,
			unpriced,
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: bindings.slice(0, 2),
			},
		}).assess(inventory);
		expect(incomplete).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable" },
		});
		const missingDependency = createIacFinancialServices({
			...base,
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: bindings.slice(1),
			},
		}).assess(inventory);
		expect(missingDependency).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable" },
		});
		const priced = createIacFinancialServices({
			...base,
			pricing: { modelId: "terms", revision: "1", scenario, bindings },
		}).assess(inventory);
		expect(priced).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
			budget: { evaluation: "not-evaluated" },
		});
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}
