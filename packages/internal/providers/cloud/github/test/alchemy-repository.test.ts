import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import {
	assertAllowedGitHubResourceKind,
	createHoboGitHubAppCredentialsLayer,
	declareHoboGitHubRepositoryStack,
	GitHub,
} from "../src/alchemy.js";

describe("@hobo/cloud-github/alchemy (@alchemy.run/github through the GitHub App)", () => {
	it("authenticates @alchemy.run/github exclusively via GitHub App owner:// credentials and refuses secret/variable resources", async () => {
		const credentialsLayer = await Effect.runPromise(
			createHoboGitHubAppCredentialsLayer({
				appId: "998877",
				installationId: 445566,
				privateKeyLocator: "owner://HOBO_GITHUB_APP_PRIVATE_KEY",
				resolveCredential: async (locator) => {
					if (locator === "owner://HOBO_GITHUB_APP_PRIVATE_KEY") {
						return "synthetic-app-key-pem-material";
					}
					throw new Error(`unexpected locator ${locator}`);
				},
			}),
		);
		expect(credentialsLayer).toBeDefined();

		for (const forbidden of [
			"Secret",
			"Secrets",
			"Variable",
			"Variables",
			"PersonalAccessToken",
		]) {
			expect(() => assertAllowedGitHubResourceKind(forbidden)).toThrow();
		}

		expect(GitHub.fromApp).toBeTypeOf("function");
		const exportedKeys = new Set(Object.keys(GitHub));
		for (const forbiddenExport of [
			"fromToken",
			"fromEnv",
			"GitHubEnv",
			"PersonalAccessToken",
			"PersonalAccessTokenProvider",
			"Secret",
			"SecretProvider",
			"Secrets",
			"Variable",
			"VariableProvider",
			"Variables",
			"webhookSecretEnvName",
		]) {
			expect(exportedKeys.has(forbiddenExport)).toBe(false);
		}

		const stackProgram = declareHoboGitHubRepositoryStack({
			repositoryId: "HoboRepo",
			owner: "Hobo-Labs",
			name: "HoBo",
			visibility: "private",
			defaultBranch: "main",
			webhookId: "HoboCiHook",
			webhookUrl: "https://relay.example.test/webhook",
			webhookSigningSecret: Redacted.make("synthetic-webhook-hmac-key"),
			branchProtectionId: "MainProtection",
			protectedBranchPattern: "main",
		});
		expect(stackProgram).toBeDefined();
	});
});
