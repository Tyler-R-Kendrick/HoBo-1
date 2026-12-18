import { readFileSync } from "node:fs";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { parsePactDocument, verifyPact } from "@hobo/testing-contract-harness";
import { expect, it } from "vitest";
import { ProviderSecretSchemeSchema } from "../src/_generated/provider_secret_schemes_pb.js";
import {
	providerSecretLocatorSchemes,
	tryParseSecretRef,
} from "../src/index.js";

it("verifies the signing consumer's locator contract", async () => {
	const pact = parsePactDocument(
		JSON.parse(
			readFileSync(
				new URL("../contracts/pacts/locator.pact.json", import.meta.url),
				"utf8",
			),
		),
	);
	const result = await verifyPact(pact, {
		name: "ProviderSecretLocators",
		handle(request) {
			const ref = tryParseSecretRef(
				decodeURIComponent(request.path.slice("/locator/".length)),
			);
			return ref
				? {
						status: 200,
						body: {
							scheme: ref.scheme,
							...(ref.field === undefined ? undefined : { field: ref.field }),
						},
					}
				: { status: 422, body: {} };
		},
	});
	expect(result.failures).toEqual([]);
});

it("round-trips each registered scheme and its fragment policy", () => {
	for (const [scheme, allowsFieldSelector] of providerSecretLocatorSchemes()) {
		const row = create(ProviderSecretSchemeSchema, {
			scheme,
			allowsFieldSelector,
		});
		expect(
			fromBinary(
				ProviderSecretSchemeSchema,
				toBinary(ProviderSecretSchemeSchema, row),
			),
		).toEqual(row);
		expect(tryParseSecretRef(`${scheme}://team/key#field`) !== undefined).toBe(
			allowsFieldSelector,
		);
	}
});

it("keeps a consumer's scheme extensions private to that consumer", () => {
	const installed = providerSecretLocatorSchemes();
	installed.set("private-custody", true);
	expect(tryParseSecretRef("private-custody://tenant/entry")).toBeUndefined();
	expect(providerSecretLocatorSchemes().has("private-custody")).toBe(false);
});
