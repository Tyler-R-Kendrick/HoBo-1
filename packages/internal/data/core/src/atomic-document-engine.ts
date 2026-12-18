/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening, anti-slop/no-reflect-apply */
import { types } from "node:util";
import {
	CANONICAL_TYPES,
	type DatasetSchema,
	decodeRecordKey,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	schemaToJson,
} from "./canonical.js";
import { DataCoreError } from "./errors.js";
import { canonicalEncode, type JsonValue, parseJsonText } from "./json.js";
import {
	ENGINE_DECLARATION_CONTRACT,
	type EngineBinding,
	type ReadRequest,
	type WriteRequest,
} from "./spi.js";

export const ATOMIC_DOCUMENT_MAX_RECORD_BYTES = 256 * 1024;
export const ATOMIC_DOCUMENT_MAX_BATCH = 100;
export const ATOMIC_DOCUMENT_MAX_KEY_BYTES = 2048;
export const ATOMIC_DOCUMENT_MAX_BATCH_BYTES = 3 * 1024 * 1024;
const MAX_DOCUMENT_DEPTH = 32;
const MAX_DOCUMENT_NODES = 65536;

export type AtomicDocumentChange =
	| Readonly<{ key: string; value: string }>
	| Readonly<{ key: string; value: undefined }>;

export interface AtomicDocumentExecutor {
	get(key: string): Promise<string | undefined>;
	insertIfAbsent(key: string, value: string): Promise<boolean>;
	transact(changes: readonly AtomicDocumentChange[]): Promise<void>;
}

export class AtomicDocumentOutcomeUnknown extends Error {
	constructor(cause: unknown) {
		super("Document mutation outcome is unknown; reconcile before retrying", {
			cause,
		});
		this.name = "AtomicDocumentOutcomeUnknown";
	}
}

function invalid(message: string): never {
	throw new DataCoreError("INVALID_RECORD", message);
}
function dataField(value: object, name: string, optional = false): unknown {
	const field = Object.getOwnPropertyDescriptor(value, name);
	if (field === undefined && optional) return undefined;
	if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
		return invalid("document request must contain own data fields");
	return field.value;
}
function dataRecord(value: unknown): object {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid("document request must be an own data object");
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		return invalid("document request must be an own data object");
	return value;
}
function snapshotJson(
	value: unknown,
	budget: { nodes: number; bytes: number },
	depth = 0,
	ancestors = new WeakSet<object>(),
): JsonValue {
	budget.nodes++;
	if (budget.nodes > MAX_DOCUMENT_NODES || depth > MAX_DOCUMENT_DEPTH)
		return invalid("document structure exceeds the supported limit");
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		budget.bytes += Buffer.byteLength(value, "utf8");
		if (budget.bytes > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
			return invalid("document batch exceeds the supported limit");
		return value;
	}
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		ancestors.has(value)
	)
		return invalid("document contains a non-JSON value or cycle");
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			if (
				Object.getPrototypeOf(value) !== Array.prototype ||
				value.length > MAX_DOCUMENT_NODES ||
				Reflect.ownKeys(value).length !== value.length + 1
			)
				return invalid("document arrays must be bounded and dense");
			const result: JsonValue[] = [];
			for (let i = 0; i < value.length; i++)
				Object.defineProperty(result, String(i), {
					value: snapshotJson(
						dataField(value, String(i)),
						budget,
						depth + 1,
						ancestors,
					),
					enumerable: true,
					configurable: true,
					writable: true,
				});
			return result;
		}
		const source = dataRecord(value);
		const keys = Reflect.ownKeys(source);
		if (keys.length > MAX_DOCUMENT_NODES)
			return invalid("document object exceeds the supported limit");
		const result: Record<string, JsonValue> = Object.create(null);
		for (let index = 0; index < keys.length; index++) {
			const name = keys[index];
			if (typeof name !== "string")
				return invalid("document keys must be strings");
			budget.bytes += Buffer.byteLength(name, "utf8");
			if (budget.bytes > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
				return invalid("document batch exceeds the supported limit");
			result[name] = snapshotJson(
				dataField(source, name),
				budget,
				depth + 1,
				ancestors,
			);
		}
		return result;
	} finally {
		ancestors.delete(value);
	}
}
function key(parts: readonly string[]): string {
	const result = `hobo:${Buffer.from(JSON.stringify(parts), "utf8").toString("base64url")}`;
	if (Buffer.byteLength(result, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES)
		return invalid("document key exceeds the supported limit");
	return result;
}
const schemaKey = (dataset: string) => key(["schema", dataset]);
const recordKey = (dataset: string, tenant: string, record: string) =>
	key(["record", dataset, tenant, record]);
function canonicalKey(schema: DatasetSchema, value: string): string {
	return encodeRecordKey(schema, decodeRecordKey(schema, value));
}
function declaration() {
	const edges = CANONICAL_TYPES.map((type) =>
		Object.freeze({
			canonical: type,
			native: "canonical-json",
			write: "exact" as const,
			read: "exact" as const,
			note: "",
		}),
	);
	return Object.freeze({
		contract: ENGINE_DECLARATION_CONTRACT,
		engine: "atomic-document",
		profile: "data.document/v1",
		paradigm: "document" as const,
		ports: Object.freeze(["datasets", "records"] as const),
		captureOrdering: "none" as const,
		fenceEnforcement: "none" as const,
		snapshotConsistency: "none" as const,
		ddlTransactional: false,
		nativeProfiles: Object.freeze([]),
		typeMapping: Object.freeze({
			engine: "atomic-document",
			edges: Object.freeze(edges),
		}),
		impedance: Object.freeze([]),
		maxRecordBytes: ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
	});
}

export interface AtomicDocumentEngineIdentity {
	readonly executor: AtomicDocumentExecutor;
	readonly records: EngineBinding["records"];
}
const engineIdentities = new WeakMap<object, AtomicDocumentEngineIdentity>();
const engineGet = WeakMap.prototype.get;
const engineSet = WeakMap.prototype.set;
const engineApply = Reflect.apply;
export function inspectAtomicDocumentEngine(
	value: unknown,
): AtomicDocumentEngineIdentity | undefined {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const captured = engineApply(engineGet, engineIdentities, [value]) as
		| AtomicDocumentEngineIdentity
		| undefined;
	if (
		!captured ||
		Object.getOwnPropertyDescriptor(value, "records")?.value !==
			captured.records
	)
		return undefined;
	return captured;
}

export function createAtomicDocumentEngine(
	executor: AtomicDocumentExecutor,
): EngineBinding {
	const load = async (dataset: string): Promise<DatasetSchema | undefined> => {
		if (typeof dataset !== "string" || Buffer.byteLength(dataset, "utf8") > 63)
			return invalid("dataset identity is invalid");
		const raw = await executor.get(schemaKey(dataset));
		if (raw === undefined) return undefined;
		if (Buffer.byteLength(raw, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES)
			return invalid("stored dataset schema exceeds the supported limit");
		const schema = parseDatasetSchema(parseJsonText(raw));
		if (
			schema.name !== dataset ||
			canonicalEncode(schemaToJson(schema)) !== raw
		)
			return invalid("stored dataset schema is inconsistent");
		return schema;
	};
	const requireSchema = async (dataset: string): Promise<DatasetSchema> => {
		const schema = await load(dataset);
		if (!schema)
			throw new DataCoreError(
				"INVALID_DATASET_SCHEMA",
				`dataset ${dataset} does not exist`,
			);
		return schema;
	};
	const engine: EngineBinding = Object.freeze({
		declaration: declaration(),
		datasets: Object.freeze({
			async ensureDataset(input: DatasetSchema) {
				const schema = parseDatasetSchema(
					snapshotJson(input, { nodes: 0, bytes: 0 }),
				);
				const raw = canonicalEncode(schemaToJson(schema));
				if (Buffer.byteLength(raw, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES)
					throw new DataCoreError(
						"INVALID_DATASET_SCHEMA",
						"dataset schema exceeds the supported limit",
					);
				let created: boolean;
				try {
					created = await executor.insertIfAbsent(schemaKey(schema.name), raw);
				} catch (cause) {
					throw new AtomicDocumentOutcomeUnknown(cause);
				}
				if (created) return { dataset: schema.name, created: true };
				const existing = await load(schema.name);
				if (!existing || canonicalEncode(schemaToJson(existing)) !== raw)
					throw new DataCoreError(
						"INVALID_DATASET_SCHEMA",
						`dataset ${schema.name} has a different schema`,
					);
				return { dataset: schema.name, created: false };
			},
			describeDataset: load,
		}),
		records: Object.freeze({
			async write(request: WriteRequest) {
				const input = dataRecord(request);
				const dataset = dataField(input, "dataset");
				const mutations = dataField(input, "mutations");
				if (
					typeof dataset !== "string" ||
					Buffer.byteLength(dataset, "utf8") > 63 ||
					!Array.isArray(mutations) ||
					types.isProxy(mutations) ||
					Object.getPrototypeOf(mutations) !== Array.prototype ||
					mutations.length > ATOMIC_DOCUMENT_MAX_BATCH ||
					Reflect.ownKeys(mutations).length !== mutations.length + 1
				)
					return invalid(
						"document batch is invalid or exceeds the supported limit",
					);
				const budget = { nodes: 0, bytes: 0 };
				const captured: {
					tenant: string;
					key: string;
					op: string;
					record?: JsonValue;
				}[] = [];
				for (let i = 0; i < mutations.length; i++) {
					const mutation = dataRecord(dataField(mutations, String(i)));
					const tenant = dataField(mutation, "tenant");
					const keyValue = dataField(mutation, "key");
					const op = dataField(mutation, "op");
					const record = dataField(mutation, "record", true);
					if (
						typeof tenant !== "string" ||
						typeof keyValue !== "string" ||
						typeof op !== "string" ||
						Buffer.byteLength(tenant, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES ||
						Buffer.byteLength(keyValue, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES
					)
						return invalid("document identity is invalid");
					const copy: {
						tenant: string;
						key: string;
						op: string;
						record?: JsonValue;
					} = { tenant, key: keyValue, op };
					if (record !== undefined) copy.record = snapshotJson(record, budget);
					Object.defineProperty(captured, String(i), {
						value: copy,
						enumerable: true,
						configurable: true,
						writable: true,
					});
				}
				const schema = await requireSchema(dataset);
				const changes: AtomicDocumentChange[] = [];
				const setChange = (change: AtomicDocumentChange) => {
					let index = changes.length;
					for (let i = 0; i < changes.length; i++)
						if (changes[i]?.key === change.key) {
							index = i;
							break;
						}
					Object.defineProperty(changes, String(index), {
						value: change,
						enumerable: true,
						writable: true,
						configurable: true,
					});
				};
				let bytes = 0;
				for (let index = 0; index < captured.length; index++) {
					const mutation = captured[index];
					if (!mutation) return invalid("document mutation is missing");
					const normalizedKey = canonicalKey(schema, mutation.key);
					if (normalizedKey !== mutation.key)
						return invalid("document key is not canonical");
					const storageKey = recordKey(
						schema.name,
						mutation.tenant,
						normalizedKey,
					);
					if (mutation.op === "delete") {
						if (mutation.record !== undefined)
							return invalid("delete must not contain a record");
						setChange(Object.freeze({ key: storageKey, value: undefined }));
					} else if (mutation.op === "upsert") {
						const record = parseCanonicalRecord(schema, mutation.record);
						if (encodeRecordKey(schema, record) !== normalizedKey)
							return invalid("record key does not match the mutation");
						const value = canonicalEncode(record);
						if (
							Buffer.byteLength(value, "utf8") >
							ATOMIC_DOCUMENT_MAX_RECORD_BYTES
						)
							return invalid("document exceeds the supported limit");
						bytes += Buffer.byteLength(value, "utf8");
						if (bytes > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
							return invalid("document batch exceeds the supported limit");
						setChange(Object.freeze({ key: storageKey, value }));
					} else return invalid("document mutation is invalid");
				}
				if (changes.length > 0) {
					try {
						await executor.transact(Object.freeze(changes));
					} catch (cause) {
						throw new AtomicDocumentOutcomeUnknown(cause);
					}
				}
				return { applied: captured.length };
			},
			async read(request: ReadRequest) {
				const input = dataRecord(request);
				const dataset = dataField(input, "dataset");
				const tenant = dataField(input, "tenant");
				const requestedKey = dataField(input, "key");
				if (
					typeof dataset !== "string" ||
					typeof tenant !== "string" ||
					typeof requestedKey !== "string" ||
					Buffer.byteLength(dataset, "utf8") > 63 ||
					Buffer.byteLength(tenant, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES ||
					Buffer.byteLength(requestedKey, "utf8") >
						ATOMIC_DOCUMENT_MAX_KEY_BYTES
				)
					return invalid("document identity is invalid");
				const schema = await requireSchema(dataset);
				const normalizedKey = canonicalKey(schema, requestedKey);
				if (normalizedKey !== requestedKey)
					return invalid("document key is not canonical");
				const raw = await executor.get(
					recordKey(schema.name, tenant, normalizedKey),
				);
				if (raw === undefined) return undefined;
				if (Buffer.byteLength(raw, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES)
					return invalid("stored document exceeds the supported limit");
				const record = parseCanonicalRecord(schema, parseJsonText(raw));
				if (
					canonicalEncode(record) !== raw ||
					encodeRecordKey(schema, record) !== normalizedKey
				)
					return invalid("stored document is inconsistent");
				return record;
			},
		}),
		close() {},
	});
	engineApply(engineSet, engineIdentities, [
		engine,
		Object.freeze({ executor, records: engine.records }),
	]);
	return engine;
}

export interface DocumentRecordClaim {
	readonly operation: "read" | "write";
	readonly dataset: string;
	readonly keys: readonly Readonly<{ tenant: string; key: string }>[];
}
export class DocumentRecordAccessDenied extends Error {
	constructor() {
		super("document record access denied");
		this.name = "DocumentRecordAccessDenied";
	}
}
export class DocumentRecordReadUnavailable extends Error {
	constructor() {
		super("document record read is unavailable");
		this.name = "DocumentRecordReadUnavailable";
	}
}

export function scopeAtomicDocumentRecords(
	port: EngineBinding["records"],
	options: {
		readonly allow: readonly ("read" | "write")[];
		readonly verify: (claim: DocumentRecordClaim) => boolean;
	},
): { readonly records: EngineBinding["records"]; readonly revoke: () => void } {
	const input = dataRecord(options);
	const allow = dataField(input, "allow");
	const verify = dataField(input, "verify");
	if (
		!Array.isArray(allow) ||
		types.isProxy(allow) ||
		Object.getPrototypeOf(allow) !== Array.prototype ||
		allow.length < 1 ||
		allow.length > 2 ||
		Reflect.ownKeys(allow).length !== allow.length + 1 ||
		typeof verify !== "function" ||
		types.isProxy(verify)
	)
		return invalid("document record scope is invalid");
	let canRead = false;
	let canWrite = false;
	for (let i = 0; i < allow.length; i++) {
		const operation = dataField(allow, String(i));
		if (operation === "read" && !canRead) canRead = true;
		else if (operation === "write" && !canWrite) canWrite = true;
		else
			return invalid("document record scope has duplicate or unknown grants");
	}
	const target = dataRecord(port);
	const read = dataField(target, "read");
	const write = dataField(target, "write");
	if (
		typeof read !== "function" ||
		types.isProxy(read) ||
		typeof write !== "function" ||
		types.isProxy(write)
	)
		return invalid("document record port is invalid");
	let active = true;
	const permit = (claim: DocumentRecordClaim) => {
		try {
			return (
				active &&
				(claim.operation === "read" ? canRead : canWrite) &&
				verify(claim) === true &&
				active
			);
		} catch {
			return false;
		}
	};
	const claimFor = (
		operation: "read" | "write",
		dataset: string,
		values: readonly { tenant: string; key: string }[],
	): DocumentRecordClaim => {
		const keys: Readonly<{ tenant: string; key: string }>[] = [];
		for (let i = 0; i < values.length; i++) {
			const value = values[i];
			if (!value) return invalid("document identity is invalid");
			Object.defineProperty(keys, String(i), {
				value: Object.freeze({ tenant: value.tenant, key: value.key }),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return Object.freeze({ operation, dataset, keys: Object.freeze(keys) });
	};
	const records: EngineBinding["records"] = Object.freeze({
		async read(request: ReadRequest) {
			const input = dataRecord(request);
			const dataset = dataField(input, "dataset");
			const tenant = dataField(input, "tenant");
			const key = dataField(input, "key");
			if (
				typeof dataset !== "string" ||
				typeof tenant !== "string" ||
				typeof key !== "string" ||
				Buffer.byteLength(dataset, "utf8") > 63 ||
				Buffer.byteLength(tenant, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES ||
				Buffer.byteLength(key, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES
			)
				return invalid("document identity is invalid");
			const claim = claimFor("read", dataset, [{ tenant, key }]);
			if (!permit(claim)) throw new DocumentRecordAccessDenied();
			let result: Awaited<ReturnType<EngineBinding["records"]["read"]>>;
			try {
				result = await Reflect.apply(read, target, [{ dataset, tenant, key }]);
			} catch (error) {
				if (!permit(claim)) throw new DocumentRecordReadUnavailable();
				throw error;
			}
			if (!permit(claim)) throw new DocumentRecordReadUnavailable();
			return result;
		},
		async write(request: WriteRequest) {
			const snapshot = snapshotJson(request, { nodes: 0, bytes: 0 });
			const input = dataRecord(snapshot);
			const dataset = dataField(input, "dataset");
			const mutations = dataField(input, "mutations");
			if (
				typeof dataset !== "string" ||
				Buffer.byteLength(dataset, "utf8") > 63 ||
				!Array.isArray(mutations) ||
				mutations.length > ATOMIC_DOCUMENT_MAX_BATCH
			)
				return invalid("document batch is invalid");
			const keys: { tenant: string; key: string }[] = [];
			for (let i = 0; i < mutations.length; i++) {
				const mutation = dataRecord(dataField(mutations, String(i)));
				const tenant = dataField(mutation, "tenant");
				const key = dataField(mutation, "key");
				if (
					typeof tenant !== "string" ||
					typeof key !== "string" ||
					Buffer.byteLength(tenant, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES ||
					Buffer.byteLength(key, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES
				)
					return invalid("document identity is invalid");
				Object.defineProperty(keys, String(i), {
					value: { tenant, key },
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
			const claim = claimFor("write", dataset, keys);
			if (!permit(claim)) throw new DocumentRecordAccessDenied();
			let result: Awaited<ReturnType<EngineBinding["records"]["write"]>>;
			try {
				result = await Reflect.apply(write, target, [snapshot]);
			} catch (error) {
				if (!permit(claim)) throw new AtomicDocumentOutcomeUnknown(error);
				throw error;
			}
			if (!permit(claim))
				throw new AtomicDocumentOutcomeUnknown(
					new DocumentRecordAccessDenied(),
				);
			return result;
		},
	});
	return Object.freeze({
		records,
		revoke() {
			active = false;
		},
	});
}

export interface BindleDocumentGraph {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly resources: Readonly<
		Record<
			string,
			{
				readonly kind: string;
				readonly name: string;
				readonly declaredAllow: readonly string[];
				readonly dependsOn: readonly string[];
			}
		>
	>;
	readonly edges: readonly { readonly from: string; readonly to: string }[];
}
export interface BindleDocumentGrant {
	readonly resourceName: string;
	readonly allow: readonly ("read" | "write")[];
}
export interface BindleDocumentClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleDocumentGrant;
	readonly port: EngineBinding["records"];
	readonly request: DocumentRecordClaim;
}
const graphApply = Reflect.apply;
const graphTest = RegExp.prototype.test;
const graphStartsWith = String.prototype.startsWith;
const graphSort = Array.prototype.sort;
function graphName(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		Buffer.byteLength(value, "utf8") > 128 ||
		graphApply(graphTest, /[\p{Cc}\uD800-\uDFFF]/u, [value])
	)
		return invalid("Bindle identity is invalid");
	return value;
}
function graphList(value: unknown, maximum: number): readonly unknown[] {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > maximum ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return invalid("Bindle list is invalid");
	const result: unknown[] = [];
	for (let i = 0; i < value.length; i++)
		Object.defineProperty(result, String(i), {
			value: dataField(value, String(i)),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	return result;
}

export function compileBindleDocumentGrants(
	graph: BindleDocumentGraph,
): readonly BindleDocumentGrant[] {
	const root = dataRecord(graph);
	graphName(dataField(root, "bindleName"));
	const applicationName = graphName(dataField(root, "applicationName"));
	const resourceMap = dataRecord(dataField(root, "resources"));
	const keys = Reflect.ownKeys(resourceMap);
	if (keys.length > 256) return invalid("Bindle resource bound exceeded");
	const resources: {
		name: string;
		kind: string;
		allow: readonly unknown[];
		dependsOn: readonly unknown[];
	}[] = [];
	for (let i = 0; i < keys.length; i++) {
		const name = graphName(keys[i]);
		const item = dataRecord(dataField(resourceMap, name));
		if (dataField(item, "name") !== name)
			return invalid("Bindle resource name mismatch");
		const row = {
			name,
			kind: graphName(dataField(item, "kind")),
			allow: graphList(dataField(item, "declaredAllow"), 256),
			dependsOn: graphList(dataField(item, "dependsOn"), 256),
		};
		Object.defineProperty(resources, String(i), {
			value: row,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	const get = (name: string) => {
		for (let i = 0; i < resources.length; i++)
			if (resources[i]?.name === name) return resources[i];
		return undefined;
	};
	const app = get(applicationName);
	if (!app || app.kind === "data")
		return invalid("Bindle application is invalid");
	const selected: string[] = [];
	const edges = graphList(dataField(root, "edges"), 1024);
	for (let i = 0; i < edges.length; i++) {
		const edge = dataRecord(edges[i]);
		const from = graphName(dataField(edge, "from"));
		const to = graphName(dataField(edge, "to"));
		if (from !== applicationName) continue;
		const target = get(to);
		if (!target && graphApply(graphStartsWith, to, ["connector:"])) continue;
		if (!target) return invalid("Bindle dependency is missing");
		if (target.kind === "data") {
			for (let j = 0; j < selected.length; j++)
				if (selected[j] === to)
					return invalid("Bindle data dependency is duplicated");
			Object.defineProperty(selected, String(selected.length), {
				value: to,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	}
	let declared = 0;
	for (let i = 0; i < app.dependsOn.length; i++)
		if (graphName(app.dependsOn[i]) === "data") declared++;
	if (declared !== selected.length)
		return invalid("Bindle data dependencies do not match");
	graphApply(graphSort, selected, []);
	const grants: BindleDocumentGrant[] = [];
	for (let i = 0; i < selected.length; i++) {
		const resourceName = selected[i];
		if (!resourceName) return invalid("Bindle data name is missing");
		const resource = get(resourceName);
		if (!resource) return invalid("Bindle data grant is invalid");
		if (
			resource.dependsOn.length !== 0 ||
			resource.allow.length < 1 ||
			resource.allow.length > 2
		)
			return invalid("Bindle data grant is invalid");
		let canRead = false;
		let canWrite = false;
		for (let j = 0; j < resource.allow.length; j++) {
			if (resource.allow[j] === "read" && !canRead) canRead = true;
			else if (resource.allow[j] === "write" && !canWrite) canWrite = true;
			else return invalid("Bindle data operation is unsupported or duplicated");
		}
		const allow: ("read" | "write")[] = [];
		if (canRead)
			Object.defineProperty(allow, String(allow.length), {
				value: "read",
				enumerable: true,
				writable: true,
				configurable: true,
			});
		if (canWrite)
			Object.defineProperty(allow, String(allow.length), {
				value: "write",
				enumerable: true,
				writable: true,
				configurable: true,
			});
		Object.defineProperty(grants, String(i), {
			value: Object.freeze({ resourceName, allow: Object.freeze(allow) }),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return Object.freeze(grants);
}

export function createBindleDocumentRecordScope(
	graph: BindleDocumentGraph,
	resourceName: string,
	port: EngineBinding["records"],
	verify: (claim: BindleDocumentClaim) => boolean,
): ReturnType<typeof scopeAtomicDocumentRecords> & {
	readonly grant: BindleDocumentGrant;
} {
	const grants = compileBindleDocumentGrants(graph);
	const resource = graphName(resourceName);
	let grant: BindleDocumentGrant | undefined;
	for (let i = 0; i < grants.length; i++)
		if (grants[i]?.resourceName === resource) grant = grants[i];
	if (!grant || typeof verify !== "function" || types.isProxy(verify))
		return invalid("Bindle data binding is invalid");
	const bindleName = graphName(dataField(dataRecord(graph), "bindleName"));
	const applicationName = graphName(
		dataField(dataRecord(graph), "applicationName"),
	);
	const captured = grant;
	const scope = scopeAtomicDocumentRecords(port, {
		allow: captured.allow,
		verify: (request) =>
			verify(
				Object.freeze({
					bindleName,
					applicationName,
					grant: captured,
					port,
					request,
				}),
			) === true,
	});
	return Object.freeze({ ...scope, grant: captured });
}
