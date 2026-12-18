/**
 * Scheduled logical backups of a PostgreSQL fleet (the `backupEveryMs` and
 * `backupsKept` of a Bindle's continuity policy).
 *
 * A backup is a whole copy of the writer's journal into a schema of its own,
 * `<schema>_b<taken-at-ms>`, on the fleet's backup member: a witness or
 * another database on a failure domain the writer does not share. The copy is
 * the fleet's own verified snapshot copy (`copySnapshot`: one REPEATABLE READ
 * read of the writer, every table digest-checked on the target before it
 * commits), so a backup is complete or absent, never partial. A catalog
 * table, `<schema>_backups.catalog`, written in the copy's transaction, lists
 * what was taken; the oldest beyond `backupsKept` are dropped after a new one
 * commits, so an interrupted run keeps at least the backups it had.
 *
 * The schedule is the catalog, not the process: a backup is due when the
 * newest one is `backupEveryMs` old, whichever process ticks the fleet.
 * Restore copies a backup into a member's schema the same way, and refuses a
 * member the register names writer.
 */
import {
	copySnapshot,
	inTransaction,
	type PostgresFleetLayout,
	type SqlExecutor,
	type SqlSession,
} from "@hobo/data-postgres";

import { StoragePostgresError } from "./errors.js";
import {
	parseSchemaName,
	quoteSchema,
	type SchemaName,
} from "./identifiers.js";
import type { PgPoolLike } from "./pg.js";
import { createPostgresEventStore } from "./store.js";

export type PostgresFleetBackup = Readonly<{
	name: string;
	takenAtMs: number;
	source: string;
	rows: number;
}>;

export type PostgresFleetBackupOutcome =
	| Readonly<{
			kind: "taken";
			backup: PostgresFleetBackup;
			pruned: readonly string[];
	  }>
	| Readonly<{ kind: "not-due"; nextAtMs: number }>
	| Readonly<{ kind: "failed"; message: string }>;

export interface PostgresFleetBackups {
	run(input: {
		readonly source: string;
		readonly executor: SqlExecutor;
		readonly nowMs: number;
	}): Promise<PostgresFleetBackupOutcome>;
	list(): Promise<readonly PostgresFleetBackup[]>;
	restore(input: {
		readonly target: SqlExecutor;
		readonly name?: string;
		readonly admit: (target: SqlSession) => Promise<void>;
	}): Promise<PostgresFleetBackup>;
}

export type PostgresFleetBackupsOptions = Readonly<{
	schema: SchemaName;
	everyMs: number;
	kept: number;
	layout: PostgresFleetLayout;
	pool: (schema: string) => PgPoolLike;
	executor: (pool: PgPoolLike) => SqlExecutor;
}>;

function backupFromRow(
	row: Readonly<Record<string, string | null>>,
): PostgresFleetBackup {
	return {
		name: String(row.name),
		takenAtMs: Number(row.taken_at_ms),
		source: String(row.source),
		rows: Number(row.rows),
	};
}

export function createFleetBackups(
	options: PostgresFleetBackupsOptions,
): PostgresFleetBackups {
	const catalogSchema = parseSchemaName(`${options.schema}_backups`);
	const catalog = `${quoteSchema(catalogSchema)}.catalog`;
	const home = options.pool(catalogSchema);
	const homeSql = options.executor(home);
	const withCatalogLock = <T>(run: (session: SqlSession) => Promise<T>) =>
		inTransaction(
			homeSql,
			"BEGIN ISOLATION LEVEL READ COMMITTED",
			async (session) => {
				await session.query(
					"SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
					[`hobo-fleet-backups:${catalogSchema}`],
				);
				return run(session);
			},
		);
	let prepared: Promise<void> | undefined;

	const prepare = () => {
		prepared ??= withCatalogLock(async (session) => {
			await session.query(
				`CREATE SCHEMA IF NOT EXISTS ${quoteSchema(catalogSchema)}`,
			);
			await session.query(
				`CREATE TABLE IF NOT EXISTS ${catalog} (
					name text PRIMARY KEY,
					taken_at_ms bigint NOT NULL,
					source text NOT NULL,
					rows bigint NOT NULL
				)`,
			);
		});
		prepared.catch(() => {
			prepared = undefined;
		});
		return prepared;
	};

	const readCatalog = async (
		session: SqlSession,
	): Promise<readonly PostgresFleetBackup[]> => {
		const result = await session.query(
			`SELECT name, taken_at_ms::text AS taken_at_ms, source, rows::text AS rows
			FROM ${catalog} ORDER BY taken_at_ms DESC, name DESC`,
		);
		return result.rows.map(backupFromRow);
	};

	const discardUnrecordedBackup = async (
		session: SqlSession,
		backupSql: SqlExecutor,
		name: SchemaName,
	) => {
		const recorded = await session.query(
			`SELECT name FROM ${catalog} WHERE name = $1`,
			[name],
		);
		if (recorded.rows.length === 0)
			await backupSql.query(
				`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`,
			);
	};

	const migrated = async (schema: SchemaName) => {
		const pool = options.pool(schema);
		const store = createPostgresEventStore({
			config: { schema, applicationName: "hobo-fleet-backup" },
			pool,
		});
		try {
			await store.ready();
		} finally {
			await store.end();
		}
		return pool;
	};

	return {
		async list() {
			await prepare();
			return readCatalog(homeSql);
		},
		async run({ source, executor, nowMs }) {
			try {
				await prepare();
				return await withCatalogLock(async (session) => {
					const held = await readCatalog(session);
					const newest = held[0];
					if (
						newest !== undefined &&
						newest.takenAtMs + options.everyMs > nowMs
					)
						return {
							kind: "not-due",
							nextAtMs: newest.takenAtMs + options.everyMs,
						};
					const name = parseSchemaName(`${options.schema}_b${nowMs}`);
					const pool = await migrated(name);
					const backupSql = options.executor(pool);
					let backup: PostgresFleetBackup;
					try {
						backup = await copySnapshot({
							source: executor,
							target: backupSql,
							layout: options.layout,
							admit: async () => {},
							record: async (to: SqlSession, copy) => {
								const taken = {
									name,
									takenAtMs: nowMs,
									source,
									rows: copy.rowCount,
								};
								await to.query(
									`INSERT INTO ${catalog} (name, taken_at_ms, source, rows)
									VALUES ($1, $2::bigint, $3, $4::bigint)`,
									[taken.name, taken.takenAtMs, taken.source, taken.rows],
								);
								return taken;
							},
						});
					} catch (error) {
						await discardUnrecordedBackup(session, backupSql, name).catch(
							() => {},
						);
						throw error;
					} finally {
						await pool.end();
					}
					const pruned: string[] = [];
					for (const old of (await readCatalog(session)).slice(options.kept)) {
						await session.query(
							`DROP SCHEMA IF EXISTS ${quoteSchema(parseSchemaName(old.name))} CASCADE`,
						);
						await session.query(`DELETE FROM ${catalog} WHERE name = $1`, [
							old.name,
						]);
						pruned.push(old.name);
					}
					return { kind: "taken", backup, pruned };
				});
			} catch (error) {
				return {
					kind: "failed",
					message: error instanceof Error ? error.message : String(error),
				};
			}
		},
		async restore({ target, name, admit }) {
			await prepare();
			return withCatalogLock(async (session) => {
				const held = await readCatalog(session);
				const chosen =
					name === undefined
						? held[0]
						: held.find((entry) => entry.name === name);
				if (chosen === undefined)
					throw new StoragePostgresError(
						"invalid-config",
						name === undefined
							? "the fleet holds no backup"
							: `no backup ${name}`,
					);
				const pool = options.pool(parseSchemaName(chosen.name));
				try {
					await copySnapshot({
						source: options.executor(pool),
						target,
						layout: options.layout,
						admit,
						record: async () => undefined,
					});
				} finally {
					await pool.end();
				}
				return chosen;
			});
		},
	};
}
