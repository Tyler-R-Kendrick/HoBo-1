import { Database } from "@alchemy.run/cloudflare/D1/Database";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import * as Effect from "effect/Effect";

function cloudflareD1DurableQueue() {
	return Object.freeze({
		provider: "cloudflare",
		option: "d1-durable-queue",
		config: Object.freeze({ maxLogEvents: 512, maxLogBytes: 262_144 }),
	});
}

export function withCloudflareD1DurableQueue<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"queue",
		"Queue",
		cloudflareD1DurableQueue(),
	);
}

export function cloudflareD1DurableQueueMapper<
	Entrypoint,
	Requirements,
>(): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: ["Cloudflare.D1Database"],
		operations: ["enqueue", "dequeue"],
		annotations: ["cloudflare:d1-durable-queue"],
		bindsEntrypoint: false,
		limitations: [
			"A dedicated D1 database stores the bounded queue journal; a Worker binding requires an explicit host to verify the database and authorize operations.",
			"The host must reconcile unknown operations and compact the bounded journal. Supplied pricing must cover D1 storage and requests; queue calls do not perform budget admission.",
		],
		validate(input) {
			const annotation = input.declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				Object.keys(input.dependencyDeclarations).length !== 0 ||
				input.declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "d1-durable-queue" ||
				!fields ||
				Object.keys(fields).length !== 2 ||
				fields.maxLogEvents?.value !== 512 ||
				fields.maxLogBytes?.value !== 262_144
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"D1 queues require the explicit bounded runtime choice and no dependencies",
				);
		},
		build: (input) =>
			Effect.gen(function* () {
				const primary = yield* Database(input.declaration.name, {
					readReplication: { mode: "disabled" },
				});
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	return Object.freeze(mapper);
}
