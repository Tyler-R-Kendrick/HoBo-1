import { attachCampToYard, camp, withResolvers } from "../src/index.js";

export function forbiddenCampConfigsDoNotCompile() {
	// @ts-expect-error
	camp("prod", "prod");
	// @ts-expect-error
	camp("prod", { envType: "production", tier: "backend" });
	// @ts-expect-error
	camp("prod", { envType: "production", bindle: {} });
	// @ts-expect-error
	camp("prod", { envType: "production", defaultProvider: {} });
	// @ts-expect-error
	camp("prod", { envType: "production", runtime: ["wasm"] });
	// @ts-expect-error
	camp("prod", { envType: "production", labels: { team: 7 } });
	// @ts-expect-error
	camp("prod", { envType: "production", require: [7] });
	// @ts-expect-error
	camp("prod", { envType: "production", require: "a" });
	camp("prod", {
		envType: "production",
		// @ts-expect-error
		resourceMappings: [{ selector: {}, providerId: "aws" }],
	});
	camp("prod", {
		envType: "production",
		// @ts-expect-error
		resolverConfig: { pins: [{ slot: "kv" }] },
	});
	// @ts-expect-error
	attachCampToYard({ kind: "yard" }, { yardId: "eu", providerId: "aws" });
	// @ts-expect-error
	withResolvers({}, {});
}
