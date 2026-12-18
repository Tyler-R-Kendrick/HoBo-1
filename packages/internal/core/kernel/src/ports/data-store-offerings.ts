import { CoreParseError } from "../errors.js";
import { cloneAsJson, isJsonString, type JsonValue } from "../json.js";
import { deepFreeze, enumValue, expectObject } from "../parse-utils.js";
import {
	matchResourceOfferings,
	type OfferingFidelity,
	type OfferingStability,
	type ResourceOffering,
	type ResourceOfferingMatch,
	type ResourceOfferingProfile,
	type ResourceOfferingRequest,
	type ResourceOfferingResolveResult,
	resolveResourceOfferings,
} from "./offering-resolution.js";

export type DataStoreOfferingId =
	| "sql.relational"
	| "sql.transactions"
	| "kv.point"
	| "blob.object"
	| "journal.event-stream"
	| "cdc.stream"
	| "replica.read"
	| "backup.pitr"
	| "migrate.dual-write"
	| "observe.lag"
	// Topology a standby/failover policy negotiates on.
	| "replica.multi-region"
	| "write.multi-writer"
	| "ha.failover"
	| "replicate.logical-publish"
	| "replicate.logical-subscribe"
	| "pool.transaction"
	| "auth.password"
	| "auth.identity-token"
	| "tls.public-ca";

export type DataStoreProvider = string;

export const DATA_STORE_ENGINES = Object.freeze([
	"sqlite",
	"postgres",
	"sqlserver",
	"mysql",
	"mongodb",
	"other",
] as const);

export type DataStoreEngine = (typeof DATA_STORE_ENGINES)[number];

export type DataStoreOffering = ResourceOffering<DataStoreOfferingId>;

export type DataStoreProviderProfile = ResourceOfferingProfile<
	DataStoreOfferingId,
	DataStoreProvider
>;

export interface DataStorePortRequest
	extends ResourceOfferingRequest<DataStoreOfferingId> {}

export type DataStoreMatch = ResourceOfferingMatch<DataStoreOfferingId>;

export type DataStoreResolveResult = ResourceOfferingResolveResult<
	DataStoreOfferingId,
	DataStoreProvider
>;

export class DataStoreOfferingParseError extends CoreParseError {
	constructor(
		path: string,
		expected: string,
		received: JsonValue | undefined,
		message?: string,
	) {
		super(
			"HOBO_CORE_DATA_STORE_OFFERING_PARSE",
			path,
			expected,
			received,
			message,
		);
		this.name = "DataStoreOfferingParseError";
	}
}

const OFFERINGS = new Set<DataStoreOfferingId>([
	"sql.relational",
	"sql.transactions",
	"kv.point",
	"blob.object",
	"journal.event-stream",
	"cdc.stream",
	"replica.read",
	"backup.pitr",
	"migrate.dual-write",
	"observe.lag",
	"replica.multi-region",
	"write.multi-writer",
	"ha.failover",
	"replicate.logical-publish",
	"replicate.logical-subscribe",
	"pool.transaction",
	"auth.password",
	"auth.identity-token",
	"tls.public-ca",
]);

export const DATA_STORE_OFFERING_IDS: readonly DataStoreOfferingId[] =
	Object.freeze([...OFFERINGS]);

const STABILITIES = new Set<OfferingStability>([
	"stable",
	"preview",
	"experimental",
]);

const FIDELITIES = new Set<OfferingFidelity>([
	"real",
	"simulated",
	"mocked",
	"camp-only",
]);

export const DEFAULT_DATA_STORE_FALLBACKS: readonly DataStoreOfferingId[] = [
	"journal.event-stream",
	"cdc.stream",
	"migrate.dual-write",
];

export const DATA_STORE_RESOURCE_CLASS = "data-store";

export function parseDataStoreOfferingId(
	value: JsonValue | undefined,
	path = "offeringId",
): DataStoreOfferingId {
	return enumValue(value, OFFERINGS, path, DataStoreOfferingParseError);
}

export function parseDataStoreProvider(
	value: JsonValue | undefined,
	path = "provider",
): DataStoreProvider {
	if (!isJsonString(value) || !/^[^\p{Z}\p{Cc}\uFEFF]+$/u.test(value)) {
		throw new DataStoreOfferingParseError(path, "provider identifier", value);
	}
	return value;
}

export function parseDataStoreOffering(
	value: JsonValue | undefined,
	path = "offering",
): DataStoreOffering {
	const input = expectObject(value, path, DataStoreOfferingParseError);
	return deepFreeze({
		id: parseDataStoreOfferingId(input.id, `${path}.id`),
		stability: parseDataStoreStability(input.stability, `${path}.stability`),
		fidelity: parseDataStoreFidelity(input.fidelity, `${path}.fidelity`),
		features: parseDataStoreFeatures(input.features, `${path}.features`),
	});
}

export function parseDataStoreStability(
	value: JsonValue | undefined,
	path = "stability",
): OfferingStability {
	return enumValue(
		value ?? "stable",
		STABILITIES,
		path,
		DataStoreOfferingParseError,
	);
}

export function parseDataStoreFidelity(
	value: JsonValue | undefined,
	path = "fidelity",
): OfferingFidelity {
	return enumValue(
		value ?? "real",
		FIDELITIES,
		path,
		DataStoreOfferingParseError,
	);
}

/** Trimmed, non-empty feature tokens; an absent list is empty. */
export function parseDataStoreFeatures(
	value: JsonValue | undefined,
	path = "features",
): readonly string[] {
	if (!Array.isArray(value)) return deepFreeze([]);
	return deepFreeze(
		value.map((feature, index) => {
			if (!isJsonString(feature) || feature.trim().length === 0) {
				throw new DataStoreOfferingParseError(
					`${path}[${index}]`,
					"non-empty string",
					feature,
				);
			}
			return feature.trim();
		}),
	);
}

export function parseDataStoreProviderProfile(
	value: JsonValue | undefined,
	path = "profile",
): DataStoreProviderProfile {
	const input = expectObject(value, path, DataStoreOfferingParseError);
	const offerings = (
		Array.isArray(input.offerings)
			? input.offerings
			: fail(path, "offerings array", input.offerings)
	).map((entry, index) =>
		parseDataStoreOffering(entry, `${path}.offerings[${index}]`),
	);
	const ids = new Set(offerings.map((entry) => entry.id));
	if (ids.size !== offerings.length) {
		fail(`${path}.offerings`, "unique offering ids", input.offerings);
	}
	const fallbacks = Array.isArray(input.fallbacks)
		? input.fallbacks.map((entry, index) =>
				parseDataStoreOfferingId(entry, `${path}.fallbacks[${index}]`),
			)
		: [...DEFAULT_DATA_STORE_FALLBACKS];
	return deepFreeze({
		provider: parseDataStoreProvider(input.provider, `${path}.provider`),
		offerings,
		fallbacks: deepFreeze(fallbacks),
	});
}

export function matchDataStoreOfferings(
	profile: DataStoreProviderProfile,
	request: DataStorePortRequest = {},
): DataStoreMatch {
	return matchResourceOfferings(DATA_STORE_RESOURCE_CLASS, profile, request);
}

export function resolveDataStore(
	profiles: readonly DataStoreProviderProfile[],
	request: DataStorePortRequest = {},
): DataStoreResolveResult {
	return resolveResourceOfferings(
		DATA_STORE_RESOURCE_CLASS,
		profiles,
		request,
		{ defaultMissing: ["sql.relational"] },
	);
}

export function dataStoreOffering(
	id: DataStoreOfferingId,
	options: {
		readonly stability?: OfferingStability;
		readonly fidelity?: OfferingFidelity;
		readonly features?: readonly string[];
	} = {},
): DataStoreOffering {
	return deepFreeze({
		id,
		stability: options.stability ?? "stable",
		fidelity: options.fidelity ?? "real",
		features: deepFreeze([...(options.features ?? [])]),
	});
}

function fail<T>(path: string, expected: string, received: T): never {
	throw new DataStoreOfferingParseError(path, expected, cloneAsJson(received));
}
