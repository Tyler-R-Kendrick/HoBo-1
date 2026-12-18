import * as Alchemist from "alchemy/Alchemist";
import { Build, Dev, Exec } from "alchemy/Command";
import * as Output from "alchemy/Output";
import { type ProviderServices, Stack, type StackProps } from "alchemy/Stack";
import { State } from "alchemy/State";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { MinimumLogLevel } from "effect/References";
import * as Schema from "effect/Schema";
import type { Scope } from "effect/Scope";
import type { AlchemyBindleMapping } from "./bindle-contract.js";
import { alchemySourceFor } from "./source-fence.js";

export type PrebuiltProviders = ProviderServices;
export type PrebuiltLayer<S extends PrebuiltProviders> =
	StackProps<S>["providers"];
export type PrebuiltState = StackProps<never>["state"];
export type PrebuiltResources = Alchemist.Drift.DriftScan["resources"];

const commands = new Set<string>([Build.Type, Dev.Type, Exec.Type]);
const receipt = Schema.Struct({
	fqn: Schema.NonEmptyString,
	physicalId: Schema.NonEmptyString,
	owner: Schema.NonEmptyString,
});
const decodeReceipt = Schema.decodeUnknownSync(receipt);

export function prebuiltResource<S extends PrebuiltProviders>({
	name,
	owner,
	mapped,
	physicalIdAttribute,
	resourceTypes,
	providers,
	state,
	signal,
}: {
	name: string;
	owner: string;
	mapped: Effect.Effect<AlchemyBindleMapping, never, S>;
	physicalIdAttribute: string;
	resourceTypes: readonly string[];
	providers: PrebuiltLayer<S>;
	state: PrebuiltState;
	signal: AbortSignal;
}) {
	const identity = Schema.decodeUnknownSync(
		Schema.Struct({ [physicalIdAttribute]: Schema.NonEmptyString }),
	);
	const program = mapped.pipe(
		Effect.map(({ primary, resources }) => {
			const app = primary.app;
			if (!app)
				throw new Error("The Yard mapping must return a primary resource.");
			if (
				resources.some(
					(resource) =>
						commands.has(resource.Type) || alchemySourceFor(resource),
				)
			)
				throw new Error("CD cannot execute commands or deploy source inputs.");
			return {
				owner,
				fqn: app.FQN,
				physicalId: Output.map(
					Output.of(app),
					(attributes) => identity(attributes)[physicalIdAttribute],
				),
			};
		}),
	);
	const stack = Stack(name, { state, providers }, program);
	const target = { stack, stage: "cd", dev: false, adopt: false };
	const readReceipt = (context: Context.Context<State>) =>
		Effect.gen(function* () {
			const store = yield* Context.get(context, State);
			const scope = { stack: name, stage: target.stage };
			const rows = yield* store.list(scope);
			const output = yield* store.getOutput(scope);
			if (output === undefined && !rows.length) return undefined;
			const saved = decodeReceipt(output);
			if (saved.owner !== owner || !rows.includes(saved.fqn))
				throw new Error(
					"The Alchemy Yard state has no matching owner receipt.",
				);
			return { saved, rows };
		});
	const apply = Effect.gen(function* () {
		const plan = yield* Alchemist.plan({ ...target, operation: "deploy" });
		if (
			Object.keys(plan.native.actions).length ||
			Object.keys(plan.native.deletions).length ||
			Object.keys(plan.native.actionDeletions).length ||
			Object.values(plan.native.resources).some(
				(node) =>
					!node.provider.read ||
					commands.has(node.resource.Type) ||
					alchemySourceFor(node.resource) ||
					!resourceTypes.includes(node.resource.Type),
			)
		)
			throw new Error(
				"CD requires a readable prebuilt resource plan without actions or removals.",
			);
		yield* readReceipt(plan.context);
		signal.throwIfAborted();
		return decodeReceipt(yield* Alchemist.apply(plan)).physicalId;
	});
	const observe = Effect.gen(function* () {
		const scan = yield* Alchemist.Drift.scan(target);
		const previous = yield* readReceipt(scan.context);
		if (!previous && !scan.resources.length) return undefined;
		if (!previous || previous.rows.length !== scan.resources.length)
			throw new Error("The Alchemy Yard state has no matching owner receipt.");
		return { saved: previous.saved, resources: scan.resources };
	});
	const run = <T>(
		effect: Effect.Effect<T, unknown, Alchemist.Services | Scope>,
	) =>
		Effect.runPromise(
			effect.pipe(
				Effect.provide(Alchemist.layer()),
				Effect.provideService(MinimumLogLevel, "None"),
				Effect.scoped,
			),
			{ signal },
		);
	return { apply: () => run(apply), observe: () => run(observe) };
}
