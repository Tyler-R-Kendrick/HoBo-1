import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

export interface HoboBetterAuthResolvedConfig {
	readonly signingSecret: Redacted.Redacted<string>;
	readonly baseUrl: string;
	readonly basePath: string;
	readonly trustedOrigins: readonly string[];
	readonly githubAppOAuth: Option.Option<{
		readonly clientId: string;
		readonly clientSecret: Redacted.Redacted<string>;
	}>;
}

export const readHoboBetterAuthConfig: Effect.Effect<
	HoboBetterAuthResolvedConfig,
	Config.ConfigError
> = Effect.gen(function* () {
	const signingSecret = yield* Config.Redacted("HOBO_AUTH_SECRET");
	const baseUrl = yield* Config.String("HOBO_AUTH_BASE_URL");
	const basePath = yield* Config.String("HOBO_AUTH_BASE_PATH").pipe(
		Config.withDefault("/api/auth"),
	);
	const trustedRaw = yield* Config.option(
		Config.String("HOBO_AUTH_TRUSTED_ORIGINS"),
	);
	const trustedOrigins = Option.match(trustedRaw, {
		onNone: () => [baseUrl],
		onSome: (raw) => {
			const parsed = raw
				.split(",")
				.map((entry) => entry.trim())
				.filter((entry) => entry.length > 0);
			return parsed.length > 0 ? parsed : [baseUrl];
		},
	});
	const githubClientId = yield* Config.option(
		Config.String("HOBO_AUTH_GITHUB_APP_CLIENT_ID"),
	);
	const githubClientSecret = yield* Config.option(
		Config.Redacted("HOBO_AUTH_GITHUB_APP_CLIENT_SECRET"),
	);
	const githubAppOAuth =
		Option.isSome(githubClientId) && Option.isSome(githubClientSecret)
			? Option.some({
					clientId: githubClientId.value,
					clientSecret: githubClientSecret.value,
				})
			: Option.none();
	return {
		signingSecret,
		baseUrl,
		basePath,
		trustedOrigins,
		githubAppOAuth,
	};
});
