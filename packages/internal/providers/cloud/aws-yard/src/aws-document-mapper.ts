import type { Providers } from "@alchemy.run/aws";
import { Table } from "@alchemy.run/aws/DynamoDB";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import * as Effect from "effect/Effect";
import { awsBindleMappers } from "./aws.js";

export function awsDynamoDocumentTable() {
	return Object.freeze({
		provider: "aws",
		option: "dynamodb-document-table",
		config: Object.freeze({ profile: "data.document/v1" }),
	});
}

export function withAwsDynamoDocumentTable<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"data",
		"document table",
		awsDynamoDocumentTable(),
	);
}

export function awsDynamoDocumentTableMappers<Entrypoint, Requirements>(
	base = awsBindleMappers<Entrypoint, Requirements>(),
) {
	const data: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: ["AWS.DynamoDB.Table"],
		operations: ["read", "write"],
		annotations: ["aws:dynamodb-document-table"],
		bindsEntrypoint: false,
		limitations: [
			"Node.js document reads and atomic writes require a verified DynamoDB executor. HTTP bindings are scoped. Query and administration are unsupported.",
		],
		validate(input) {
			if (Object.keys(input.dependencyDeclarations).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"data dependencies are not bound",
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
				annotation.option !== "dynamodb-document-table" ||
				Object.keys(fields).length !== 1 ||
				fields.profile?.value !== "data.document/v1"
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"a DynamoDB document table requires an explicit target choice",
				);
		},
		build(input) {
			return Effect.gen(function* () {
				const primary = yield* Table(input.declaration.name, {
					partitionKey: "pk",
					attributes: { pk: "S" },
					billingMode: "PAY_PER_REQUEST",
				});
				return { primary, resources: [primary], boundDependencies: [] };
			});
		},
	};
	return Object.freeze({ ...base, data: Object.freeze(data) });
}
