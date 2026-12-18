import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { describeAwsPrimitiveSupport } from "../src/aws.js";
import {
	awsRolloutStrategyMappers,
	withAwsRolloutStrategies,
} from "../src/aws-rollout-strategy.js";

const options = { durationMinutes: 20, growthPercent: 25, bakeMinutes: 5 };
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const run = (program: Effect.Effect<AlchemyBindleMapping, never, never>) =>
	Effect.runPromise(
		program.pipe(Effect.provideService(StackContext, testStack("shop"))),
	);

describe("AWS AppConfig rollout strategy mapping", () => {
	it("maps an explicitly selected rollout to an Alchemy strategy", async () => {
		const definition = bindle("shop", (b) => ({ release: b.rollout() }));
		const selected = withAwsRolloutStrategies(definition, { release: true });
		const result = await run(
			mapBindleToAlchemy(
				selected,
				awsRolloutStrategyMappers(options),
				requirements,
			) as Effect.Effect<AlchemyBindleMapping, never, never>,
		);
		expect(result.primary.release?.Type).toBe(
			"AWS.AppConfig.DeploymentStrategy",
		);
		expect(result.primary.release?.Props).toMatchObject({
			deploymentDuration: 1_200_000,
			growthFactor: 25,
			growthType: "LINEAR",
			finalBakeTime: 300_000,
			replicateTo: "NONE",
		});
		expect(result.resources.map((resource) => resource.Type)).toEqual([
			"AWS.AppConfig.DeploymentStrategy",
		]);
	});
	it("reports every rollout operation as unsupported", () => {
		expect(
			describeAwsPrimitiveSupport(
				[
					{
						factory: "rollout",
						allowVerbs: ["start", "step", "promote", "rollback"],
					},
				],
				awsRolloutStrategyMappers(options),
			)[0],
		).toMatchObject({
			status: "partial",
			supportedOperations: [],
			unsupportedOperations: ["start", "step", "promote", "rollback"],
			bindsEntrypoint: false,
			resourceTypes: ["AWS.AppConfig.DeploymentStrategy"],
		});
	});
	it.each(["start", "step", "promote", "rollback"] as const)(
		"rejects the unsupported %s rollout control",
		(operation) => {
			const definition = bindle("shop", (b) => ({
				release: b.rollout().allow(operation),
			}));
			const selected = withAwsRolloutStrategies(definition, { release: true });
			expect(() =>
				mapBindleToAlchemy(
					selected,
					awsRolloutStrategyMappers(options),
					requirements,
				),
			).toThrow();
		},
	);
	it("rejects invalid strategy bounds and undeclared resources", () => {
		for (const invalid of [
			{ ...options, durationMinutes: -1 },
			{ ...options, durationMinutes: 1441 },
			{ ...options, durationMinutes: 0, growthPercent: 25 },
			{ ...options, growthPercent: 0 },
			{ ...options, growthPercent: 101 },
			{ ...options, bakeMinutes: Number.NaN },
			{ ...options, extra: true },
		])
			expect(() => awsRolloutStrategyMappers(invalid)).toThrow();
		const definition = bindle("shop", (b) => ({ release: b.rollout() }));
		expect(() =>
			withAwsRolloutStrategies(definition, { missing: true }),
		).toThrow();
	});
	it("accepts the finite duration and growth boundaries", () => {
		expect(() =>
			awsRolloutStrategyMappers({
				durationMinutes: 0,
				growthPercent: 100,
				bakeMinutes: 0,
			}),
		).not.toThrow();
		expect(() =>
			awsRolloutStrategyMappers({
				durationMinutes: 1440,
				growthPercent: 1,
				bakeMinutes: 1440,
			}),
		).not.toThrow();
	});
	it("requires explicit selection and refuses unbound dependencies", () => {
		const plain = bindle("shop", (b) => ({ release: b.rollout() }));
		expect(() =>
			mapBindleToAlchemy(
				plain,
				awsRolloutStrategyMappers(options),
				requirements,
			),
		).toThrow();
		const linked = bindle("shop", (b) => {
			const queue = b.queue();
			return { queue, release: b.rollout().dependsOn(queue) };
		});
		expect(() =>
			mapBindleToAlchemy(
				withAwsRolloutStrategies(linked, { release: true }),
				awsRolloutStrategyMappers(options),
				requirements,
			),
		).toThrow();
		expect(() => withAwsRolloutStrategies(linked, { queue: true })).toThrow();
	});
	it("captures strategy settings without invoking accessors", async () => {
		let reads = 0;
		const getter = Object.defineProperty({ ...options }, "growthPercent", {
			get() {
				reads++;
				return 25;
			},
			enumerable: true,
		});
		expect(() => awsRolloutStrategyMappers(getter)).toThrow();
		expect(reads).toBe(0);
		const settings = { ...options };
		const mappers = awsRolloutStrategyMappers(settings);
		settings.growthPercent = 100;
		const app = bindle("shop", (b) => ({ release: b.rollout() }));
		const mapped = await run(
			mapBindleToAlchemy(
				withAwsRolloutStrategies(app, { release: true }),
				mappers,
				requirements,
			) as Effect.Effect<AlchemyBindleMapping, never, never>,
		);
		expect(mapped.primary.release?.Props).toMatchObject({ growthFactor: 25 });
	});
	it("rejects hidden or proxied selection configuration", () => {
		const app = bindle("shop", (b) => ({ release: b.rollout() }));
		const selected = withAwsRolloutStrategies(app, { release: true });
		const declaration = selected.resources.release;
		if (!declaration) throw new Error("rollout declaration missing");
		const validate = awsRolloutStrategyMappers(options).rollout.validate;
		if (!validate) throw new Error("rollout validation missing");
		const hidden = Object.defineProperty({ mode: "linear" }, "mode", {
			enumerable: false,
		});
		const extra = Object.defineProperty({ mode: "linear" }, Symbol("extra"), {
			value: true,
		});
		const proxied = new Proxy({ mode: "linear" }, {});
		for (const config of [hidden, extra, proxied]) {
			expect(() =>
				validate({
					bindleName: selected.name,
					declaration: {
						...declaration,
						annotations: [
							{ provider: "aws", option: "appconfig-linear-rollout", config },
						],
					},
					requirements: selected.requirements,
					entrypoint: undefined,
					dependencyDeclarations: {},
				}),
			).toThrow();
		}
	});
});
