/**
 * hobo:secrets residual port (ADR-0113) + resolution ladder (ADR-0027).
 * Preferred paths: bound-resource / provider-federation. Static hatch is last.
 */

import { createHash, randomUUID } from "node:crypto";
import { type ConfigSensitivity, sensitivityForField } from "@hobo/core";
import type { SecretSourceRank } from "./config-types.js";
import type { JsonValue } from "./json.js";

export type SecretsAccessResult =
	| Readonly<{
			status: "ok";
			/** Opaque reference or redacted placeholder — never log this as a secret in production paths that leave the broker. */
			valueRef: string;
			/** Short-lived material for mediated use only. */
			material?: string;
			versionId?: string;
			source: SecretSourceRank;
			expiresAt?: string;
	  }>
	| Readonly<{ status: "denied"; reason: string; code: string }>;

export interface SecretsPort {
	readonly id: string;
	readonly kind: string;
	put(name: string, value: string): Promise<{ versionId: string }>;
	access(name: string): Promise<SecretsAccessResult>;
	accessVersion(name: string, versionId: string): Promise<SecretsAccessResult>;
	listVersions(name: string): Promise<readonly string[]>;
	/**
	 * Write `name` only if it does not exist, atomically on the store's side:
	 * of two concurrent calls for one name, exactly one is `created`. Only a
	 * store that guarantees this offers it; a caller that needs a claim (an
	 * idempotency record for a create that has no server-side idempotency)
	 * refuses a store without it rather than emulating it with read-then-put.
	 */
	createOnly?(name: string, value: string): Promise<SecretsCreateOnlyResult>;
}

/** The outcome of `SecretsPort.createOnly`. */
export type SecretsCreateOnlyResult =
	| { readonly created: true; readonly versionId: string }
	| { readonly created: false };

/** In-memory fixture store for tests / hobo dev (contract-asserted). */
export function createMemorySecretsPort(options?: {
	readonly id?: string;
}): SecretsPort & {
	/** Test-only: inspect without returning raw values in events. */
	readonly names: () => readonly string[];
} {
	const store = new Map<string, { versions: string[]; values: string[] }>();
	return {
		id: options?.id ?? "secrets:memory",
		kind: "memory-fixture",
		async put(name, value) {
			const entry = store.get(name) ?? { versions: [], values: [] };
			const versionId = `v${entry.versions.length + 1}-${createHash("sha256").update(value).digest("hex").slice(0, 8)}`;
			entry.versions.push(versionId);
			entry.values.push(value);
			store.set(name, entry);
			return { versionId };
		},
		async access(name) {
			const entry = store.get(name);
			if (!entry || entry.values.length === 0) {
				return {
					status: "denied",
					reason: `secret ${name} not found`,
					code: "secret-not-found",
				};
			}
			const idx = entry.values.length - 1;
			return {
				status: "ok",
				valueRef: `secref://${name}/${entry.versions[idx]}`,
				material: entry.values[idx],
				versionId: entry.versions[idx],
				source: "provider-federation",
			};
		},
		async accessVersion(name, versionId) {
			const entry = store.get(name);
			if (!entry) {
				return {
					status: "denied",
					reason: `secret ${name} not found`,
					code: "secret-not-found",
				};
			}
			const idx = entry.versions.indexOf(versionId);
			if (idx < 0) {
				return {
					status: "denied",
					reason: `version ${versionId} not found`,
					code: "secret-version-not-found",
				};
			}
			return {
				status: "ok",
				valueRef: `secref://${name}/${versionId}`,
				material: entry.values[idx],
				versionId,
				source: "provider-federation",
			};
		},
		async listVersions(name) {
			return Object.freeze([...(store.get(name)?.versions ?? [])]);
		},
		// One process, one map: the check and the write cannot interleave.
		async createOnly(name, value) {
			if ((store.get(name)?.values.length ?? 0) > 0) return { created: false };
			const versionId = `v1-${createHash("sha256").update(value).digest("hex").slice(0, 8)}`;
			store.set(name, { versions: [versionId], values: [value] });
			return { created: true, versionId };
		},
		names: () => Object.freeze([...store.keys()]),
	};
}

export type FetchLike = (
	input: string,
	init?: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	},
) => Promise<{
	ok: boolean;
	status: number;
	json: () => Promise<JsonValue>;
	text: () => Promise<string>;
}>;

export type LocalStationSecretsContext = {
	readonly stationId: string;
	readonly env: NodeJS.ProcessEnv;
	readonly id?: string;
};
export type LocalStationSecretsFactory = (
	context: LocalStationSecretsContext,
) => SecretsPort;

export function createLocalStationSecretsPort(options?: {
	readonly stationId?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly id?: string;
	readonly providers?: ReadonlyMap<string, LocalStationSecretsFactory>;
}): SecretsPort {
	const env = options?.env ?? process.env;
	const backend = env.HOBO_LOCAL_SECRETS_BACKEND ?? "memory";
	const stationId = options?.stationId ?? env.HOBO_STATION_ID ?? "local";
	const id = options?.id;
	if (backend.toLowerCase() === "memory")
		return createMemorySecretsPort({
			id: id ?? `secrets:station-memory:${stationId}`,
		});
	const create = options?.providers?.get(backend);
	if (!create)
		throw new Error(
			`unregistered Station secrets backend: ${backend}. Import its adapter and pass its factory in providers.`,
		);
	const context = { stationId, env };
	return create(id === undefined ? context : { ...context, id });
}

export function createCampSecretsPort(input: {
	readonly backend: string;
	readonly providers?: ReadonlyMap<string, () => SecretsPort>;
}): SecretsPort {
	if (input.backend === "memory") return createMemorySecretsPort();
	const create = input.providers?.get(input.backend);
	if (!create)
		throw new Error(
			`unregistered Camp secrets backend: ${input.backend}. Import its adapter and pass its factory in providers.`,
		);
	return create();
}

export interface HoboSecretsStore {
	put: (name: string, value: Uint8Array) => Promise<string>;
	access: (name: string) => Promise<{ versionId: string; value: Uint8Array }>;
	accessVersion: (name: string, versionId: string) => Promise<Uint8Array>;
	listVersions: (name: string) => Promise<readonly string[]>;
}

/**
 * WIT-shaped hobo:secrets@0.1.0 store view over a SecretsPort (ADR-0113).
 * Residual managed-store surface only — not the preferred credential path.
 */
export function asHoboSecretsStore(port: SecretsPort): HoboSecretsStore {
	return {
		async put(name, value) {
			const { versionId } = await port.put(
				name,
				Buffer.from(value).toString("utf8"),
			);
			return versionId;
		},
		async access(name) {
			const r = await port.access(name);
			if (r.status !== "ok" || r.material === undefined || !r.versionId) {
				throw new Error(r.status === "denied" ? r.reason : "access failed");
			}
			return {
				versionId: r.versionId,
				value: new Uint8Array(Buffer.from(r.material, "utf8")),
			};
		},
		async accessVersion(name, versionId) {
			const r = await port.accessVersion(name, versionId);
			if (r.status !== "ok" || r.material === undefined) {
				throw new Error(r.status === "denied" ? r.reason : "access failed");
			}
			return new Uint8Array(Buffer.from(r.material, "utf8"));
		},
		async listVersions(name) {
			return port.listVersions(name);
		},
	};
}

export type { ConfigSensitivity } from "@hobo/core";

export type ResolvedConfigEntry = Readonly<{
	name: string;
	source: SecretSourceRank;
	/** Non-secret values only; secrets use placeholder. */
	value?: unknown;
	valueRef?: string;
	versionId?: string;
	/** ADR-0142 classification. */
	sensitivity: ConfigSensitivity;
	/** Agent-safe placeholder when sensitive. */
	placeholder: string;
}>;

export type ResolutionLadderInput = Readonly<{
	name: string;
	sensitivity: ConfigSensitivity;
	preferredSource: SecretSourceRank;
	/** Allowed ranks from policy (deny-ceiling). */
	allowedSources: readonly SecretSourceRank[];
	/** Bound resource token path (no secret). */
	boundToken?: () => Promise<string | undefined>;
	/** Camp non-secret value. */
	campValue?: unknown;
	/** Secrets port for federation / static hatch. */
	secretsPort?: SecretsPort;
	/** Static hatch material (only when preferredSource is static-escape). */
	staticMaterial?: string;
	now?: string;
}>;

/**
 * Ranked resolution ladder (ADR-0027). Never returns plaintext for sensitive
 * fields into agent-facing structures (placeholder + valueRef only).
 */
export async function resolveConfigEntry(
	input: ResolutionLadderInput,
): Promise<
	| Readonly<{ status: "resolved"; entry: ResolvedConfigEntry }>
	| Readonly<{ status: "denied"; reason: string; code: string }>
> {
	const sensitivity = sensitivityForField(input);
	const ranks: SecretSourceRank[] = [
		"bound-resource",
		"provider-federation",
		"camp-value",
		"static-escape",
	];
	// Try from preferred down the ladder, but only allowed ranks.
	const start = ranks.indexOf(input.preferredSource);
	const order = [
		...ranks.slice(Math.max(0, start)),
		...ranks.slice(0, Math.max(0, start)),
	].filter((r) => input.allowedSources.includes(r));

	for (const source of order) {
		if (source === "bound-resource" && input.boundToken) {
			const token = await input.boundToken();
			if (token) {
				return {
					status: "resolved",
					entry: {
						name: input.name,
						source,
						sensitivity,
						valueRef: `tokenref://bound/${input.name}`,
						placeholder:
							sensitivity !== "public"
								? `[REDACTED:bound-resource:${input.name}]`
								: String(token),
						...(sensitivity === "public" ? { value: token } : undefined),
					},
				};
			}
		}
		if (source === "provider-federation" && input.secretsPort) {
			const accessed = await input.secretsPort.access(input.name);
			if (accessed.status === "ok") {
				return {
					status: "resolved",
					entry: {
						name: input.name,
						source,
						sensitivity: "sensitive",
						valueRef: accessed.valueRef,
						versionId: accessed.versionId,
						placeholder: `[REDACTED:provider-federation:${input.name}]`,
						// material stays broker-internal — not on agent-facing entry
					},
				};
			}
		}
		if (source === "camp-value" && input.campValue !== undefined) {
			if (sensitivity === "sensitive") {
				// Sensitive must not come from camp-value.
				continue;
			}
			return {
				status: "resolved",
				entry: {
					name: input.name,
					source,
					sensitivity,
					...(sensitivity === "public"
						? { value: input.campValue }
						: undefined),
					valueRef: `camp://${input.name}`,
					placeholder:
						sensitivity === "public"
							? String(input.campValue)
							: `[REDACTED:camp-value:${input.name}]`,
				},
			};
		}
		if (
			source === "static-escape" &&
			input.preferredSource === "static-escape" &&
			input.staticMaterial
		) {
			const versionId = `static-${randomUUID().slice(0, 8)}`;
			return {
				status: "resolved",
				entry: {
					name: input.name,
					source,
					sensitivity: "sensitive",
					valueRef: `staticref://${input.name}/${versionId}`,
					versionId,
					placeholder: `[REDACTED:static-escape:${input.name}]`,
				},
			};
		}
	}

	return {
		status: "denied",
		reason: `no resolution path for ${input.name}`,
		code: "config-unresolved",
	};
}
