/**
 * `migration.postgres.pg-dump/v1` and `migration.postgres.logical-copy/v1`.
 *
 * Two rules hold this together and neither is negotiable:
 *
 * - Every external command is an argv array handed to an injected
 *   {@link ProcessRunner}. There is no shell, no string concatenation, and no
 *   interpolation, so a database named `x; rm -rf /` is one inert argv element
 *   rather than a second command.
 * - Credentials reach the child through the environment (libpq `PGPASSWORD`)
 *   or stdin, never argv. `--dbname=<uri>` would be the convenient call and it
 *   is the one that puts the password in `ps` output for every user on the box.
 */

import { postgresMigration } from "@hobo/manifest-bindings/postgres";
import { parsePostgresConnectionUri } from "./connection-string.js";
import { resolveSecret } from "./custody.js";
import {
	containsControlChar,
	NeonProviderError,
	redactProviderText,
} from "./errors.js";

export type {
	LogicalMigrationDriver as PostgresMigrationDriver,
	MigrationDriverOptions,
	MigrationOutcome,
	PgDumpFormat,
	PgDumpSpec,
	PgRestoreSpec,
	PostgresTarget,
	ProcessResult,
	ProcessRunner,
	ProcessRunOptions,
} from "@hobo/manifest-bindings/postgres";
export { libpqEnv, PG_DUMP_FORMATS } from "@hobo/manifest-bindings/postgres";
export const ARGV_CREDENTIAL_PATTERNS: readonly RegExp[] = [
	/postgres(?:ql)?:\/\//i,
	/\bnpg_[A-Za-z0-9_-]{4,}/u,
	/(?:^|[=\s])(?:--)?password[=\s]/i,
	/\/\/[^/\s:@]+:[^/\s:@]+@/u,
];
const migration = postgresMigration({
	ProviderError: NeonProviderError,
	redactProviderText,
	containsControlChar,
	parsePostgresConnectionUri,
	resolveSecret,
	credentialPatterns: ARGV_CREDENTIAL_PATTERNS,
});
export const {
	assertArgvSafe,
	buildPgDumpArgv,
	buildPgRestoreArgv,
	buildPsqlArgv,
	createPostgresMigrationDriver,
} = migration;
export type LogicalCopyPlan = {
	readonly profile: "migration.postgres.logical-copy/v1";
	readonly publicationName: string;
	readonly subscriptionName: string;
	readonly sourceStatements: readonly string[];
	readonly destinationStatementsRequireDsn: true;
};

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;

/**
 * Build the source-side statements for a logical-replication copy.
 *
 * The destination side needs `CREATE SUBSCRIPTION ... CONNECTION '<dsn>'`,
 * which embeds a credential in SQL text. That statement is therefore never
 * assembled here; the caller composes it inside the resolved-secret scope and
 * sends it on stdin.
 */
export function buildLogicalCopyPlan(input: {
	readonly publicationName: string;
	readonly subscriptionName: string;
	readonly tables?: readonly string[];
	readonly logicalReplicationEnabled: boolean;
}): LogicalCopyPlan {
	if (!input.logicalReplicationEnabled) {
		throw new NeonProviderError(
			"MIGRATION_FAILED",
			"logical copy needs a database created with enable_logical_replication=true; Neon cannot turn it on for an existing claimable database",
		);
	}
	for (const name of [input.publicationName, input.subscriptionName]) {
		if (!SQL_IDENTIFIER.test(name)) {
			throw new NeonProviderError(
				"MIGRATION_FAILED",
				"publication and subscription names must be plain lowercase SQL identifiers",
			);
		}
	}
	for (const table of input.tables ?? []) {
		if (!SQL_IDENTIFIER.test(table)) {
			throw new NeonProviderError(
				"MIGRATION_FAILED",
				"table names for a logical copy must be plain lowercase SQL identifiers",
			);
		}
	}
	const scope =
		input.tables === undefined || input.tables.length === 0
			? "FOR ALL TABLES"
			: `FOR TABLE ${input.tables.join(", ")}`;
	return {
		profile: "migration.postgres.logical-copy/v1",
		publicationName: input.publicationName,
		subscriptionName: input.subscriptionName,
		sourceStatements: [`CREATE PUBLICATION ${input.publicationName} ${scope};`],
		destinationStatementsRequireDsn: true,
	};
}
