/* oxlint-disable anti-slop/no-runtime-typeof */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { types } from "node:util";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy/node-runtime-boundary";
import type { AlchemyPrimitiveGraph } from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import {
	type AlchemySourceClaim,
	type AlchemySourceFence,
	type AlchemySourceRequirement,
	captureAlchemySourceFence,
	registerAlchemySource,
	verifyAlchemySourceFence,
} from "@hobo/iac-alchemy-contracts/source-fence";
import * as Effect from "effect/Effect";
import { awsBatchJobMappers } from "./aws-batch-job-mapper.js";
import { buildAwsBatchJobResources } from "./aws-batch-job-resources.js";
import {
	type AwsBatchJobSource,
	inspectAwsBatchJobSource,
} from "./aws-batch-job-source.js";
import { awsBindingEnvironment } from "./aws-binding-environment.js";
import type { AwsHttpEntrypoint } from "./aws-http-runtime.js";

type MutableBatchResourceOptions = {
	-readonly [K in keyof Parameters<
		typeof buildAwsBatchJobResources
	>[1]]: Parameters<typeof buildAwsBatchJobResources>[1][K];
};

export function awsBatchJobSourceRequirement(
	bindleName: string,
	jobName: string,
	sourcePath: string,
): AlchemySourceRequirement {
	return Object.freeze({
		resourceId: `${jobName}-definition`,
		resourceType: "AWS.Batch.JobDefinition",
		bindleName,
		applicationName: jobName,
		sourceKind: "aws-batch-job",
		sourcePath,
	});
}

export function awsBoundBatchJobMappers<Requirements>(options: {
	readonly image: string;
	readonly executionRoleArn: string;
	readonly jobRoleArn?: string;
	readonly maxvCpus: number;
	readonly source: AwsBatchJobSource;
	readonly sourcePath: string;
	readonly sourceFence: AlchemySourceFence;
	readonly verifyImage: (
		input: Readonly<{
			image: string;
			source: AwsBatchJobSource;
			sourcePath: string;
		}>,
	) => boolean;
}) {
	if (
		!options ||
		typeof options !== "object" ||
		types.isProxy(options) ||
		![7, 8].includes(Reflect.ownKeys(options).length)
	)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch job source options must be own data",
		);
	for (const key of [
		"image",
		"executionRoleArn",
		"maxvCpus",
		"source",
		"sourcePath",
		"sourceFence",
		"verifyImage",
	]) {
		const field = Object.getOwnPropertyDescriptor(options, key);
		if (!field?.enumerable || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"ENTRYPOINT_UNSUPPORTED",
				"Batch job source options must be own data",
			);
	}
	const roleField = Object.getOwnPropertyDescriptor(options, "jobRoleArn");
	if (
		(Reflect.ownKeys(options).length === 8 &&
			(!roleField?.enumerable || !Object.hasOwn(roleField, "value"))) ||
		(Reflect.ownKeys(options).length === 7 && roleField)
	)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch job role must be own data",
		);
	const { image, executionRoleArn, maxvCpus, source, sourcePath, verifyImage } =
		options;
	const jobRoleArn: unknown = roleField?.value;
	const graph = inspectAwsBatchJobSource(source);
	const fence = captureAlchemySourceFence(options.sourceFence);
	if (
		!graph ||
		!fence ||
		typeof image !== "string" ||
		!/^[^\s@]{1,900}@sha256:[a-f0-9]{64}(?![\s\S])/u.test(image) ||
		/[\p{Cc}]/u.test(image) ||
		typeof sourcePath !== "string" ||
		!isAbsolute(sourcePath) ||
		sourcePath.length > 4096 ||
		/[\p{Cc}]/u.test(sourcePath) ||
		typeof verifyImage !== "function" ||
		types.isProxy(verifyImage)
	)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch job requires an attested immutable image and source",
		);
	if (
		(graph.bindings.length > 0 && jobRoleArn === undefined) ||
		(jobRoleArn !== undefined &&
			(typeof jobRoleArn !== "string" ||
				!/^arn:aws(?:-[a-z0-9]+){0,3}:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}(?![\s\S])/u.test(
					jobRoleArn,
				) ||
				typeof executionRoleArn !== "string" ||
				jobRoleArn.split(":")[1] !== executionRoleArn.split(":")[1] ||
				jobRoleArn.split(":")[4] !== executionRoleArn.split(":")[4]))
	)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch job dependencies require a valid same-account job role ARN",
		);
	const requirement = awsBatchJobSourceRequirement(
		graph.bindleName,
		graph.applicationName,
		sourcePath,
	);
	const claim: AlchemySourceClaim = Object.freeze({
		...requirement,
		sourceDigest: fence.sourceDigest,
		environmentDigest: fence.environmentDigest,
		proofRef: fence.proofRef,
	});
	const imageClaim = Object.freeze({ image, source, sourcePath });
	const checkSource = () => {
		try {
			return (
				realpathSync(sourcePath) === sourcePath &&
				statSync(sourcePath).isFile() &&
				verifyAlchemySourceFence(fence, claim) &&
				acceptSynchronousTrue(verifyImage(imageClaim)) &&
				verifyAlchemySourceFence(fence, claim) &&
				realpathSync(sourcePath) === sourcePath &&
				statSync(sourcePath).isFile()
			);
		} catch {
			return false;
		}
	};
	if (!checkSource())
		throw new AlchemyIacError(
			"SOURCE_FENCE_UNVERIFIED",
			"Batch job image and source are not verified",
		);
	const base = awsBatchJobMappers<AwsHttpEntrypoint, Requirements>({
		image,
		executionRoleArn,
		maxvCpus,
	});
	const job = {
		...base.job,
		bindsEntrypoint: true,
		limitations: [
			"One attested job source and immutable host-built image; the host verifies image contents, dependency grants, networking, permissions and pricing.",
			"Unknown submissions require reconciliation; individual submissions do not perform budget admission.",
		],
		validate(input: Parameters<NonNullable<typeof base.job.validate>>[0]) {
			base.job.validate?.({ ...input, dependencyDeclarations: {} });
			const declared = graph.bindle.resources[graph.applicationName];
			if (
				!declared ||
				input.bindleName !== graph.bindleName ||
				input.declaration.name !== graph.applicationName ||
				input.entrypoint !== graph.entrypoint ||
				JSON.stringify(input.declaration) !== JSON.stringify(declared) ||
				Object.keys(input.dependencyDeclarations).length !==
					graph.bindings.length ||
				graph.bindings.some(
					(binding) =>
						JSON.stringify(input.dependencyDeclarations[binding.name]) !==
						JSON.stringify(graph.bindle.resources[binding.name]),
				) ||
				!checkSource()
			)
				throw new AlchemyIacError(
					"SOURCE_FENCE_UNVERIFIED",
					"Batch job source does not match the declared entrypoint",
				);
		},
		build(input: Parameters<typeof base.job.build>[0]) {
			if (!checkSource())
				throw new AlchemyIacError(
					"SOURCE_FENCE_UNVERIFIED",
					"Batch job image and source are not verified",
				);
			const environment =
				graph.bindings.length === 0
					? undefined
					: awsBindingEnvironment(graph, input);
			const jobOptions: MutableBatchResourceOptions = {
				image,
				executionRoleArn,
				maxvCpus,
			};
			if (typeof jobRoleArn === "string") jobOptions.jobRoleArn = jobRoleArn;
			return buildAwsBatchJobResources(
				input.declaration.name,
				jobOptions,
				environment,
			).pipe(
				Effect.map((mapped) => {
					const definitions = mapped.resources.filter(
						(resource) =>
							resource.FQN === claim.resourceId &&
							resource.Type === claim.resourceType,
					);
					if (definitions.length !== 1 || !definitions[0])
						throw new AlchemyIacError(
							"ENTRYPOINT_UNSUPPORTED",
							"Batch job definition does not match the source claim",
						);
					registerAlchemySource(definitions[0], {
						claim,
						verify: (value) =>
							checkSource() && verifyAlchemySourceFence(fence, value),
					});
					if (!checkSource())
						throw new AlchemyIacError(
							"SOURCE_FENCE_UNVERIFIED",
							"Batch job image and source are not verified",
						);
					return {
						...mapped,
						boundDependencies: graph.bindings.map((binding) => binding.name),
						boundEntrypoint: graph.entrypoint,
					};
				}),
			);
		},
	};
	return Object.freeze({ ...base, job: Object.freeze(job) });
}

export function awsBoundBatchJobsMappers<Requirements>(
	options: readonly Parameters<
		typeof awsBoundBatchJobMappers<Requirements>
	>[0][],
) {
	if (
		!Array.isArray(options) ||
		types.isProxy(options) ||
		options.length === 0 ||
		options.length > 32
	)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch jobs require between one and 32 attested sources",
		);
	const length = options.length;
	if (Reflect.ownKeys(options).length !== length + 1)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch job sources must be own data",
		);
	const captured: Parameters<
		typeof awsBoundBatchJobMappers<Requirements>
	>[0][] = [];
	for (let index = 0; index < length; index++) {
		const field = Object.getOwnPropertyDescriptor(options, String(index));
		if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
			throw new AlchemyIacError(
				"ENTRYPOINT_UNSUPPORTED",
				"Batch job sources must be own data",
			);
		captured.push(field.value);
	}
	const mappers = new Map<
		string,
		ReturnType<typeof awsBoundBatchJobMappers<Requirements>>["job"]
	>();
	let bindleName: string | undefined;
	let firstSet:
		| ReturnType<typeof awsBoundBatchJobMappers<Requirements>>
		| undefined;
	for (const option of captured) {
		const sourceField =
			option && typeof option === "object" && !types.isProxy(option)
				? Object.getOwnPropertyDescriptor(option, "source")
				: undefined;
		const graph =
			sourceField && Object.hasOwn(sourceField, "value")
				? inspectAwsBatchJobSource(sourceField.value)
				: undefined;
		const mapper = awsBoundBatchJobMappers<Requirements>(option);
		if (
			!graph ||
			(bindleName !== undefined && graph.bindleName !== bindleName) ||
			mappers.has(graph.applicationName)
		)
			throw new AlchemyIacError(
				"ENTRYPOINT_UNSUPPORTED",
				"Batch job sources must be unique and belong to one Bindle",
			);
		bindleName = graph.bindleName;
		firstSet ??= mapper;
		mappers.set(graph.applicationName, mapper.job);
	}
	if (!firstSet)
		throw new AlchemyIacError(
			"ENTRYPOINT_UNSUPPORTED",
			"Batch job source is unavailable",
		);
	const first = firstSet.job;
	const job = {
		...first,
		limitations: [
			"Attested job sources and immutable host-built images; the host verifies image contents, dependency grants, networking, permissions and pricing.",
			"Unknown submissions require reconciliation; individual submissions do not perform budget admission.",
		],
		validateGraph(graph: AlchemyPrimitiveGraph<Requirements>) {
			if (graph.bindleName !== bindleName)
				throw new AlchemyIacError(
					"SOURCE_FENCE_UNVERIFIED",
					"Batch job sources do not match the Bindle",
				);
			const jobs = Object.values(graph.nodes).filter(
				(node) => node.declaration.kind === "job",
			);
			if (
				jobs.length !== mappers.size ||
				jobs.some((node) => !mappers.has(node.declaration.name))
			)
				throw new AlchemyIacError(
					"ENTRYPOINT_UNSUPPORTED",
					"Every Batch job requires exactly one attested source",
				);
		},
		validate(input: Parameters<NonNullable<typeof first.validate>>[0]) {
			const mapper = mappers.get(input.declaration.name);
			if (!mapper?.validate)
				throw new AlchemyIacError(
					"ENTRYPOINT_UNSUPPORTED",
					"Batch job source is unavailable",
				);
			mapper.validate(input);
		},
		build(input: Parameters<typeof first.build>[0]) {
			const mapper = mappers.get(input.declaration.name);
			if (!mapper)
				throw new AlchemyIacError(
					"ENTRYPOINT_UNSUPPORTED",
					"Batch job source is unavailable",
				);
			return mapper.build(input);
		},
	};
	return Object.freeze({ ...firstSet, job: Object.freeze(job) });
}
