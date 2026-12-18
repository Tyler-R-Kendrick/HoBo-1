import { types } from "node:util";
import type { Providers } from "@alchemy.run/aws";
import { DeploymentStrategy } from "@alchemy.run/aws/AppConfig";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import * as Effect from "effect/Effect";
import { awsBindleMappers } from "./aws.js";

export interface AwsRolloutStrategyOptions {
	readonly durationMinutes: number;
	readonly growthPercent: number;
	readonly bakeMinutes: number;
}

const annotation = Object.freeze({
	provider: "aws",
	option: "appconfig-linear-rollout",
	config: Object.freeze({ mode: "linear" }),
});

export function withAwsRolloutStrategies<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"rollout",
		"AppConfig rollout strategy",
		annotation,
	);
}

/* oxlint-disable anti-slop/no-runtime-typeof */
export function awsRolloutStrategyMappers<Entrypoint, Requirements>(
	options: AwsRolloutStrategyOptions,
	base = awsBindleMappers<Entrypoint, Requirements>(),
) {
	if (
		!options ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		Reflect.ownKeys(options).length !== 3
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"AppConfig strategy requires bounded own options",
		);
	const fields = Object.getOwnPropertyDescriptors(options);
	for (const name of [
		"durationMinutes",
		"growthPercent",
		"bakeMinutes",
	] as const) {
		const field = fields[name];
		if (!field?.enumerable || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"AppConfig strategy requires bounded own options",
			);
	}
	const duration = fields.durationMinutes?.value;
	const growth = fields.growthPercent?.value;
	const bake = fields.bakeMinutes?.value;
	if (
		typeof duration !== "number" ||
		!Number.isInteger(duration) ||
		duration < 0 ||
		duration > 1440 ||
		typeof growth !== "number" ||
		!Number.isInteger(growth) ||
		growth < 1 ||
		growth > 100 ||
		(duration === 0 && growth !== 100) ||
		typeof bake !== "number" ||
		!Number.isInteger(bake) ||
		bake < 0 ||
		bake > 1440
	)
		throw new AlchemyIacError(
			"PRIMITIVE_UNSUPPORTED",
			"AppConfig strategy requires finite deployment and bake times and a bounded growth percentage",
		);
	const rollout: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: ["AWS.AppConfig.DeploymentStrategy"],
		operations: [],
		annotations: ["aws:appconfig-linear-rollout"],
		bindsEntrypoint: false,
		limitations: [
			"AppConfig deployment strategy infrastructure only; rollout start, step, promote and rollback operations are not bound.",
			"The host owns the application, configuration, environment, alarm policy and deployment; the strategy does not represent arbitrary HoBo rollout stages.",
		],
		validate(input) {
			if (Object.keys(input.dependencyDeclarations).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"AppConfig strategy dependencies are not bound",
				);
			const annotations = input.declaration.annotations;
			const choice = annotations[0];
			if (choice !== undefined && types.isProxy(choice.config))
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"AppConfig strategy requires explicit selection",
				);
			const config: Partial<Record<string, PropertyDescriptor>> =
				choice === undefined
					? {}
					: Object.getOwnPropertyDescriptors(choice.config);
			if (
				annotations.length !== 1 ||
				choice?.provider !== "aws" ||
				choice.option !== "appconfig-linear-rollout" ||
				Reflect.ownKeys(config).length !== 1 ||
				config.mode?.enumerable !== true ||
				!Object.hasOwn(config.mode, "value") ||
				config.mode?.value !== "linear"
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"AppConfig strategy requires explicit selection",
				);
		},
		build: (input) =>
			Effect.gen(function* () {
				const primary = yield* DeploymentStrategy(input.declaration.name, {
					deploymentDuration: duration * 60_000,
					growthFactor: growth,
					growthType: "LINEAR",
					finalBakeTime: bake * 60_000,
					replicateTo: "NONE",
				});
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	return Object.freeze({ ...base, rollout });
}
/* oxlint-enable anti-slop/no-runtime-typeof */
