import { isYardStage } from "@hobo/yards";
import type { ProviderDetails } from "alchemy/Auth";
import * as AlchemySecrets from "alchemy/Secrets";
import { Stage } from "alchemy/Stage";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import {
	type OwnerCredentialResolver,
	parseOwnerCredentialLocator,
} from "../runners/owner-credentials.js";

export {
	AuthError,
	BetterAuthSessionProfileConfig,
	DopplerProjectProfileConfig,
	HOBO_AUTH_CONFIGURE_METHODS,
	HOBO_AUTH_PROVIDER_NAME,
	HoboAuthCredentialBroker,
	type HoboAuthCredentialBrokerService,
	HoboAuthCredentials,
	HoboAuthCredentialsFromProviderLayer,
	type HoboAuthProfileConfig,
	HoboAuthProfileConfigSchema,
	HoboAuthProviderLayer,
	type HoboAuthResolvedCredentials,
	type HoboBetterAuthDatabaseTarget,
	type HoboSecretStoreKind,
	InfisicalUniversalAuthProfileConfig,
	NeedsReauth,
	OwnerStoreProfileConfig,
	renderHoboAuthProfileDetails,
} from "./auth-provider.js";
export { type OwnerCredentialResolver, Stage };

const ALCHEMY_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export class AlchemyEnvironmentConfigError extends Data.TaggedError(
	"AlchemyEnvironmentConfigError",
)<{
	readonly code: "INVALID_STAGE" | "INVALID_PROFILE" | "OWNER_SECRET_MISSING";
	readonly message: string;
}> {}

export type HoboSecretProvidersSpec = Readonly<{
	readonly kind: "owner-store";
	readonly options: OwnerStoreSecretProviderOptions;
}>;

export function validateAlchemyStage(stage: string): string {
	if (!isYardStage(stage)) {
		throw new AlchemyEnvironmentConfigError({
			code: "INVALID_STAGE",
			message: `invalid Alchemy stage name: ${stage}`,
		});
	}
	return stage;
}

export function validateAlchemyProfile(profile: string): string {
	if (!ALCHEMY_PROFILE_PATTERN.test(profile)) {
		throw new AlchemyEnvironmentConfigError({
			code: "INVALID_PROFILE",
			message: `invalid Alchemy profile name: ${profile}`,
		});
	}
	return profile;
}

export class OwnerStoreSecretProvider extends Data.TaggedClass(
	"hobo/SecretProvider::OwnerStore",
)<{
	readonly layer: AlchemySecrets.SecretsLayer;
}> {}

export interface OwnerStoreSecretProviderOptions {
	readonly keys: Readonly<Record<string, string>>;
	readonly resolveCredential: OwnerCredentialResolver;
	readonly perStageKeys?: (stage: string) => Readonly<Record<string, string>>;
	readonly nonSecretValues?: Readonly<Record<string, string>>;
	readonly perStageNonSecretValues?: (
		stage: string,
	) => Readonly<Record<string, string>>;
}

export function createOwnerStoreConfigLayer(
	options: OwnerStoreSecretProviderOptions,
): Layer.Layer<never, AlchemyEnvironmentConfigError, Stage> {
	return Layer.unwrap(
		Effect.gen(function* () {
			const stage = yield* Stage;
			const mapping =
				options.perStageKeys !== undefined
					? { ...options.keys, ...options.perStageKeys(stage) }
					: options.keys;
			const resolvedEntries: Record<string, string> = {};
			if (options.nonSecretValues !== undefined) {
				Object.assign(resolvedEntries, options.nonSecretValues);
			}
			if (options.perStageNonSecretValues !== undefined) {
				Object.assign(resolvedEntries, options.perStageNonSecretValues(stage));
			}
			for (const [configKey, locator] of Object.entries(mapping)) {
				const validatedLocator = parseOwnerCredentialLocator(locator);
				const secretValue = yield* Effect.tryPromise({
					try: async () => await options.resolveCredential(validatedLocator),
					catch: (cause) =>
						new AlchemyEnvironmentConfigError({
							code: "OWNER_SECRET_MISSING",
							message:
								cause instanceof Error
									? cause.message
									: `failed to resolve ${validatedLocator}`,
						}),
				});
				if (secretValue.trim().length === 0) {
					return yield* new AlchemyEnvironmentConfigError({
						code: "OWNER_SECRET_MISSING",
						message: `owner credential ${validatedLocator} resolved empty`,
					});
				}
				resolvedEntries[configKey] = secretValue;
			}
			return ConfigProvider.layer(ConfigProvider.fromUnknown(resolvedEntries));
		}),
	);
}

export function createOwnerStoreSecretProvider(
	options: OwnerStoreSecretProviderOptions,
): OwnerStoreSecretProvider {
	return new OwnerStoreSecretProvider({
		layer: createOwnerStoreConfigLayer(options),
	});
}

export function createHoboSecretProviders(
	spec: HoboSecretProvidersSpec,
): readonly AlchemySecrets.SecretsEntry[] {
	const ownerEntry = createOwnerStoreSecretProvider(spec.options);
	return [AlchemySecrets.ProcessEnv({ disabled: true }), ownerEntry];
}

export function createSecretlessStackSecrets(
	entries: readonly AlchemySecrets.SecretsEntry[],
): readonly AlchemySecrets.SecretsEntry[] {
	return [AlchemySecrets.ProcessEnv({ disabled: true }), ...entries];
}

export function readRedactedConfigSecret(
	key: string,
): Effect.Effect<Redacted.Redacted<string>, Config.ConfigError> {
	return Config.Redacted(key);
}

export function redactForProfileDetails(value: string): string {
	if (value.length <= 4) return "****";
	return `${value.slice(0, 4)}****`;
}

export function describeHoboAuthProfile(input: {
	readonly profile: string;
	readonly stage: string;
	readonly store: "Infisical" | "Doppler" | "OwnerStore";
	readonly environment: string;
	readonly project: string;
	readonly path: string;
	readonly credentialKeys: readonly string[];
}): ProviderDetails {
	const profile = validateAlchemyProfile(input.profile);
	const stage = validateAlchemyStage(input.stage);
	return {
		lines: [
			{ key: "profile", value: profile },
			{ key: "stage", value: stage },
			{ key: "store", value: input.store },
			{ key: "project", value: input.project },
			{ key: "environment", value: input.environment },
			{ key: "path", value: input.path },
			{ key: "keys", value: input.credentialKeys.join(", ") },
		],
	};
}
