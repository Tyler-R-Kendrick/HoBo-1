import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	describeFleetClusterTopology,
	type FleetClusterTopology,
	type FleetClusterTopologyInput,
	HoboClusterConfigError,
} from "../src/index.js";

interface Interaction {
	readonly description: string;
	readonly request: { readonly body: FleetClusterTopologyInput };
	readonly response: {
		readonly status: number;
		readonly body:
			| FleetClusterTopology
			| { readonly code: HoboClusterConfigError["code"] };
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
			"effect-cluster-alchemy.pact.json",
		),
		"utf8",
	),
) as { interactions: Interaction[] };

function replay(input: FleetClusterTopologyInput) {
	try {
		return { status: 200, body: describeFleetClusterTopology(input) };
	} catch (error) {
		if (error instanceof HoboClusterConfigError)
			return { status: 422, body: { code: error.code } };
		throw error;
	}
}

describe("effect-cluster topology pact", () => {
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
