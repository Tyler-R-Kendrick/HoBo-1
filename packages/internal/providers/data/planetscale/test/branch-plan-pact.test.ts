import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { YardStageError } from "@hobo/yards";
import { describe, expect, it } from "vitest";
import {
	type PlanetscalePostgresBranchPlan,
	type PlanetscalePostgresStackSpec,
	planPlanetscalePostgresBranch,
} from "../src/index.js";

interface Interaction {
	readonly description: string;
	readonly request: { readonly body: PlanetscalePostgresStackSpec };
	readonly response: {
		readonly status: number;
		readonly body:
			| PlanetscalePostgresBranchPlan
			| { readonly code: YardStageError["code"] };
	};
}

const here = path.dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(
		path.join(
			here,
			"..",
			"contracts",
			"pacts",
			"planetscale-alchemy.pact.json",
		),
		"utf8",
	),
) as { interactions: Interaction[] };

function replay(input: PlanetscalePostgresStackSpec) {
	try {
		return { status: 200, body: planPlanetscalePostgresBranch(input) };
	} catch (error) {
		if (error instanceof YardStageError)
			return { status: 422, body: { code: error.code } };
		throw error;
	}
}

describe("planetscale branch plan pact", () => {
	it.each(
		pact.interactions.map(
			(interaction) => [interaction.description, interaction] as const,
		),
	)("%s", (_description, interaction) => {
		expect(replay(interaction.request.body)).toEqual({
			status: interaction.response.status,
			body: interaction.response.body,
		});
	});
});
