import type { Providers } from "@alchemy.run/aws";
import { Table } from "@alchemy.run/aws/DynamoDB";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import { ATOMIC_TOPIC_JOURNAL_MAX_BYTES } from "@hobo/runtime-core/atomic-topic-journal";
import * as Effect from "effect/Effect";
import { awsBindleMappers } from "./aws.js";

export function awsDynamoDurableTopic() {
	return Object.freeze({
		provider: "aws",
		option: "dynamodb-durable-topic",
		config: Object.freeze({
			runtime: "node-js",
			consistency: "strong",
			maxSnapshotBytes: ATOMIC_TOPIC_JOURNAL_MAX_BYTES,
		}),
	});
}
export function withAwsDynamoDurableTopic<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"topic",
		"Topic",
		awsDynamoDurableTopic(),
	);
}
export function awsDynamoDurableTopicMappers<Entrypoint, Requirements>(
	base = awsBindleMappers<Entrypoint, Requirements>(),
) {
	const topic: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: ["AWS.DynamoDB.Table"],
		operations: ["publish"],
		annotations: ["aws:dynamodb-durable-topic"],
		bindsEntrypoint: false,
		limitations: [
			"Node.js durable topic journal: one dedicated strongly consistent DynamoDB table and a 256-KiB snapshot bound. Application publishing is supported; subscription bindings require shared bus membership.",
			"The host must fence the table, authorize access and reconcile unknown operations.",
			"Supplied pricing must cover topic storage and requests; individual topic calls do not perform budget admission.",
		],
		validate(input) {
			if (Object.keys(input.dependencyDeclarations).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"DynamoDB topic dependencies are not bound",
				);
			const annotations = input.declaration.annotations;
			const annotation = annotations[0];
			const fields: Partial<Record<string, PropertyDescriptor>> =
				annotation === undefined
					? {}
					: Object.getOwnPropertyDescriptors(annotation.config);
			if (
				annotations.length !== 1 ||
				annotation?.provider !== "aws" ||
				annotation.option !== "dynamodb-durable-topic" ||
				Object.keys(fields).length !== 3 ||
				fields.runtime?.value !== "node-js" ||
				fields.consistency?.value !== "strong" ||
				fields.maxSnapshotBytes?.value !== ATOMIC_TOPIC_JOURNAL_MAX_BYTES
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"DynamoDB topic requires the explicit bounded runtime choice",
				);
		},
		build: (input) =>
			Effect.gen(function* () {
				const primary = yield* Table(input.declaration.name, {
					partitionKey: "pk",
					attributes: { pk: "S" },
					billingMode: "PAY_PER_REQUEST",
				});
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	return Object.freeze({ ...base, topic });
}
