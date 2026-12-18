import { Database } from "@alchemy.run/cloudflare/D1/Database";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import {
	captureTopicBusGroups,
	captureTopicBusNames,
} from "@hobo/iac-alchemy/mapper-support";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import { ATOMIC_TOPIC_JOURNAL_MAX_BYTES } from "@hobo/runtime-core/atomic-topic-journal";
import * as Effect from "effect/Effect";

function cloudflareD1TopicBus(names: readonly string[]) {
	return Object.freeze({
		provider: "cloudflare",
		option: "d1-durable-topic-bus",
		config: Object.freeze({
			consistency: "primary",
			maxSnapshotBytes: ATOMIC_TOPIC_JOURNAL_MAX_BYTES,
			topics: names,
		}),
	});
}

export function withCloudflareD1TopicBus<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	resourceNames: readonly string[],
): BindleForAlchemy<Entrypoint, Requirements> {
	const names = captureTopicBusNames(resourceNames);
	const choices: Record<string, true> = Object.create(null);
	for (const name of names) choices[name] = true;
	return withAlchemyTargetSelection(
		bindle,
		Object.freeze(choices),
		"topic",
		"Topic bus",
		cloudflareD1TopicBus(names),
	);
}

export function withCloudflareD1TopicBuses<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	resourceGroups: readonly (readonly string[])[],
): BindleForAlchemy<Entrypoint, Requirements> {
	let selected = bindle;
	for (const names of captureTopicBusGroups(resourceGroups))
		selected = withCloudflareD1TopicBus(selected, names);
	return selected;
}

export function cloudflareD1TopicBusMapper<Entrypoint, Requirements>(
	resourceNames: readonly string[],
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	return cloudflareD1TopicBusesMapper([resourceNames]);
}

export function cloudflareD1TopicBusesMapper<Entrypoint, Requirements>(
	resourceGroups: readonly (readonly string[])[],
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const groups = captureTopicBusGroups(resourceGroups);
	const allNames = groups.flat().sort();
	const groupFor = (name: string) =>
		groups.find((group) => group.includes(name));
	return {
		resourceTypes: ["Cloudflare.D1Database"],
		operations: ["publish", "subscribe"],
		annotations: ["cloudflare:d1-durable-topic-bus"],
		bindsEntrypoint: false,
		limitations: [
			"Each selected topic group shares a bounded D1 journal. A Worker binding requires an explicit host to authorize operations, fence the database and reconcile unknown outcomes.",
			"Supplied pricing must cover D1 storage and requests; individual topic operations do not perform budget admission.",
		],
		validate(input) {
			const names = groupFor(input.declaration.name);
			const annotation = input.declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				names === undefined ||
				Object.keys(input.dependencyDeclarations).length !== 0 ||
				input.declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "d1-durable-topic-bus" ||
				!fields ||
				Object.keys(fields).length !== 3 ||
				fields.consistency?.value !== "primary" ||
				fields.maxSnapshotBytes?.value !== ATOMIC_TOPIC_JOURNAL_MAX_BYTES ||
				JSON.stringify(fields.topics?.value) !== JSON.stringify(names)
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"D1 topic bus requires the exact shared runtime choice",
				);
		},
		validateGraph(graph) {
			const declared = Object.entries(graph.nodes)
				.filter(([, node]) => node.declaration.kind === "topic")
				.map(([name]) => name)
				.sort();
			if (
				declared.length !== allNames.length ||
				declared.some((name, index) => name !== allNames[index])
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic bus names must match all declared topics",
				);
		},
		build(input) {
			const owner = groupFor(input.declaration.name)?.[0];
			if (owner === undefined)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic bus owner is missing",
				);
			if (input.declaration.name !== owner) {
				const primary = input.priorPrimitives?.[owner];
				if (primary?.Type !== "Cloudflare.D1Database")
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"Topic bus owner database is missing",
					);
				return Effect.succeed({
					primary,
					resources: [],
					sharedPrimitive: owner,
					boundDependencies: [],
				});
			}
			return Effect.gen(function* () {
				const primary = yield* Database(owner, {
					readReplication: { mode: "disabled" },
				});
				return { primary, resources: [primary], boundDependencies: [] };
			});
		},
	};
}
