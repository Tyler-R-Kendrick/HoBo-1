import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { YardStageError } from "@hobo/yards";
import { describe, expect, it } from "vitest";
import { mapStageToDopplerConfig } from "../src/index.js";

interface Interaction {
	readonly description: string;
	readonly request: {
		readonly body: {
			readonly stage: string;
			readonly stageConfigMap?: Readonly<Record<string, string>>;
		};
	};
	readonly response: {
		readonly status: number;
		readonly body:
			| { readonly config: string }
			| { readonly code: YardStageError["code"] };
	};
}

const here = path.dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(
		path.join(here, "..", "contracts", "pacts", "doppler-alchemy.pact.json"),
		"utf8",
	),
) as { interactions: Interaction[] };

function replay(input: {
	readonly stage: string;
	readonly stageConfigMap?: Readonly<Record<string, string>>;
}) {
	try {
		return {
			status: 200,
			body: {
				config: mapStageToDopplerConfig(input.stage, input.stageConfigMap),
			},
		};
	} catch (error) {
		if (error instanceof YardStageError)
			return { status: 422, body: { code: error.code } };
		throw error;
	}
}

describe("doppler stage config pact", () => {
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
