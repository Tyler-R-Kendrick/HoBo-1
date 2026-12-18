import { validateConfigFields } from "@hobo/core";
import type { ConfigSchema, SecretSourceRank } from "./config-types.js";
import { cloneAsJson, type JsonBag, type JsonObject } from "./json.js";
import {
	createContractAssertedDualFixtures,
	type DualIdentityFixtures,
} from "./migration-dual-fixtures.js";
import {
	createLocalStationSecretsPort,
	type LocalStationSecretsFactory,
	type SecretsPort,
} from "./secrets-port.js";

export type DevConfigFixture = Readonly<{
	/** Schema hash the fixture is asserted against. */
	schemaHash: string;
	campValues: JsonObject;
	secretsPort: SecretsPort;
	/** Bound-resource token factories (short-lived fixtures). */
	boundTokens: Readonly<Record<string, () => Promise<string>>>;
	/** Static hatch materials only when schema explicitly opts in. */
	staticMaterials: Readonly<Record<string, string>>;
	/** Production-like default: forbid static-escape in local parity mode. */
	forbidStaticEscape: boolean;
	allowedSources: readonly SecretSourceRank[];
	/**
	 * Contract-asserted dual identity fixtures for continuous migration offline
	 * (ADR-0070 + ADR-0132). Fidelity remains `simulated` without real IdPs.
	 */
	dualIdentity: DualIdentityFixtures;
}>;

/**
 * Build contract-asserted fixtures from a Bindle config schema.
 * Sensitive fields never receive plaintext defaults into agent-visible maps.
 */
export async function createContractAssertedConfigFixtures(
	schema: ConfigSchema,
	options?: {
		/** Override non-secret camp values. */
		campValues?: JsonObject;
		/** Pre-seed residual secret names (values stay broker-local). */
		seedSecrets?: Readonly<Record<string, string>>;
		/** Allow static-escape for local hatch testing (default false). */
		allowStaticEscape?: boolean;
		/** Tenant for dual identity fixtures. */
		tenant?: string;
		secretsPort?: SecretsPort;
		residualBackend?: string;
		stationId?: string;
		providers?: ReadonlyMap<string, LocalStationSecretsFactory>;
	},
): Promise<DevConfigFixture> {
	validateConfigFields(schema.fields);
	const backend = options?.residualBackend ?? "memory";
	if (
		options?.secretsPort &&
		options.residualBackend !== undefined &&
		options.secretsPort.kind !== options.residualBackend
	) {
		throw new Error(
			"configured residual backend does not match the supplied secrets port",
		);
	}
	const station = {
		stationId: options?.stationId ?? "local",
		env: { HOBO_LOCAL_SECRETS_BACKEND: backend },
		id:
			backend.toLowerCase() === "memory"
				? `secrets:dev-fixture:${schema.schemaHash.slice(0, 16)}`
				: `secrets:dev-fixture:${backend}:${schema.schemaHash.slice(0, 12)}`,
	};
	const secretsPort =
		options?.secretsPort ??
		createLocalStationSecretsPort(
			options?.providers === undefined
				? station
				: { ...station, providers: options.providers },
		);
	const seed = options?.seedSecrets ?? {};
	for (const [name, value] of Object.entries(seed)) {
		await secretsPort.put(name, value);
	}

	const campValues: JsonBag = Object.create(null);
	Object.assign(campValues, options?.campValues);
	const boundTokens: Record<string, () => Promise<string>> =
		Object.create(null);
	const staticMaterials: Record<string, string> = Object.create(null);

	for (const [name, field] of Object.entries(schema.fields)) {
		if (field.sensitivity === "public" && campValues[name] === undefined) {
			if (field.defaultValue !== undefined) {
				campValues[name] = cloneAsJson(field.defaultValue);
			}
		}
		if (field.source === "bound-resource" && field.sensitivity !== "public") {
			boundTokens[name] = async () =>
				`dev-bound-token:${name}:${schema.schemaHash.slice(7, 15)}`;
		}
		if (
			field.source === "static-escape" &&
			options?.allowStaticEscape === true
		) {
			staticMaterials[name] = `dev-static-fixture:${name}`;
		}
	}

	const forbidStaticEscape = options?.allowStaticEscape !== true;
	const allowedSources: SecretSourceRank[] = [
		"bound-resource",
		"provider-federation",
		"camp-value",
		...(forbidStaticEscape ? [] : (["static-escape"] as const)),
	];

	const dualIdentity = createContractAssertedDualFixtures({
		tenant: options?.tenant ?? "tenant-dev",
	});

	return Object.freeze({
		schemaHash: schema.schemaHash,
		campValues: Object.freeze(campValues),
		secretsPort,
		boundTokens: Object.freeze(boundTokens),
		staticMaterials: Object.freeze(staticMaterials),
		forbidStaticEscape,
		allowedSources: Object.freeze(allowedSources),
		dualIdentity,
	});
}
