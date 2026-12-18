import { Database } from "@alchemy.run/cloudflare/D1/Database";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import * as Effect from "effect/Effect";

function cloudflareD1Document() {
	return Object.freeze({
		provider: "cloudflare",
		option: "d1-document",
		config: Object.freeze({ profile: "data.document/v1" }),
	});
}

export function withCloudflareD1Document<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"data",
		"D1 document",
		cloudflareD1Document(),
	);
}

export function cloudflareD1DocumentMapper<
	Entrypoint,
	Requirements,
>(): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: ["Cloudflare.D1Database"],
		operations: ["read", "write"],
		annotations: ["cloudflare:d1-document"],
		bindsEntrypoint: false,
		limitations: [
			"Atomic document reads and writes require an authorized D1 executor and an application host; query and administration are unsupported.",
			"The host must reconcile unknown write outcomes. Supplied pricing must include D1 storage and requests; individual calls do not perform budget admission.",
		],
		validate(input) {
			const annotation = input.declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				Object.keys(input.dependencyDeclarations).length !== 0 ||
				input.declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "d1-document" ||
				!fields ||
				Object.keys(fields).length !== 1 ||
				fields.profile?.value !== "data.document/v1"
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"D1 documents require the explicit document runtime choice and no dependencies",
				);
		},
		build(input) {
			return Effect.gen(function* () {
				const primary = yield* Database(input.declaration.name, {
					readReplication: { mode: "disabled" },
				});
				return { primary, resources: [primary], boundDependencies: [] };
			});
		},
	};
	return Object.freeze(mapper);
}
