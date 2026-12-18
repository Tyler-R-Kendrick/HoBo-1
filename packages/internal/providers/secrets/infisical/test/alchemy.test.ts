import { describe, expect, it } from "vitest";
import {
	createHoboInfisicalSecrets,
	mapStageToInfisicalEnvironment,
} from "../src/alchemy.js";

describe("@hobo/secrets-infisical/alchemy", () => {
	it("maps stages to Infisical environments", () => {
		expect(mapStageToInfisicalEnvironment("prod")).toBe("prod");
		expect(mapStageToInfisicalEnvironment("staging")).toBe("staging");
		expect(mapStageToInfisicalEnvironment("pr-42")).toBe("dev");
		expect(mapStageToInfisicalEnvironment("dev_alice")).toBe("dev");
		expect(
			mapStageToInfisicalEnvironment("pr-42", { "pr-42": "preview" }),
		).toBe("preview");
		expect(() => mapStageToInfisicalEnvironment("INVALID_STAGE")).toThrow(
			"invalid stage name",
		);
	});

	it("constructs stage-aware Infisical secrets with ProcessEnv disabled by default", () => {
		const entries = createHoboInfisicalSecrets({
			project: "hobo-ci",
			path: "/runners",
		});
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			_tag: "alchemy/SecretProvider::ProcessEnv",
		});
		expect(entries[1]).toMatchObject({
			_tag: "alchemy/SecretProvider::Infisical",
		});
	});
});
