import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { readHoboBetterAuthConfig } from "../src/alchemy/index.js";

describe("@hobo/identity-better-auth/alchemy configuration", () => {
	it("reads Better Auth Effect Config values with Redacted signing secret and optional GitHub App OAuth", async () => {
		const provider = ConfigProvider.fromUnknown({
			HOBO_AUTH_SECRET: "synthetic-signing-secret-32-bytes-min!",
			HOBO_AUTH_BASE_URL: "https://auth.hobo.test",
			HOBO_AUTH_BASE_PATH: "/api/auth",
			HOBO_AUTH_TRUSTED_ORIGINS:
				"https://auth.hobo.test, https://box2.hobo.test",
			HOBO_AUTH_GITHUB_APP_CLIENT_ID: "Iv23liTestClientId",
			HOBO_AUTH_GITHUB_APP_CLIENT_SECRET: "synthetic-github-app-client-secret",
		});

		const resolved = await Effect.runPromise(
			readHoboBetterAuthConfig.pipe(
				Effect.provideService(ConfigProvider.ConfigProvider, provider),
			),
		);

		expect(String(resolved.signingSecret)).toBe("<redacted>");
		expect(Redacted.value(resolved.signingSecret)).toBe(
			"synthetic-signing-secret-32-bytes-min!",
		);
		expect(resolved.baseUrl).toBe("https://auth.hobo.test");
		expect(resolved.basePath).toBe("/api/auth");
		expect(resolved.trustedOrigins).toEqual([
			"https://auth.hobo.test",
			"https://box2.hobo.test",
		]);
		expect(Option.isSome(resolved.githubAppOAuth)).toBe(true);
		if (Option.isSome(resolved.githubAppOAuth)) {
			expect(resolved.githubAppOAuth.value.clientId).toBe("Iv23liTestClientId");
			expect(String(resolved.githubAppOAuth.value.clientSecret)).toBe(
				"<redacted>",
			);
		}
	});
	it.each([
		{ HOBO_AUTH_BASE_URL: "http://auth.hobo.test" },
		{ HOBO_AUTH_BASE_URL: "https://auth.hobo.test/login" },
		{ HOBO_AUTH_TRUSTED_ORIGINS: "https://*.hobo.test" },
		{ HOBO_AUTH_TRUSTED_ORIGINS: "http://box2.hobo.test" },
		{ HOBO_AUTH_TRUSTED_ORIGINS: "http://localhost:3000" },
		{ HOBO_AUTH_TRUSTED_ORIGINS: "https://box2.hobo.test/login?continue=1" },
	])("refuses an insecure or non-origin HTTP configuration", async (config) => {
		const provider = ConfigProvider.fromUnknown({
			HOBO_AUTH_SECRET: "synthetic-signing-secret-32-bytes-min!",
			HOBO_AUTH_BASE_URL: "https://auth.hobo.test",
			...config,
		});
		await expect(
			Effect.runPromise(
				readHoboBetterAuthConfig.pipe(
					Effect.provideService(ConfigProvider.ConfigProvider, provider),
				),
			),
		).rejects.toThrow(/origin/iu);
	});

	it("allows loopback development origins and normalizes trailing slashes", async () => {
		const provider = ConfigProvider.fromUnknown({
			HOBO_AUTH_SECRET: "synthetic-signing-secret-32-bytes-min!",
			HOBO_AUTH_BASE_URL: "http://127.0.0.1:3000/",
			HOBO_AUTH_TRUSTED_ORIGINS:
				"http://box-b.hobo.localhost:3000/, http://[::1]:3000",
		});
		const resolved = await Effect.runPromise(
			readHoboBetterAuthConfig.pipe(
				Effect.provideService(ConfigProvider.ConfigProvider, provider),
			),
		);
		expect(resolved.baseUrl).toBe("http://127.0.0.1:3000");
		expect(resolved.trustedOrigins).toEqual([
			"http://box-b.hobo.localhost:3000",
			"http://[::1]:3000",
		]);
	});
});
