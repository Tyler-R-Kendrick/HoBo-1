import { describe, expect, it } from "vitest";
import { parseSecretRef, redactSecretRef } from "../src/index.js";

describe("provider secret locators", () => {
	it.each([
		"vault://tenant/database/primary#password",
		"azure-kv://vault/secret/version",
		"aws-sm://us-east-1/hobo-lease-42",
		"gcp-sm://project/secret/version",
		"op://vault/item#credential",
		"infisical://project/prod/api/key",
		"hobo-token://lease/01JABCDE",
	])("accepts %s", (input) => {
		expect(parseSecretRef(input).ref).toBe(input);
	});

	it("keeps fragment handling and redaction specific to the installed scheme", () => {
		expect(() => parseSecretRef("aws-sm://region/secret#field")).toThrow(
			/fragment/u,
		);
		expect(redactSecretRef("vault://tenant/db/key#password")).toBe(
			"vault://tenant/db/…#…",
		);
		expect(() => parseSecretRef("uninstalled://tenant/secret")).toThrow(
			/not registered/u,
		);
	});
});
