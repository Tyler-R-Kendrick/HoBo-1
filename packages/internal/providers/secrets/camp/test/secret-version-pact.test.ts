import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createAwsSecretsManagerPort } from "../src/index.js";

const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/secret-version.pact.json", import.meta.url),
		"utf8",
	),
);
it("honors the brokered transport's Pact refusal", async () => {
	const interaction = pact.interactions[0];
	const port = createAwsSecretsManagerPort({
		fetch: async (url, init) => {
			expect(new URL(url).pathname).toBe(interaction.request.path);
			expect(init?.method).toBe(interaction.request.method);
			expect(JSON.parse(init?.body ?? "null")).toEqual(
				interaction.request.body,
			);
			return {
				ok: false,
				status: interaction.response.status,
				json: async () => ({}),
				text: async () => "",
			};
		},
	});
	expect(await port.access(interaction.request.body.SecretId)).toEqual({
		status: "denied",
		reason: "aws-sm http 403",
		code: "aws-sm-http-error",
	});
});
