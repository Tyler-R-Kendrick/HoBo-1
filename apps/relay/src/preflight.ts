import { fromJsonString } from "@bufbuild/protobuf";
import { ControlCredentialsSchema, parseConfiguration } from "@hobo/ci-core";
import {
	createControlAuthenticator,
	type RelayOwnerAccount,
} from "@hobo/ci-gh-actions";
import { githubCiProviders } from "@hobo/ci-gh-actions/provider-contracts";
import {
	type ParsedInfisicalBinding,
	parseInfisicalBinding,
	parseInfisicalIdentityId,
} from "@hobo/secrets-infisical";

export {
	acceptRelaySetupValue,
	createInfisicalRelaySetupWriter,
	RELAY_SETUP_ENTRIES,
} from "./relay-setup.js";

import { z } from "zod";
import {
	RELAY_DERIVED_KEYS,
	withDerivedRelayKeys,
} from "./relay-derived-keys.js";
import {
	RELAY_RUNTIME_CONFIG_KEYS,
	RelayRuntimeConfigSchema,
} from "./relay-runtime-config-schema.js";

const ValidatedConfig = RelayRuntimeConfigSchema.brand<"RelayRuntimeConfig">();
export type RelayRuntimeConfig = Readonly<z.infer<typeof ValidatedConfig>>;

export type RelayConfigGaps = Readonly<{
	missing: readonly string[];
	invalid: readonly string[];
}>;

export class RelayRuntimeConfigError extends Error {
	readonly keys: readonly string[];
	readonly gaps: RelayConfigGaps | undefined;
	constructor(
		message: string,
		keys: readonly string[] = [],
		gaps?: RelayConfigGaps,
	) {
		super(keys.length ? `${message}: ${keys.join(", ")}` : message);
		this.name = "RelayRuntimeConfigError";
		this.keys = Object.freeze([...keys]);
		this.gaps =
			gaps === undefined
				? undefined
				: Object.freeze({
						missing: Object.freeze([...gaps.missing]),
						invalid: Object.freeze([...gaps.invalid]),
					});
	}
}

const KNOWN = new Set(RELAY_RUNTIME_CONFIG_KEYS);
const RETIRED_FLEET_VERDICT_KEYS: ReadonlySet<string> = new Set([
	"HOBO_CI_FLEET_REPORTERS_JSON",
	"HOBO_CI_FLEET_VERDICT_SERVING",
	"HOBO_CI_FLEET_VERDICT_DAILY_BLOCK_MINUTES",
]);
const DERIVED: ReadonlySet<string> = new Set(RELAY_DERIVED_KEYS);

function configGaps(
	keys: readonly string[],
	present: Readonly<Record<string, string>>,
): RelayConfigGaps {
	const named = keys.filter((key) => KNOWN.has(key));
	return {
		missing: named.filter(
			(key) => !Object.hasOwn(present, key) && !DERIVED.has(key),
		),
		invalid: named.filter((key) => Object.hasOwn(present, key)),
	};
}

export function parseRelayRuntimeConfig(
	entries: Readonly<Record<string, string>>,
): RelayRuntimeConfig {
	const present = Object.fromEntries(
		Object.entries(entries).filter(
			([key, value]) => value !== "" && !RETIRED_FLEET_VERDICT_KEYS.has(key),
		),
	);
	const unknown = Object.keys(present).filter((key) => !KNOWN.has(key));
	if (unknown.length)
		throw new RelayRuntimeConfigError(
			"the config service holds entries the relay does not use",
			unknown.sort(),
		);
	const parsed = ValidatedConfig.safeParse(withDerivedRelayKeys(present));
	if (!parsed.success) {
		const keys = [
			...new Set(
				parsed.error.issues.map((issue) =>
					issue.path.length ? String(issue.path[0]) : "(document)",
				),
			),
		].sort();
		throw new RelayRuntimeConfigError(
			"invalid relay configuration",
			keys,
			configGaps(keys, present),
		);
	}
	return Object.freeze(parsed.data);
}

export const BUNDLED_STORE_BINDING_FILE = "deploy/secret-store.binding.json";
const BundledBindingSchema = z
	.object({
		kind: z.string(),
		endpoint: z.string(),
		projectId: z.string(),
		environment: z.string(),
		secretPath: z.string(),
		relayIdentityId: z.string(),
	})
	.passthrough();

export type BundledStoreCoordinates = Readonly<{
	binding: ParsedInfisicalBinding;
	identityId: string;
}>;

export function parseBundledStoreCoordinates(
	text: string,
): BundledStoreCoordinates | undefined {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new RelayRuntimeConfigError("invalid bundled store binding");
	}
	const record = BundledBindingSchema.safeParse(json);
	if (!record.success)
		throw new RelayRuntimeConfigError("invalid bundled store binding", [
			BUNDLED_STORE_BINDING_FILE,
		]);
	if (
		record.data.kind !== "infisical-cloud-attach" &&
		record.data.kind !== "infisical-self-hosted"
	)
		return undefined;
	try {
		const binding = parseInfisicalBinding({
			siteUrl: record.data.endpoint,
			projectId: record.data.projectId,
			environment: record.data.environment,
			secretPath: record.data.secretPath,
		});
		const identityId = record.data.relayIdentityId;
		parseInfisicalIdentityId(identityId);
		return Object.freeze({ binding, identityId });
	} catch {
		throw new RelayRuntimeConfigError("invalid bundled store binding", [
			BUNDLED_STORE_BINDING_FILE,
		]);
	}
}

export function relayOwnerAccount(
	controlTokensJson: string,
	accountId: string,
): RelayOwnerAccount | undefined {
	const credentials = fromJsonString(
		ControlCredentialsSchema,
		controlTokensJson,
	).tokens.filter((credential) => credential.accountId === accountId);
	if (credentials.length === 0) return undefined;
	return {
		accountId,
		installationIds: [
			...new Set(credentials.flatMap((entry) => entry.installationIds)),
		],
		scopes: [...new Set(credentials.flatMap((entry) => entry.scopes))],
	};
}

export function relayConfigurationGaps(
	entries: Readonly<Record<string, string>>,
	expectedOrigin: string,
): RelayConfigGaps {
	let config: RelayRuntimeConfig;
	try {
		config = parseRelayRuntimeConfig(entries);
	} catch (error) {
		if (
			error instanceof RelayRuntimeConfigError &&
			error.gaps &&
			(error.gaps.missing.length || error.gaps.invalid.length)
		)
			return error.gaps;
		return { missing: [], invalid: ["(document)"] };
	}
	const invalid: string[] = [];
	try {
		const parsed = parseConfiguration(
			config.HOBO_CI_CONFIG_JSON,
			githubCiProviders,
		);
		if (
			!parsed.accounts.some(
				(account) => account.id === config.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
			)
		)
			invalid.push("HOBO_CI_CONFIG_JSON");
	} catch {
		invalid.push("HOBO_CI_CONFIG_JSON");
	}
	try {
		const credentials = config.HOBO_CI_CONTROL_TOKENS_JSON;
		createControlAuthenticator(credentials);
		const owner = relayOwnerAccount(
			credentials,
			config.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
		);
		if (!owner?.installationIds.length || !owner.scopes.includes("policy:read"))
			invalid.push("HOBO_CI_CONTROL_TOKENS_JSON");
	} catch {
		invalid.push("HOBO_CI_CONTROL_TOKENS_JSON");
	}
	if (config.HOBO_CI_PUBLIC_URL !== expectedOrigin)
		invalid.push("HOBO_CI_PUBLIC_URL");
	return { missing: [], invalid };
}

export {
	type BitwardenBinding,
	bitwardenAudience,
	parseBitwardenBinding,
} from "./bitwarden-binding.js";
export { RELAY_RUNTIME_CONFIG_KEYS } from "./relay-runtime-config-schema.js";
