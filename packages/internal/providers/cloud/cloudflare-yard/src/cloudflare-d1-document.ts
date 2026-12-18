/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof */
import { types } from "node:util";
import {
	AtomicDocumentOutcomeUnknown,
	type BindleDocumentClaim,
	type BindleDocumentGraph,
	createAtomicDocumentEngine,
	createBindleDocumentRecordScope,
	DocumentRecordAccessDenied,
} from "@hobo/data-core";
import {
	createSqliteDocumentExecutor,
	type SqliteDocumentDatabase,
} from "@hobo/data-sqlite/atomic-document";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy/node-runtime-boundary";
import type { CloudflareWorkerDocumentHost } from "./cloudflare-runtime.js";

export interface CloudflareD1DocumentStatement {
	bind(...parameters: string[]): CloudflareD1DocumentStatement;
	all(): Promise<{
		readonly success: boolean;
		readonly results: readonly Record<string, unknown>[];
	}>;
}

export interface CloudflareD1DocumentDatabase {
	prepare(query: string): CloudflareD1DocumentStatement;
	batch(
		statements: CloudflareD1DocumentStatement[],
	): Promise<readonly { readonly success: boolean }[]>;
}
/* oxlint-enable anti-slop/no-unsafe-dictionary-type */

const schema =
	"CREATE TABLE IF NOT EXISTS hobo_documents (document_key TEXT PRIMARY KEY, document_value TEXT NOT NULL)";
const insert =
	"INSERT INTO hobo_documents (document_key, document_value) VALUES (?, ?) ON CONFLICT(document_key) DO UPDATE SET document_value = excluded.document_value";
const remove = "DELETE FROM hobo_documents WHERE document_key = ?";

export type CloudflareD1DocumentClaim = Readonly<{
	readonly database: CloudflareD1DocumentDatabase;
	readonly operation: "initialize" | "get" | "insert" | "transact";
	readonly phase: "dispatch" | "disclose";
	readonly keys: readonly string[];
}>;

export class CloudflareD1DocumentError extends Error {
	constructor(
		readonly code:
			| "INITIALIZATION_REQUIRED"
			| "INITIALIZATION_PENDING"
			| "INITIALIZATION_DENIED"
			| "INITIALIZATION_UNAVAILABLE"
			| "RECORD_AUTHORIZER_UNAVAILABLE",
	) {
		super(`cloudflare_d1_document.${code.toLowerCase()}`);
		this.name = "CloudflareD1DocumentError";
	}
}

export interface CloudflareD1DocumentBindingClaim extends BindleDocumentClaim {
	readonly database: CloudflareD1DocumentDatabase;
}

export function createCloudflareD1DocumentExecutor(options: {
	readonly database: CloudflareD1DocumentDatabase;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verify: (claim: CloudflareD1DocumentClaim) => boolean;
}) {
	const { database, maxInFlight, timeoutMs, verify } = options;
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
	if (typeof verify !== "function" || types.isProxy(verify))
		throw new TypeError("cloudflare_d1_document.invalid_verifier");
	const execute: SqliteDocumentDatabase["execute"] = async (
		query,
		...parameters
	) => {
		const result = await database
			.prepare(query)
			.bind(...parameters)
			.all();
		if (!result.success || !Array.isArray(result.results))
			throw new Error("cloudflare_d1_document.unavailable");
		return result.results;
	};
	const adapter: SqliteDocumentDatabase = {
		execute,
		async transaction(operation) {
			const statements: CloudflareD1DocumentStatement[] = [];
			const value = await operation({
				async execute(query, ...parameters) {
					if (query !== insert && query !== remove)
						throw new TypeError("cloudflare_d1_document.invalid_transaction");
					statements.push(database.prepare(query).bind(...parameters));
					return [];
				},
			});
			const result = await database.batch(statements);
			if (
				result.length !== statements.length ||
				result.some((item) => !item.success)
			)
				throw new Error("cloudflare_d1_document.unavailable");
			return value;
		},
	};
	const executor = createSqliteDocumentExecutor({
		database: adapter,
		maxInFlight,
		timeoutMs,
		authorize: (claim) => verify(Object.freeze({ ...claim, database })),
	});
	let initializing = false;
	let initialized = false;
	let initializationQuarantined = false;
	const keys: readonly string[] = Object.freeze([]);
	const permitsInitialization = (phase: "dispatch" | "disclose") => {
		try {
			const decision = verify(
				Object.freeze({ database, operation: "initialize", phase, keys }),
			);
			/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
			if (typeof decision !== "boolean") initializationQuarantined = true;
			return acceptSynchronousTrue(decision);
		} catch {
			return false;
		}
	};
	return Object.freeze({
		async get(key: string) {
			if (!initialized)
				throw new CloudflareD1DocumentError("INITIALIZATION_REQUIRED");
			return executor.get(key);
		},
		async insertIfAbsent(key: string, value: string) {
			if (!initialized)
				throw new CloudflareD1DocumentError("INITIALIZATION_REQUIRED");
			return executor.insertIfAbsent(key, value);
		},
		async transact(changes: Parameters<typeof executor.transact>[0]) {
			if (!initialized)
				throw new CloudflareD1DocumentError("INITIALIZATION_REQUIRED");
			return executor.transact(changes);
		},
		async initialize() {
			if (initializationQuarantined)
				throw new CloudflareD1DocumentError("INITIALIZATION_UNAVAILABLE");
			if (initializing)
				throw new CloudflareD1DocumentError("INITIALIZATION_PENDING");
			if (!permitsInitialization("dispatch"))
				throw new CloudflareD1DocumentError(
					initializationQuarantined
						? "INITIALIZATION_UNAVAILABLE"
						: "INITIALIZATION_DENIED",
				);
			initializing = true;
			const pending = Promise.resolve().then(async () => {
				const result = await database.prepare(schema).all();
				if (!result.success)
					throw new Error("cloudflare_d1_document.unavailable");
			});
			void pending.then(
				() => {
					initializing = false;
				},
				() => {
					initializing = false;
				},
			);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					pending,
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error("cloudflare_d1_document.timeout")),
							timeoutMs,
						);
					}),
				]);
				if (!permitsInitialization("disclose"))
					throw new CloudflareD1DocumentError(
						initializationQuarantined
							? "INITIALIZATION_UNAVAILABLE"
							: "INITIALIZATION_DENIED",
					);
				initialized = true;
			} catch (cause) {
				throw new AtomicDocumentOutcomeUnknown(cause);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		},
	});
}

export function createCloudflareD1DocumentScope(options: {
	readonly graph: BindleDocumentGraph;
	readonly resourceName: string;
	readonly database: CloudflareD1DocumentDatabase;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verifyStorage: (claim: CloudflareD1DocumentClaim) => boolean;
	readonly verifyRecords: (claim: CloudflareD1DocumentBindingClaim) => boolean;
}) {
	const {
		graph,
		resourceName,
		database,
		maxInFlight,
		timeoutMs,
		verifyStorage,
		verifyRecords,
	} = options;
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
	if (typeof verifyRecords !== "function" || types.isProxy(verifyRecords))
		throw new TypeError("cloudflare_d1_document.invalid_verifier");
	const executor = createCloudflareD1DocumentExecutor({
		database,
		maxInFlight,
		timeoutMs,
		verify: verifyStorage,
	});
	const engine = createAtomicDocumentEngine(executor);
	const binding = createDocumentRecordBinding({
		graph,
		resourceName,
		database,
		engine,
		verifyRecords,
	});
	return Object.freeze({
		initialize: executor.initialize,
		datasets: engine.datasets,
		...binding,
	});
}

function createDocumentRecordBinding(options: {
	readonly graph: BindleDocumentGraph;
	readonly resourceName: string;
	readonly database: CloudflareD1DocumentDatabase;
	readonly engine: ReturnType<typeof createAtomicDocumentEngine>;
	readonly verifyRecords: (claim: CloudflareD1DocumentBindingClaim) => boolean;
}) {
	const { graph, resourceName, database, engine, verifyRecords } = options;
	let recordsQuarantined = false;
	const scope = createBindleDocumentRecordScope(
		graph,
		resourceName,
		engine.records,
		(claim) => {
			if (recordsQuarantined) return false;
			const decision = verifyRecords(Object.freeze({ ...claim, database }));
			/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
			if (typeof decision !== "boolean") recordsQuarantined = true;
			return acceptSynchronousTrue(decision);
		},
	);
	const records = Object.freeze({
		async read(request: Parameters<typeof scope.records.read>[0]) {
			if (recordsQuarantined)
				throw new CloudflareD1DocumentError("RECORD_AUTHORIZER_UNAVAILABLE");
			try {
				return await scope.records.read(request);
			} catch (error) {
				if (recordsQuarantined && error instanceof DocumentRecordAccessDenied)
					throw new CloudflareD1DocumentError("RECORD_AUTHORIZER_UNAVAILABLE");
				throw error;
			}
		},
		async write(request: Parameters<typeof scope.records.write>[0]) {
			if (recordsQuarantined)
				throw new CloudflareD1DocumentError("RECORD_AUTHORIZER_UNAVAILABLE");
			try {
				return await scope.records.write(request);
			} catch (error) {
				if (recordsQuarantined && error instanceof DocumentRecordAccessDenied)
					throw new CloudflareD1DocumentError("RECORD_AUTHORIZER_UNAVAILABLE");
				throw error;
			}
		},
	});
	return Object.freeze({
		records,
		grant: scope.grant,
		revoke: scope.revoke,
	});
}

export function createCloudflareD1DocumentWorkerHost(options: {
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verifyStorage: (claim: CloudflareD1DocumentClaim) => boolean;
	readonly verifyRecords: (claim: CloudflareD1DocumentBindingClaim) => boolean;
}): CloudflareWorkerDocumentHost {
	if (
		typeof options.verifyRecords !== "function" ||
		types.isProxy(options.verifyRecords)
	)
		throw new TypeError("cloudflare_d1_document.invalid_verifier");
	const { maxInFlight, timeoutMs, verifyStorage, verifyRecords } = options;
	const shared = new Map<
		string,
		{
			readonly database: CloudflareD1DocumentDatabase;
			readonly allow: string;
			readonly executor: ReturnType<typeof createCloudflareD1DocumentExecutor>;
			readonly engine: ReturnType<typeof createAtomicDocumentEngine>;
			recordsQuarantined: boolean;
		}
	>();
	const host: CloudflareWorkerDocumentHost = {
		createDocumentScope(input) {
			const { database, bindleName, applicationName, resourceName, allow } =
				input;
			const key = JSON.stringify([bindleName, applicationName, resourceName]);
			const grant = JSON.stringify(allow);
			let entry = shared.get(key);
			if (entry && (entry.database !== database || entry.allow !== grant))
				throw new Error("cloudflare_d1_document.binding_changed");
			if (!entry) {
				if (shared.size >= 256)
					throw new Error("cloudflare_d1_document.host_capacity");
				const executor = createCloudflareD1DocumentExecutor({
					database,
					maxInFlight,
					timeoutMs,
					verify: verifyStorage,
				});
				entry = {
					database,
					allow: grant,
					executor,
					engine: createAtomicDocumentEngine(executor),
					recordsQuarantined: false,
				};
				shared.set(key, entry);
			}
			const current = entry;
			const graph: BindleDocumentGraph = {
				bindleName,
				applicationName,
				resources: {
					[applicationName]: {
						name: applicationName,
						kind: "application",
						declaredAllow: [],
						dependsOn: ["data"],
					},
					[resourceName]: {
						name: resourceName,
						kind: "data",
						declaredAllow: allow,
						dependsOn: [],
					},
				},
				edges: [{ from: applicationName, to: resourceName }],
			};
			const binding = createDocumentRecordBinding({
				graph,
				resourceName,
				database,
				engine: current.engine,
				verifyRecords: (claim) => {
					if (!input.current()) return false;
					if (current.recordsQuarantined) return false;
					const decision = verifyRecords(claim);
					/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
					if (typeof decision !== "boolean") {
						current.recordsQuarantined = true;
						return decision;
					}
					return decision && input.current();
				},
			});
			const records = Object.freeze({
				async read(request: Parameters<typeof binding.records.read>[0]) {
					if (current.recordsQuarantined)
						throw new CloudflareD1DocumentError(
							"RECORD_AUTHORIZER_UNAVAILABLE",
						);
					return binding.records.read(request);
				},
				async write(request: Parameters<typeof binding.records.write>[0]) {
					if (current.recordsQuarantined)
						throw new CloudflareD1DocumentError(
							"RECORD_AUTHORIZER_UNAVAILABLE",
						);
					return binding.records.write(request);
				},
			});
			let active = true;
			return Object.freeze({
				records,
				async initialize() {
					if (!active || !input.current())
						throw new DocumentRecordAccessDenied();
					await current.executor.initialize();
					if (!active || !input.current())
						throw new AtomicDocumentOutcomeUnknown(
							new DocumentRecordAccessDenied(),
						);
				},
				revoke() {
					active = false;
					binding.revoke();
				},
			});
		},
	};
	return Object.freeze(host);
}
