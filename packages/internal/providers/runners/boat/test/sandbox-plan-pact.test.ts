import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	type BoatCiCdSandboxInput,
	type BoatCiCdSandboxPlan,
	planBoatCiCdSandbox,
} from "../src/index.js";

interface Interaction {
	readonly description: string;
	readonly request: { readonly body: BoatCiCdSandboxInput };
	readonly response: {
		readonly status: number;
		readonly body: BoatCiCdSandboxPlan;
	};
}

const here = path.dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(
		path.join(here, "..", "contracts", "pacts", "boat-alchemy.pact.json"),
		"utf8",
	),
) as { interactions: Interaction[] };

function replay(input: BoatCiCdSandboxInput) {
	return { status: 200, body: planBoatCiCdSandbox(input) };
}

describe("boat sandbox plan pact", () => {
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
