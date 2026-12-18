import { describe, expect, it } from "vitest";
import {
	createHoboDopplerSecrets,
	mapStageToDopplerConfig,
} from "../src/index.js";

describe("@hobo/secrets-doppler", () => {
	it("maps stages to Doppler configs", () => {
		expect(mapStageToDopplerConfig("prod")).toBe("prd");
		expect(mapStageToDopplerConfig("staging")).toBe("stg");
		expect(mapStageToDopplerConfig("pr-12")).toBe("dev");
		expect(mapStageToDopplerConfig("pr-12", { "pr-12": "preview" })).toBe(
			"preview",
		);
		expect(() => mapStageToDopplerConfig("INVALID_STAGE")).toThrow(
			"invalid stage name",
		);
	});

	it("constructs stage-aware Doppler secrets with ProcessEnv disabled by default", () => {
		const entries = createHoboDopplerSecrets({ project: "hobo-auth" });
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			_tag: "alchemy/SecretProvider::ProcessEnv",
		});
		expect(entries[1]).toMatchObject({
			_tag: "alchemy/SecretProvider::Doppler",
		});
	});
});
