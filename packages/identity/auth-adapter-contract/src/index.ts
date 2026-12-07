import {
	isJsonArray,
	isJsonBoolean,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "@hobo/core/json";

export const AUTH_ADAPTER_CONTRACT = "hobo.auth-adapter/v1";

export const AUTH_ADAPTER_HOSTINGS = Object.freeze([
	"hosted",
	"self-hosted",
] as const);

export type AuthAdapterHosting = (typeof AUTH_ADAPTER_HOSTINGS)[number];

export interface AuthAdapterDescriptor {
	readonly contract: typeof AUTH_ADAPTER_CONTRACT;
	readonly id: string;
	readonly displayName: string;
	readonly hosting: AuthAdapterHosting;
	readonly requiredPorts: readonly string[];
	readonly claimsMappingVersion: string;
	readonly supportsOrganizations: boolean;
}

export function parseAuthAdapterDescriptor(
	value: JsonValue,
): AuthAdapterDescriptor {
	if (!isJsonObject(value) || value.contract !== AUTH_ADAPTER_CONTRACT)
		throw new Error("unsupported auth adapter contract");
	const {
		id,
		displayName,
		hosting,
		requiredPorts,
		claimsMappingVersion,
		supportsOrganizations,
	} = value;
	if (!isJsonString(id) || id.length === 0 || id !== id.trim())
		throw new Error("invalid auth adapter id");
	if (!isJsonString(displayName) || !isJsonString(claimsMappingVersion))
		throw new Error("invalid auth adapter descriptor metadata");
	if (hosting !== "hosted" && hosting !== "self-hosted")
		throw new Error("invalid auth adapter hosting");
	if (!isJsonArray(requiredPorts) || !requiredPorts.every(isJsonString))
		throw new Error("invalid required auth adapter ports");
	if (!isJsonBoolean(supportsOrganizations))
		throw new Error("invalid organizations flag");
	return Object.freeze({
		contract: AUTH_ADAPTER_CONTRACT,
		id,
		displayName,
		hosting,
		requiredPorts: Object.freeze([...requiredPorts]),
		claimsMappingVersion,
		supportsOrganizations,
	});
}
