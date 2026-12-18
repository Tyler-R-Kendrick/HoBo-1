import { expect, it } from "vitest";
import { parseCiProjectConfig } from "../src/project-config.js";

it.each([
	{ templates: { shared: {} } },
	{ environments: { local: { extends: "shared" } } },
])("rejects template inheritance in a CI project document", (input) => {
	expect(() => parseCiProjectConfig(JSON.stringify(input))).toThrow(
		"invalid CI project configuration",
	);
});
