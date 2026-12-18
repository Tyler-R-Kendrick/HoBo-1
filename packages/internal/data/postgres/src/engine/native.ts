/**
 * `migration.postgres.logical-copy/v1` as a native-transfer port: PostgreSQL's
 * own logical replication carries the records.
 *
 * The source half is a publication for the dataset's table and a logical
 * replication slot — the same two objects a capture subscription is made of,
 * created the same way and recorded in the same registry. The target half is
 * a server-side subscription: the target server connects to the source, copies
 * the table, and then applies every change after it.
 *
 * Four things are worth knowing before reading on.
 *
 * - **The slot is created separately, and the subscription told not to.** A
 *   subscription that creates its own slot waits for every transaction open in
 *   the source cluster to end — including, when both databases live in one
 *   cluster, the very transaction creating the subscription. That never ends.
 * - **The connection string is a secret, and is handled as one.** It is given
 *   to the binding as a function, resolved only when a subscription is
 *   created, and sent to the server as one bind parameter of one statement
 *   that stores it in a transaction-local setting. No statement text contains
 *   it, the server is told to report a failure without it, and whatever the
 *   driver throws is discarded but for its SQLSTATE. It is never placed in a
 *   ticket, an error, or a fact. (The target server itself necessarily keeps
 *   it, in `pg_subscription`, until the subscription is dropped.)
 *
 *   A server that logs statements logs their bind parameters with them. So
 *   the transaction that carries the string first turns that logging off for
 *   itself, reads back whether it is off, and only then sends the string. A
 *   role that may not turn it off, on a server that has it on, is refused:
 *   the string is not sent to be logged.
 * - **A table lands under the name it was published as.** Logical replication
 *   maps tables by schema-qualified name, so the two bindings must use the
 *   same namespace in two different databases, and the target table must be
 *   empty. Anything else is refused: there is no faithful way to do it.
 * - **One tenant of a pooled table is refused.** It would need a publication
 *   row filter, which exists only from PostgreSQL 15 and does not cover every
 *   case. The hub moves a tenant; this profile moves a dataset.
 */
import {
	type Awaitable,
	DataCoreError,
	isJsonString,
	type JsonObject,
	type JsonValue,
	type NativeReachedRequest,
	type NativeSubscribeRequest,
	type NativeTransferPort,
	type NativeTransferRef,
	sha256Hex,
} from "@hobo/data-core";
import { PostgresDataError } from "../errors.js";
import { LOGICAL_COPY_PROFILE } from "../migration-profiles.js";
import type { CapturePort } from "./capture.js";
import { sqlStateOf } from "./executor.js";
import {
	captureObjectNames,
	NATIVE_TRANSFER_KEY_PREFIX,
	nativeSubscriptionName,
	nativeSubscriptionPrefix,
	nativeTransferKey,
	type PostgresCaptureObjects,
	qualifiedName,
	quoteIdentifier,
} from "./identifiers.js";
import { formatLsn, parseLsn } from "./lsn.js";
import type { DatasetStore } from "./store.js";
import { POSTGRES_ENGINE_ID } from "./types.js";

export const NATIVE_SOURCE_SETTING = "hobo.native_source";

export const NATIVE_MARK_PREFIX = "hobo.native.mark";

export const NATIVE_REFUSALS = [
	"PROFILE_UNKNOWN",
	"TENANT_SCOPE",
	"TICKET_INVALID",
	"NAMESPACE_MISMATCH",
	"SCOPE_MISMATCH",
	"SAME_DATABASE",
	"TARGET_NOT_EMPTY",
	"SOURCE_CONNECTION_MISSING",
	"CONNECTION_WOULD_BE_LOGGED",
] as const;
export type NativeRefusal = (typeof NATIVE_REFUSALS)[number];

/**
 * The statement that hands the connection string to the server: as a bind
 * parameter, into a setting that ends with the transaction. It answers a
 * boolean, never the value, so the secret does not come back in a result.
 */
export const PRESENT_NATIVE_SOURCE = `SELECT (set_config('${NATIVE_SOURCE_SETTING}', $1::text, true) IS NOT NULL)::text AS presented`;

export const QUIET_NATIVE_LOGGING = `DO $hobo$
BEGIN
	BEGIN PERFORM set_config('log_parameter_max_length', '0', true); EXCEPTION WHEN OTHERS THEN NULL; END;
	BEGIN PERFORM set_config('log_parameter_max_length_on_error', '0', true); EXCEPTION WHEN OTHERS THEN NULL; END;
	BEGIN PERFORM set_config('log_statement', 'none', true); EXCEPTION WHEN OTHERS THEN NULL; END;
	BEGIN PERFORM set_config('log_min_duration_statement', '-1', true); EXCEPTION WHEN OTHERS THEN NULL; END;
	BEGIN PERFORM set_config('log_min_duration_sample', '-1', true); EXCEPTION WHEN OTHERS THEN NULL; END;
END
$hobo$`;

export const NATIVE_LOGGING_STATE =
	"SELECT current_setting('log_statement', true) AS log_statement, current_setting('log_min_duration_statement', true) AS log_min_duration_statement, current_setting('log_min_duration_sample', true) AS log_min_duration_sample, current_setting('log_parameter_max_length', true) AS log_parameter_max_length, current_setting('log_parameter_max_length_on_error', true) AS log_parameter_max_length_on_error";

export function nativeLoggingIsQuiet(
	state: Readonly<Record<string, string | null | undefined>>,
): boolean {
	const off = (name: string): boolean => (state[name] ?? "-1") === "-1";
	const noStatementLine =
		state.log_statement === "none" &&
		off("log_min_duration_statement") &&
		off("log_min_duration_sample");
	const noParameters = state.log_parameter_max_length === "0";
	const noParametersOnError =
		(state.log_parameter_max_length_on_error ?? "0") === "0";
	return (noStatementLine || noParameters) && noParametersOnError;
}

export const NATIVE_SUBSCRIPTION_WORKERS =
	"SELECT count(*)::text AS workers FROM pg_stat_subscription w JOIN pg_subscription s ON s.oid = w.subid WHERE s.subname = $1::name AND s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database()) AND w.pid IS NOT NULL";

const SLOT_NAME = /^hobo_s_[0-9a-f]{12}_[0-9a-f]{24}$/u;
const PUBLICATION_NAME = /^hobo_p_[0-9a-f]{12}_[0-9a-f]{24}$/u;
const SUBSCRIPTION_NAME = /^hobo_n_[0-9a-f]{12}_[0-9a-f]{24}$/u;
const OBJECT_IN_USE = "55006";
const DUPLICATE_OBJECT = "42710";

// domain-view:
export interface PostgresNativeTicket {
	readonly profile: typeof LOGICAL_COPY_PROFILE;
	readonly publication: string;
	readonly slot: string;
	readonly namespace: string;
	readonly dataset: string;
	readonly tenant: "";
	readonly origin: string;
}

function refused(reason: NativeRefusal, message: string): DataCoreError {
	return new DataCoreError("NATIVE_TRANSFER_REFUSED", message, {
		detail: {
			engine: POSTGRES_ENGINE_ID,
			reason,
			profile: LOGICAL_COPY_PROFILE,
		},
	});
}

function lost(transfer: string, message: string): DataCoreError {
	return new DataCoreError("NATIVE_TRANSFER_LOST", message, {
		detail: { engine: POSTGRES_ENGINE_ID, transfer },
	});
}

export function parsePostgresNativeTicket(
	value: JsonObject,
): PostgresNativeTicket {
	const text = (field: string): string => {
		const found: JsonValue | undefined = Object.hasOwn(value, field)
			? value[field]
			: undefined;
		if (!isJsonString(found)) {
			throw refused(
				"TICKET_INVALID",
				`a logical-copy ticket carries a text ${field}`,
			);
		}
		return found;
	};
	const publication = text("publication");
	const slot = text("slot");
	const origin = text("origin");
	if (
		text("profile") !== LOGICAL_COPY_PROFILE ||
		!PUBLICATION_NAME.test(publication) ||
		!SLOT_NAME.test(slot) ||
		!/^[0-9a-f]{32}$/u.test(origin) ||
		text("tenant") !== ""
	) {
		throw refused(
			"TICKET_INVALID",
			"the ticket was not issued by a logical-copy source",
		);
	}
	return Object.freeze({
		profile: LOGICAL_COPY_PROFILE,
		publication,
		slot,
		namespace: text("namespace"),
		dataset: text("dataset"),
		tenant: "",
		origin,
	});
}

export function createSubscriptionStatement(names: {
	readonly subscription: string;
	readonly publication: string;
	readonly slot: string;
}): string {
	if (
		!SUBSCRIPTION_NAME.test(names.subscription) ||
		!PUBLICATION_NAME.test(names.publication) ||
		!SLOT_NAME.test(names.slot)
	) {
		throw refused(
			"TICKET_INVALID",
			"subscription, publication and slot names must be names this package derives",
		);
	}
	return `DO $hobo$
BEGIN
	EXECUTE format(
		'CREATE SUBSCRIPTION %I CONNECTION %L PUBLICATION %I WITH (create_slot = false, slot_name = %L, copy_data = true, synchronous_commit = %L)',
		'${names.subscription}', current_setting('${NATIVE_SOURCE_SETTING}'), '${names.publication}', '${names.slot}', 'on');
EXCEPTION WHEN OTHERS THEN
	RAISE EXCEPTION 'the subscription could not be created' USING ERRCODE = SQLSTATE;
END
$hobo$`;
}

export const NATIVE_SUBSCRIPTION_STATE = `SELECT count(DISTINCT s.oid)::text AS subscriptions, count(r.srrelid)::text AS tables, (count(r.srrelid) FILTER (WHERE r.srsubstate = 'r'))::text AS ready FROM pg_subscription s LEFT JOIN pg_subscription_rel r ON r.srsubid = s.oid WHERE s.subname = $1::name AND s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())`;

export const NATIVE_MARK = `SELECT pg_logical_emit_message(true, '${NATIVE_MARK_PREFIX}', $1::text)::text AS mark`;

export const NATIVE_REACHED =
	"SELECT (confirmed_flush_lsn >= $2::pg_lsn)::text AS reached FROM pg_replication_slots WHERE slot_name = $1::name";

export interface NativePortInput {
	readonly store: DatasetStore;
	readonly capture: CapturePort;
	readonly sourceConnection: (() => Awaitable<string>) | undefined;
	readonly pollIntervalMs: number;
	readonly wait: (milliseconds: number) => Promise<void>;
}

export interface PostgresNativePort extends NativeTransferPort {
	stopAll(): Promise<void>;
}

const RELEASE_ATTEMPTS = 40;

export function createNativeTransferPort(
	input: NativePortInput,
): PostgresNativePort {
	const { store, capture, wait, pollIntervalMs } = input;
	const { executor, namespace } = store;
	let identity: Promise<string> | undefined;

	const origin = (): Promise<string> => {
		identity ??= executor
			.query(
				"SELECT (SELECT system_identifier::text FROM pg_control_system()) AS cluster, current_database()::text AS database",
			)
			.then((result) =>
				sha256Hex(
					`${result.rows[0]?.cluster ?? ""}\u0000${result.rows[0]?.database ?? ""}`,
				).slice(0, 32),
			)
			.catch((cause) => {
				identity = undefined;
				throw cause;
			});
		return identity;
	};

	const assertWholeDataset = (ref: NativeTransferRef): void => {
		if (ref.profile !== LOGICAL_COPY_PROFILE) {
			throw refused(
				"PROFILE_UNKNOWN",
				`the PostgreSQL binding does not run ${ref.profile}`,
			);
		}
		if (ref.scope.tenant !== "") {
			throw refused(
				"TENANT_SCOPE",
				"logical-copy publishes a whole dataset table. Moving one tenant of a pooled table would need a publication row filter, which PostgreSQL has only from version 15 and which is not applied faithfully to every change; it is refused rather than approximated. Move a tenant through the hub",
			);
		}
	};

	const subscriptionExists = async (name: string): Promise<boolean> => {
		const found = await executor.query(
			"SELECT s.subname::text AS name FROM pg_subscription s WHERE s.subname = $1::name AND s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())",
			[name],
		);
		return found.rows.length > 0;
	};

	const dropSubscription = async (name: string): Promise<void> => {
		if (!(await subscriptionExists(name))) return;
		const quoted = quoteIdentifier(name);
		try {
			await executor.query(`DROP SUBSCRIPTION IF EXISTS ${quoted}`);
			return;
		} catch {}
		try {
			await executor.query(`ALTER SUBSCRIPTION ${quoted} DISABLE`);
			await executor.query(
				`ALTER SUBSCRIPTION ${quoted} SET (slot_name = NONE)`,
			);
			await executor.query(`DROP SUBSCRIPTION IF EXISTS ${quoted}`);
		} catch (cause) {
			throw new PostgresDataError(
				"NATIVE_STOP_FAILED",
				"the subscription behind a native transfer could not be dropped; it is still applying changes from the source",
				{ detail: { sqlState: sqlStateOf(cause) ?? "unknown" } },
			);
		}
	};

	const dropPublished = async (key: string): Promise<void> => {
		const recorded = await capture.describe(key);
		const objects: PostgresCaptureObjects =
			recorded?.objects ??
			captureObjectNames(await store.ready(), namespace, key);
		for (let attempt = 1; ; attempt += 1) {
			await executor.query(
				"SELECT pg_terminate_backend(active_pid)::text AS ended FROM pg_replication_slots WHERE slot_name = $1::name AND active",
				[objects.slot],
			);
			try {
				await capture.stop(key);
				return;
			} catch (cause) {
				if (
					sqlStateOf(cause) !== OBJECT_IN_USE ||
					attempt >= RELEASE_ATTEMPTS
				) {
					throw cause;
				}
				await wait(pollIntervalMs);
			}
		}
	};

	const published = async (ref: NativeTransferRef): Promise<string> => {
		const recorded = await capture.describe(nativeTransferKey(ref.transfer));
		if (recorded === undefined) {
			throw lost(
				ref.transfer,
				`native transfer ${ref.transfer} was never published here, or was stopped`,
			);
		}
		return recorded.objects.slot;
	};

	return {
		profiles: Object.freeze([LOGICAL_COPY_PROFILE]),

		async publish(ref): Promise<JsonObject> {
			assertWholeDataset(ref);
			const { schema } = await store.dataset(ref.scope.dataset);
			const key = nativeTransferKey(ref.transfer);
			await capture.start({ scope: ref.scope, subscription: key });
			const objects = captureObjectNames(await store.ready(), namespace, key);
			return {
				profile: LOGICAL_COPY_PROFILE,
				publication: objects.publication,
				slot: objects.slot,
				namespace,
				dataset: schema.name,
				tenant: "",
				origin: await origin(),
			};
		},

		async subscribe(request: NativeSubscribeRequest): Promise<void> {
			assertWholeDataset(request);
			const ticket = parsePostgresNativeTicket(request.ticket);
			if (ticket.namespace !== namespace) {
				throw refused(
					"NAMESPACE_MISMATCH",
					`logical replication lands a table under the schema-qualified name it was published as: the source published ${ticket.namespace}.${ticket.dataset}, and this binding's namespace is ${namespace}. Give the target the source's namespace, in another database`,
				);
			}
			if (ticket.dataset !== request.scope.dataset) {
				throw refused(
					"SCOPE_MISMATCH",
					"logical-copy lands a dataset under the name it left; renaming one needs the hub",
				);
			}
			await store.dataset(ticket.dataset);
			const name = nativeSubscriptionName(namespace, request.transfer);
			if (await subscriptionExists(name)) return;
			if (ticket.origin === (await origin())) {
				throw refused(
					"SAME_DATABASE",
					"the target is the database the ticket was issued in; a table cannot be replicated into itself",
				);
			}
			const occupied = await executor.query(
				`SELECT 1::text AS present FROM ${qualifiedName(namespace, ticket.dataset)} LIMIT 1`,
			);
			if (occupied.rows.length > 0) {
				throw refused(
					"TARGET_NOT_EMPTY",
					"the initial copy needs an empty target table: it cannot merge into rows already there, and would stop on the first key they share",
				);
			}
			if (input.sourceConnection === undefined) {
				throw refused(
					"SOURCE_CONNECTION_MISSING",
					"this binding was not given a way to reach the source; construct the target binding with nativeSourceConnection",
				);
			}
			const statement = createSubscriptionStatement({
				subscription: name,
				publication: ticket.publication,
				slot: ticket.slot,
			});
			let sqlState: string | undefined;
			let failed = false;
			let logged = false;
			try {
				const connection = await input.sourceConnection();
				await executor.transaction(async (tx) => {
					await tx.query(QUIET_NATIVE_LOGGING);
					const state = await tx.query(NATIVE_LOGGING_STATE);
					if (!nativeLoggingIsQuiet(state.rows[0] ?? {})) {
						logged = true;
						return;
					}
					await tx.query(PRESENT_NATIVE_SOURCE, [connection]);
					await tx.query(statement);
				});
			} catch (cause) {
				failed = true;
				sqlState = sqlStateOf(cause);
			}
			if (logged) {
				throw refused(
					"CONNECTION_WOULD_BE_LOGGED",
					"the target server logs statements with their bind parameters, and this role may not turn that off for its own transaction; the source connection string was not sent. Subscribe as a role that may set log_parameter_max_length (a superuser, or from PostgreSQL 15 one granted SET ON PARAMETER), or turn statement logging off for this role or database",
				);
			}
			if (!failed || sqlState === DUPLICATE_OBJECT) return;
			throw new PostgresDataError(
				"NATIVE_SUBSCRIBE_FAILED",
				"the target server could not create its subscription to the source. The cause is withheld because it can quote the connection string; the SQLSTATE says which kind of failure it was (08xxx: the source could not be reached or refused the login; 42501: the role may not create subscriptions; 42601: the connection string does not parse)",
				{
					detail: {
						sqlState: sqlState ?? "unknown",
						transfer: request.transfer,
					},
				},
			);
		},

		async seeded(ref): Promise<boolean> {
			const name = nativeSubscriptionName(namespace, ref.transfer);
			const state = await executor.query(NATIVE_SUBSCRIPTION_STATE, [name]);
			const row = state.rows[0];
			if (row === undefined || row.subscriptions !== "1") {
				throw lost(
					ref.transfer,
					`the subscription behind native transfer ${ref.transfer} does not exist here; it was never subscribed, or was stopped`,
				);
			}
			const ready = row.tables === "1" && row.ready === "1";
			if (!ready) await wait(pollIntervalMs);
			return ready;
		},

		async mark(ref): Promise<string> {
			await published(ref);
			const result = await executor.query(NATIVE_MARK, [ref.transfer]);
			return formatLsn(parseLsn(result.rows[0]?.mark ?? ""));
		},

		async reached(request: NativeReachedRequest): Promise<boolean> {
			const mark = formatLsn(parseLsn(request.mark));
			const slot = await published(request);
			const result = await executor.query(NATIVE_REACHED, [slot, mark]);
			const row = result.rows[0];
			if (row === undefined) {
				throw lost(
					request.transfer,
					`the replication slot behind native transfer ${request.transfer} is gone; the changes it retained cannot be recovered`,
				);
			}
			const reached = row.reached === "true";
			if (!reached) await wait(pollIntervalMs);
			return reached;
		},

		async pause(ref): Promise<void> {
			const name = nativeSubscriptionName(namespace, ref.transfer);
			if (!(await subscriptionExists(name))) return;
			await executor.query(
				`ALTER SUBSCRIPTION ${quoteIdentifier(name)} DISABLE`,
			);
			for (let attempt = 1; ; attempt += 1) {
				const state = await executor.query(NATIVE_SUBSCRIPTION_WORKERS, [name]);
				if ((state.rows[0]?.workers ?? "0") === "0") return;
				if (attempt >= RELEASE_ATTEMPTS) {
					throw new PostgresDataError(
						"NATIVE_PAUSE_FAILED",
						"the subscription behind a native transfer was disabled but a worker is still attached; it may still be applying changes from the source",
						{ detail: { transfer: ref.transfer } },
					);
				}
				await wait(pollIntervalMs);
			}
		},

		async resume(ref): Promise<void> {
			const name = nativeSubscriptionName(namespace, ref.transfer);
			if (!(await subscriptionExists(name))) return;
			await executor.query(
				`ALTER SUBSCRIPTION ${quoteIdentifier(name)} ENABLE`,
			);
		},

		async stop(ref): Promise<void> {
			await dropSubscription(nativeSubscriptionName(namespace, ref.transfer));
			await dropPublished(nativeTransferKey(ref.transfer));
		},

		async stopAll(): Promise<void> {
			const prefix = nativeSubscriptionPrefix(namespace);
			const subscriptions = await executor.query(
				"SELECT s.subname::text AS name FROM pg_subscription s WHERE s.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database()) AND left(s.subname::text, $2::integer) = $1::text",
				[prefix, String(prefix.length)],
			);
			for (const row of subscriptions.rows) {
				if (row.name !== null && row.name !== undefined) {
					await dropSubscription(row.name);
				}
			}
			await store.ready();
			const keys = await executor.query(
				`SELECT subscription FROM ${store.meta("subscriptions")} WHERE left(subscription, $2::integer) = $1::text`,
				[NATIVE_TRANSFER_KEY_PREFIX, String(NATIVE_TRANSFER_KEY_PREFIX.length)],
			);
			for (const row of keys.rows) {
				if (row.subscription !== null && row.subscription !== undefined) {
					await dropPublished(row.subscription);
				}
			}
		},
	};
}
