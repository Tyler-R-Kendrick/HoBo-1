/**
 * `migration.postgres.pg-dump/v1`.
 *
 * Same non-negotiables as everywhere else in this package: argv arrays through
 * the injected {@link ProcessRunner}, no shell, credentials in the libpq
 * environment rather than on the command line. `--dbname=<uri>` would be
 * shorter and would publish the password to every `ps` on the host.
 *
 * `migration.postgres.logical-copy/v1` is deliberately **not** offered: Prisma
 * does not document logical-replication access on a claimable database, and
 * advertising a migration path that fails at execution time is worse than
 * advertising one fewer.
 */

import {
	type MigrationDriverOptions,
	type PostgresMigrationDriver,
	postgresMigration,
} from "@hobo/manifest-bindings/postgres";
import { parsePostgresConnectionUri } from "./connection-string.js";
import { resolveSecret } from "./custody.js";
import {
	containsControlChar,
	PrismaProviderError,
	redactProviderText,
} from "./errors.js";

export type {
	MigrationDriverOptions,
	MigrationOutcome,
	PgDumpFormat,
	PgDumpSpec,
	PgRestoreSpec,
	PostgresMigrationDriver,
	PostgresTarget,
} from "@hobo/manifest-bindings/postgres";
export { libpqEnv, PG_DUMP_FORMATS } from "@hobo/manifest-bindings/postgres";
export const ARGV_CREDENTIAL_PATTERNS: readonly RegExp[] = [
	/postgres(?:ql)?:\/\//i,
	/prisma\+postgres:\/\//i,
	/(?:^|[=\s])(?:--)?password[=\s]/i,
	/\bapi_key=/i,
	/\/\/[^/\s:@]+:[^/\s:@]+@/u,
];
const migration = postgresMigration({
	ProviderError: PrismaProviderError,
	redactProviderText,
	containsControlChar,
	parsePostgresConnectionUri,
	resolveSecret,
	credentialPatterns: ARGV_CREDENTIAL_PATTERNS,
});
export const { assertArgvSafe, buildPgDumpArgv, buildPgRestoreArgv } =
	migration;
export function createPostgresMigrationDriver(
	options: MigrationDriverOptions,
): PostgresMigrationDriver {
	const { dump, restore } = migration.createPostgresMigrationDriver(options);
	return { dump, restore };
}
