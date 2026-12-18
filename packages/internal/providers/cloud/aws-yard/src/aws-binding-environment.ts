import type { JobDefinition, JobQueue } from "@alchemy.run/aws/Batch";
import type { Table } from "@alchemy.run/aws/DynamoDB";
import type { Key } from "@alchemy.run/aws/KMS";
import type { Bucket } from "@alchemy.run/aws/S3";
import type { Secret } from "@alchemy.run/aws/SecretsManager";
import type { Topic } from "@alchemy.run/aws/SNS";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import type { ResourceLike } from "alchemy/Resource";
import type { AwsHttpGraph } from "./aws-http-graph.js";

export function awsBindingEnvironment(
	graph: AwsHttpGraph,
	input: {
		readonly dependencies: Readonly<Record<string, ResourceLike>>;
		readonly dependencyResources?: Readonly<
			Record<string, readonly ResourceLike[]>
		>;
	},
) {
	if (Object.keys(input.dependencies).length !== graph.bindings.length)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"AWS dependencies are incomplete",
		);
	const env: Record<
		string,
		| JobQueue["jobQueueArn"]
		| JobDefinition["jobDefinitionArn"]
		| Table["tableArn"]
		| Bucket["bucketName"]
		| Secret["secretArn"]
		| Topic["topicArn"]
		| Key["keyArn"]
	> = {};
	for (const binding of graph.bindings) {
		const dependency: ResourceLike | undefined =
			input.dependencies[binding.name];
		const expected =
			binding.kind === "kv" ||
			binding.kind === "queue" ||
			binding.kind === "topic" ||
			binding.kind === "data"
				? "AWS.DynamoDB.Table"
				: binding.kind === "bucket"
					? "AWS.S3.Bucket"
					: binding.kind === "job"
						? "AWS.Batch.JobQueue"
						: binding.kind === "notify"
							? "AWS.SNS.Topic"
							: binding.kind === "crypto"
								? "AWS.KMS.Key"
								: "AWS.SecretsManager.Secret";
		if (
			!dependency ||
			dependency.FQN !==
				(binding.kind === "topic" && binding.busTopics !== undefined
					? binding.busTopics[0]
					: binding.name) ||
			dependency.Type !== expected
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"AWS dependency type or identity does not match",
			);
		if (binding.kind === "job") {
			const group = input.dependencyResources?.[binding.name];
			const definition = group?.filter(
				(resource) =>
					resource.Type === "AWS.Batch.JobDefinition" &&
					resource.FQN === `${binding.name}-definition`,
			);
			if (
				!binding.definitionEnvironment ||
				!group?.includes(dependency) ||
				definition?.length !== 1 ||
				!definition[0]
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"AWS job queue and definition must be mapped together",
				);
			env[binding.environment] = (dependency as JobQueue).jobQueueArn;
			env[binding.definitionEnvironment] = (
				definition[0] as JobDefinition
			).jobDefinitionArn;
			continue;
		}
		env[binding.environment] =
			binding.kind === "kv" ||
			binding.kind === "queue" ||
			binding.kind === "topic" ||
			binding.kind === "data"
				? (dependency as Table).tableArn
				: binding.kind === "bucket"
					? (dependency as Bucket).bucketName
					: binding.kind === "notify"
						? (dependency as Topic).topicArn
						: binding.kind === "crypto"
							? (dependency as Key).keyArn
							: (dependency as Secret).secretArn;
	}
	return env;
}
