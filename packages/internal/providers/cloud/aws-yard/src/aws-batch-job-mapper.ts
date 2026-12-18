/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/aws";
import {
	ComputeEnvironment,
	JobDefinition,
	JobQueue,
} from "@alchemy.run/aws/Batch";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
	PrimitiveDeclaration,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import * as Effect from "effect/Effect";
import { awsBindleMappers } from "./aws.js";

export function awsBatchJob() {
	return Object.freeze({
		provider: "aws",
		option: "batch-job",
		config: Object.freeze({
			runtime: "node-js",
			payload: "base64-environment",
			retries: "none",
		}),
	});
}

function disabledReplay(
	annotations: PrimitiveDeclaration["annotations"],
): boolean {
	if (annotations.length !== 1) return false;
	const replay = annotations[0];
	if (replay?.provider !== "hobo" || replay.option !== "session-replay")
		return false;
	const fields = Object.getOwnPropertyDescriptors(replay.config);
	return (
		Object.keys(fields).length === 2 &&
		fields.enabled?.value === false &&
		fields.defaultSupply?.value === "kit-local-on"
	);
}

export function withAwsBatchJobs<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"job",
		"Batch job",
		awsBatchJob(),
		disabledReplay,
	);
}

export function awsBatchJobMappers<Entrypoint, Requirements>(
	options: Readonly<{
		image: string;
		executionRoleArn: string;
		maxvCpus: number;
	}>,
	base = awsBindleMappers<Entrypoint, Requirements>(),
) {
	if (
		!options ||
		typeof options !== "object" ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		Reflect.ownKeys(options).length !== 3
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"Batch job options require own data",
		);
	const fields = Object.getOwnPropertyDescriptors(options);
	for (const name of ["image", "executionRoleArn", "maxvCpus"] as const) {
		const field = fields[name];
		if (!field?.enumerable || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"Batch job options require own data",
			);
	}
	const image = fields.image?.value;
	const executionRoleArn = fields.executionRoleArn?.value;
	const maxvCpus = fields.maxvCpus?.value;
	if (
		typeof image !== "string" ||
		image.length < 1 ||
		image.length > 1024 ||
		/\s/u.test(image) ||
		typeof executionRoleArn !== "string" ||
		!/^arn:aws(?:-[a-z0-9]+){0,3}:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}(?![\s\S])/u.test(
			executionRoleArn,
		) ||
		typeof maxvCpus !== "number" ||
		!Number.isInteger(maxvCpus) ||
		maxvCpus < 1 ||
		maxvCpus > 1024
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"Batch job image, execution role, and finite capacity are required",
		);
	const job: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: [
			"AWS.Batch.ComputeEnvironment",
			"AWS.Batch.JobQueue",
			"AWS.Batch.JobDefinition",
		],
		operations: ["submit"],
		annotations: ["aws:batch-job", "hobo:session-replay"],
		bindsEntrypoint: false,
		limitations: [
			"The host supplies the job image, execution role and networking; the image reads HOBO_JOB_PAYLOAD_BASE64. Bindle entrypoints and dependencies are not bound.",
			"Submission is asynchronous; an unknown result may have been accepted and must be reconciled before retrying. Job completion is not reported.",
			"Supplied pricing must cover compute, storage, networking, image and log charges; individual submissions do not perform budget admission.",
		],
		validate(input) {
			if (Object.keys(input.dependencyDeclarations).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Batch job dependencies are not bound",
				);
			const annotations = input.declaration.annotations;
			const annotation = annotations[1];
			const config: Partial<Record<string, PropertyDescriptor>> =
				annotation === undefined
					? {}
					: Object.getOwnPropertyDescriptors(annotation.config);
			if (
				annotations.length !== 2 ||
				!disabledReplay(annotations.slice(0, 1)) ||
				annotation?.provider !== "aws" ||
				annotation.option !== "batch-job" ||
				Object.keys(config).length !== 3 ||
				config.runtime?.value !== "node-js" ||
				config.payload?.value !== "base64-environment" ||
				config.retries?.value !== "none"
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"Batch jobs require an explicit bounded runtime choice",
				);
		},
		build: (input) =>
			Effect.gen(function* () {
				const compute = yield* ComputeEnvironment(
					`${input.declaration.name}-compute`,
					{ managementType: "MANAGED", type: "FARGATE", maxvCpus },
				);
				const primary = yield* JobQueue(input.declaration.name, {
					computeEnvironments: [compute.computeEnvironmentArn],
				});
				const definition = yield* JobDefinition(
					`${input.declaration.name}-definition`,
					{
						image,
						executionRoleArn,
						platformCapabilities: ["FARGATE"],
						vcpus: 0.25,
						memory: 512,
						retryAttempts: 1,
						timeout: "1 hour",
					},
				);
				return {
					primary,
					resources: [compute, primary, definition],
					boundDependencies: [],
				};
			}),
	};
	return Object.freeze({ ...base, job });
}
