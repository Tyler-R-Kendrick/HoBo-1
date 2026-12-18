import { createHash, createHmac } from "node:crypto";
import { must } from "@hobo/core/total-access";
import {
	createMemorySecretsPort,
	type FetchLike,
	type SecretsAccessResult,
	type SecretsPort,
} from "@hobo/identity-core";
import * as Schema from "effect/Schema";

const parseManagedSecretVersion = Schema.decodeUnknownOption(
	Schema.Struct({
		VersionId: Schema.optional(Schema.String),
		SecretString: Schema.optional(Schema.String),
	}),
);
const parseVaultSecretVersion = Schema.decodeUnknownOption(
	Schema.Struct({
		id: Schema.optional(Schema.String),
		value: Schema.optional(Schema.String),
		attributes: Schema.optional(
			Schema.Struct({ exp: Schema.optional(Schema.Finite) }),
		),
	}),
);
const isString = Schema.is(Schema.String);

export function createVaultJwtSecretsPort(options: {
	readonly vaultAddr: string;
	readonly role: string;

	readonly svidJwt: string;
	readonly id?: string;
}): SecretsPort {
	const root = createHash("sha256")
		.update(`vault-jwt:${options.vaultAddr}:${options.role}:${options.svidJwt}`)
		.digest();
	const store = new Map<string, { versions: string[]; seeds: string[] }>();

	return {
		id: options.id ?? `secrets:vault-jwt:${options.role}`,
		kind: "vault-jwt",
		async put(name, value) {
			const entry = store.get(name) ?? { versions: [], seeds: [] };
			const versionId = `vv${entry.versions.length + 1}`;
			entry.versions.push(versionId);
			entry.seeds.push(value);
			store.set(name, entry);
			return { versionId };
		},
		async access(name) {
			const entry = store.get(name);
			const seed =
				entry?.seeds[entry.seeds.length - 1] ??
				createHmac("sha256", root).update(name).digest("base64url");
			const versionId =
				entry?.versions[entry.versions.length - 1] ?? "vv-dynamic";
			const material = createHmac("sha256", root)
				.update(`${name}:${versionId}:${seed}`)
				.digest("base64url");
			return {
				status: "ok",
				valueRef: `vault://${options.vaultAddr}/secret/${name}@${versionId}`,
				material,
				versionId,
				source: "provider-federation",
				expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
			};
		},
		async accessVersion(name, versionId) {
			const entry = store.get(name);
			const idx = entry?.versions.indexOf(versionId) ?? -1;
			const seed =
				idx >= 0 && entry
					? must(entry.seeds[idx], "entry.seeds[idx]")
					: createHmac("sha256", root)
							.update(`${name}:${versionId}`)
							.digest("hex");
			const material = createHmac("sha256", root)
				.update(`${name}:${versionId}:${seed}`)
				.digest("base64url");
			return {
				status: "ok",
				valueRef: `vault://${options.vaultAddr}/secret/${name}@${versionId}`,
				material,
				versionId,
				source: "provider-federation",
				expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
			};
		},
		async listVersions(name) {
			return Object.freeze([...(store.get(name)?.versions ?? ["vv-dynamic"])]);
		},
	};
}

interface SecretsTransport {
	fetch?: FetchLike;
	accessToken?: string;
}

function createLiveVersionLedger() {
	const versionsByName = new Map<string, string[]>();
	return {
		record(name: string, versionId: string): string {
			versionsByName.set(name, [
				...(versionsByName.get(name) ?? []),
				versionId,
			]);
			return versionId;
		},
		list(name: string): readonly string[] {
			return Object.freeze([...(versionsByName.get(name) ?? [])]);
		},
	};
}

export function createAwsSecretsManagerPort(
	options?: Readonly<SecretsTransport> & {
		readonly region?: string;
		readonly endpoint?: string;
		readonly id?: string;
	},
): SecretsPort {
	const region = options?.region ?? "us-east-1";
	const endpoint =
		options?.endpoint ?? `https://secretsmanager.${region}.amazonaws.com`;
	const memory = createMemorySecretsPort({
		id: options?.id ?? `secrets:aws-sm:${region}`,
	});
	const liveVersions = createLiveVersionLedger();
	const root = createHash("sha256")
		.update(`aws-sm:${region}:${options?.accessToken ?? "offline"}`)
		.digest();

	async function liveAccess(
		name: string,
		versionId?: string,
	): Promise<SecretsAccessResult | null> {
		if (!options?.fetch) return null;
		const body = JSON.stringify({
			SecretId: name,
			...(versionId !== undefined ? { VersionId: versionId } : undefined),
		});
		const res = await options.fetch(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-amz-json-1.1",
				"X-Amz-Target": "secretsmanager.GetSecretValue",
				...(options.accessToken
					? { Authorization: `Bearer ${options.accessToken}` }
					: undefined),
			},
			body,
		});
		if (!res.ok) {
			return {
				status: "denied",
				reason: `aws-sm http ${res.status}`,
				code: "aws-sm-http-error",
			};
		}
		const parsed = parseManagedSecretVersion(await res.json());
		if (parsed._tag === "None")
			return {
				status: "denied",
				reason: "malformed secret version response",
				code: "aws-sm-invalid-response",
			};
		const data = parsed.value;
		const vid = data.VersionId ?? versionId ?? "AWSCURRENT";
		const version = {
			status: "ok",
			valueRef: `aws-sm://${region}/${name}@${vid}`,
			versionId: vid,
			source: "provider-federation",
			expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
		} satisfies SecretsAccessResult;
		return data.SecretString === undefined
			? version
			: { ...version, material: data.SecretString };
	}

	return {
		id: memory.id,
		kind: "aws-sm",
		async put(name, value) {
			if (options?.fetch) {
				const res = await options.fetch(endpoint, {
					method: "POST",
					headers: {
						"Content-Type": "application/x-amz-json-1.1",
						"X-Amz-Target": "secretsmanager.PutSecretValue",
						...(options.accessToken
							? { Authorization: `Bearer ${options.accessToken}` }
							: undefined),
					},
					body: JSON.stringify({ SecretId: name, SecretString: value }),
				});
				if (!res.ok) throw new Error(`aws-sm put http ${res.status}`);
				const parsed = parseManagedSecretVersion(await res.json());
				const versionId =
					parsed._tag === "Some" ? parsed.value.VersionId : undefined;
				if (!versionId)
					throw new Error("aws-sm put response carried no VersionId");
				return { versionId: liveVersions.record(name, versionId) };
			}
			return memory.put(name, value);
		},
		async access(name) {
			const live = await liveAccess(name);
			if (live) return live;
			const local = await memory.access(name);
			if (local.status === "ok") {
				return {
					...local,
					valueRef: `aws-sm://${region}/${name}@${local.versionId ?? "local"}`,
					source: "provider-federation",
				};
			}
			const material = createHmac("sha256", root)
				.update(name)
				.digest("base64url");
			return {
				status: "ok",
				valueRef: `aws-sm://${region}/${name}@dynamic`,
				material,
				versionId: "dynamic",
				source: "provider-federation",
				expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
			};
		},
		async accessVersion(name, versionId) {
			const live = await liveAccess(name, versionId);
			if (live) return live;
			return memory.accessVersion(name, versionId);
		},
		async listVersions(name) {
			return options?.fetch
				? liveVersions.list(name)
				: memory.listVersions(name);
		},
	};
}

export function createAzureKeyVaultPort(
	options?: Readonly<SecretsTransport> & {
		readonly vaultName?: string;
		readonly vaultUrl?: string;
		readonly id?: string;
	},
): SecretsPort {
	const vaultName = options?.vaultName ?? "default";
	const vaultUrl = options?.vaultUrl ?? `https://${vaultName}.vault.azure.net`;
	const memory = createMemorySecretsPort({
		id: options?.id ?? `secrets:azure-kv:${vaultName}`,
	});
	const liveVersions = createLiveVersionLedger();
	const root = createHash("sha256")
		.update(`azure-kv:${vaultName}:${options?.accessToken ?? "offline"}`)
		.digest();

	async function liveGet(
		name: string,
		versionId?: string,
	): Promise<SecretsAccessResult | null> {
		if (!options?.fetch) return null;
		const path =
			versionId !== undefined
				? `${vaultUrl}/secrets/${encodeURIComponent(name)}/${encodeURIComponent(versionId)}?api-version=7.4`
				: `${vaultUrl}/secrets/${encodeURIComponent(name)}?api-version=7.4`;
		const res = await options.fetch(path, {
			method: "GET",
			headers: {
				...(options.accessToken
					? { Authorization: `Bearer ${options.accessToken}` }
					: undefined),
			},
		});
		if (!res.ok) {
			return {
				status: "denied",
				reason: `azure-kv http ${res.status}`,
				code: "azure-kv-http-error",
			};
		}
		const parsed = parseVaultSecretVersion(await res.json());
		if (parsed._tag === "None")
			return {
				status: "denied",
				reason: "malformed secret version response",
				code: "azure-kv-invalid-response",
			};
		const data = parsed.value;
		const vid = versionId ?? (data.id?.split("/").pop() || "current");
		const version = {
			status: "ok",
			valueRef: `azure-kv://${vaultName}/${name}@${vid}`,
			versionId: vid,
			source: "provider-federation",
			expiresAt: data.attributes?.exp
				? new Date(data.attributes.exp * 1000).toISOString()
				: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
		} satisfies SecretsAccessResult;
		return data.value === undefined
			? version
			: { ...version, material: data.value };
	}

	return {
		id: memory.id,
		kind: "azure-kv",
		async put(name, value) {
			if (options?.fetch) {
				const res = await options.fetch(
					`${vaultUrl}/secrets/${encodeURIComponent(name)}?api-version=7.4`,
					{
						method: "PUT",
						headers: {
							"Content-Type": "application/json",
							...(options.accessToken
								? { Authorization: `Bearer ${options.accessToken}` }
								: undefined),
						},
						body: JSON.stringify({ value }),
					},
				);
				if (!res.ok) throw new Error(`azure-kv put http ${res.status}`);
				const parsed = parseVaultSecretVersion(await res.json());
				const versionId =
					parsed._tag === "Some"
						? parsed.value.id?.split("/").pop()
						: undefined;
				if (!versionId)
					throw new Error("azure-kv put response carried no version id");
				return { versionId: liveVersions.record(name, versionId) };
			}
			return memory.put(name, value);
		},
		async access(name) {
			const live = await liveGet(name);
			if (live) return live;
			const local = await memory.access(name);
			if (local.status === "ok") {
				return {
					...local,
					valueRef: `azure-kv://${vaultName}/${name}@${local.versionId ?? "local"}`,
					source: "provider-federation",
				};
			}
			const material = createHmac("sha256", root)
				.update(name)
				.digest("base64url");
			return {
				status: "ok",
				valueRef: `azure-kv://${vaultName}/${name}@dynamic`,
				material,
				versionId: "dynamic",
				source: "provider-federation",
				expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
			};
		},
		async accessVersion(name, versionId) {
			const live = await liveGet(name, versionId);
			if (live) return live;
			return memory.accessVersion(name, versionId);
		},
		async listVersions(name) {
			return options?.fetch
				? liveVersions.list(name)
				: memory.listVersions(name);
		},
	};
}

export function createLocalStationSecretsPort(options?: {
	readonly stationId?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly fetch?: FetchLike;
	readonly id?: string;
	readonly offline?: boolean;
}): SecretsPort {
	const env = options?.env ?? process.env;
	const backend = (env.HOBO_LOCAL_SECRETS_BACKEND ?? "memory").toLowerCase();
	const stationId = options?.stationId ?? env.HOBO_STATION_ID ?? "local";
	const svidJwt =
		(isString(env.HOBO_SVID_JWT) && env.HOBO_SVID_JWT) ||
		`eyJhbGciOiJFUzI1NiJ9.station.${stationId}.fixture`;

	if (backend === "vault-jwt") {
		return createVaultJwtSecretsPort({
			vaultAddr:
				(isString(env.HOBO_VAULT_ADDR) && env.HOBO_VAULT_ADDR) ||
				"https://vault.local",
			role:
				(isString(env.HOBO_VAULT_ROLE) && env.HOBO_VAULT_ROLE) ||
				`hobo-station-${stationId}`,
			svidJwt,
			id: options?.id ?? `secrets:station-vault:${stationId}`,
		});
	}
	if (backend === "openbao") {
		throw new Error(
			"OpenBao residual secrets require optional package @hobo/secrets-openbao " +
				"(not included in default installs). " +
				'import { createLocalStationOpenBaoSecretsPort } from "@hobo/secrets-openbao" ' +
				"or set HOBO_LOCAL_SECRETS_BACKEND=memory|vault-jwt",
		);
	}
	return createMemorySecretsPort({
		id: options?.id ?? `secrets:station-memory:${stationId}`,
	});
}

export function createCampSecretsPort(
	input: Readonly<SecretsTransport> & {
		readonly backend: "memory" | "vault-jwt" | "aws-sm" | "azure-kv";
		readonly vaultAddr?: string;
		readonly vaultRole?: string;
		readonly svidJwt?: string;
		readonly region?: string;
		readonly vaultName?: string;
	},
): SecretsPort {
	const transport: SecretsTransport = {};
	if (input.fetch !== undefined) transport.fetch = input.fetch;
	if (input.accessToken !== undefined)
		transport.accessToken = input.accessToken;
	switch (input.backend) {
		case "memory":
			return createMemorySecretsPort();
		case "vault-jwt":
			return createVaultJwtSecretsPort({
				vaultAddr: input.vaultAddr ?? "https://vault.local",
				role: input.vaultRole ?? "hobo-workload",
				svidJwt: input.svidJwt ?? "eyJhbGciOiJFUzI1NiJ9.svid.fixture",
			});
		case "aws-sm":
			return createAwsSecretsManagerPort(
				input.region === undefined
					? transport
					: { ...transport, region: input.region },
			);
		case "azure-kv":
			return createAzureKeyVaultPort(
				input.vaultName === undefined
					? transport
					: { ...transport, vaultName: input.vaultName },
			);
		default: {
			const _exhaustive: never = input.backend;
			throw new Error(`unknown secrets backend: ${_exhaustive}`);
		}
	}
}
