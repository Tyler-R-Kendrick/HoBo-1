import type { SecretResolverPort } from "./claimable-custody.js";
import type { SecretRef, SecretValue } from "./secret-ref.js";
export type ProcessRunOptions = {
	readonly env: Readonly<Record<string, string>>;
	readonly stdin?: string;
	readonly timeoutMs: number;
	readonly cwd?: string;
};

export type ProcessResult = {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
};

export interface ProcessRunner {
	run(
		argv: readonly string[],
		options: ProcessRunOptions,
	): Promise<ProcessResult>;
}

export const PG_DUMP_FORMATS = ["custom", "directory", "tar", "plain"] as const;

export type PgDumpFormat = (typeof PG_DUMP_FORMATS)[number];

export type PostgresTarget = {
	readonly host: string;
	readonly port: number;
	readonly database: string;
	readonly username: string;
	readonly sslMode: "require" | "verify-full" | "prefer";
};

export type PgDumpSpec = {
	readonly target: PostgresTarget;
	readonly filePath: string;
	readonly format: PgDumpFormat;
	readonly schemaOnly?: boolean;
	readonly dataOnly?: boolean;
	readonly noOwner?: boolean;
	readonly binary?: string;
};

export type PgRestoreSpec = {
	readonly target: PostgresTarget;
	readonly filePath: string;
	readonly noOwner?: boolean;
	readonly cleanFirst?: boolean;
	readonly binary?: string;
};

export function libpqEnv(
	target: PostgresTarget,
	password: string,
): Readonly<Record<string, string>> {
	return Object.freeze({
		PGHOST: target.host,
		PGPORT: String(target.port),
		PGUSER: target.username,
		PGDATABASE: target.database,
		PGPASSWORD: password,
		PGSSLMODE: target.sslMode,
		PGCONNECT_TIMEOUT: "15",
	});
}

export type MigrationOutcome = {
	readonly ok: boolean;
	readonly code: number;
	readonly argv: readonly string[];
	readonly stderr: string;
};

export type MigrationDriverOptions = {
	readonly runner: ProcessRunner;
	readonly resolver: SecretResolverPort;
	readonly defaultTimeoutMs?: number;
};

export type PostgresMigrationDriver = {
	dump(input: {
		readonly credentialRef: SecretRef;
		readonly filePath: string;
		readonly format?: PgDumpFormat;
		readonly schemaOnly?: boolean;
		readonly noOwner?: boolean;
		readonly timeoutMs?: number;
	}): Promise<MigrationOutcome>;
	restore(input: {
		readonly credentialRef: SecretRef;
		readonly filePath: string;
		readonly noOwner?: boolean;
		readonly cleanFirst?: boolean;
		readonly timeoutMs?: number;
	}): Promise<MigrationOutcome>;
};

export type LogicalMigrationDriver = PostgresMigrationDriver & {
	applySourceStatements(input: {
		readonly credentialRef: SecretRef;
		readonly statements: readonly string[];
		readonly timeoutMs?: number;
	}): Promise<MigrationOutcome>;
};
export function postgresMigration({
	ProviderError,
	redactProviderText,
	containsControlChar,
	parsePostgresConnectionUri,
	resolveSecret,
	credentialPatterns: ARGV_CREDENTIAL_PATTERNS,
}: {
	ProviderError: new (
		code: "MIGRATION_FAILED",
		message: string,
		options?: { detail: { code: number; command: string } },
	) => Error;
	redactProviderText: (message: string, limit: number) => string;
	containsControlChar: (value: string) => boolean;
	parsePostgresConnectionUri: (uri: string) => Omit<
		PostgresTarget,
		"sslMode"
	> & {
		parameters: Readonly<Record<string, string>>;
	};
	resolveSecret: (
		resolver: SecretResolverPort,
		ref: SecretRef,
	) => Promise<SecretValue>;
	credentialPatterns: readonly RegExp[];
}) {
	function assertArgvValue(value: string, what: string): string {
		if (value.length === 0 || value.length > 1024) {
			throw new ProviderError(
				"MIGRATION_FAILED",
				`${what} must be 1-1024 characters`,
			);
		}
		if (containsControlChar(value)) {
			throw new ProviderError(
				"MIGRATION_FAILED",
				`${what} contains a control character and cannot be passed to a child process`,
			);
		}
		return value;
	}

	function assertArgvSafe(argv: readonly string[]): readonly string[] {
		if (argv.length === 0) {
			throw new ProviderError(
				"MIGRATION_FAILED",
				"refusing to run an empty argv",
			);
		}
		for (const element of argv) {
			assertArgvValue(element, "argv element");
			for (const pattern of ARGV_CREDENTIAL_PATTERNS) {
				if (pattern.test(element)) {
					throw new ProviderError(
						"MIGRATION_FAILED",
						"refusing to place credential-shaped material in argv; pass it through the environment or stdin",
					);
				}
			}
		}
		return argv;
	}

	function targetArgv(target: PostgresTarget): readonly string[] {
		return [
			`--host=${assertArgvValue(target.host, "host")}`,
			`--port=${String(target.port)}`,
			`--username=${assertArgvValue(target.username, "username")}`,
			`--dbname=${assertArgvValue(target.database, "database name")}`,
			"--no-password",
		];
	}

	function buildPgDumpArgv(spec: PgDumpSpec): readonly string[] {
		if (spec.schemaOnly === true && spec.dataOnly === true) {
			throw new ProviderError(
				"MIGRATION_FAILED",
				"pg_dump cannot be both schema-only and data-only",
			);
		}
		return assertArgvSafe([
			assertArgvValue(spec.binary ?? "pg_dump", "pg_dump binary"),
			...targetArgv(spec.target),
			`--format=${spec.format}`,
			`--file=${assertArgvValue(spec.filePath, "dump file path")}`,
			...(spec.schemaOnly === true ? ["--schema-only"] : []),
			...(spec.dataOnly === true ? ["--data-only"] : []),
			...(spec.noOwner === true ? ["--no-owner", "--no-acl"] : []),
		]);
	}

	function buildPgRestoreArgv(spec: PgRestoreSpec): readonly string[] {
		return assertArgvSafe([
			assertArgvValue(spec.binary ?? "pg_restore", "pg_restore binary"),
			...targetArgv(spec.target),
			...(spec.noOwner === true ? ["--no-owner", "--no-acl"] : []),
			...(spec.cleanFirst === true ? ["--clean", "--if-exists"] : []),
			assertArgvValue(spec.filePath, "dump file path"),
		]);
	}

	function buildPsqlArgv(
		target: PostgresTarget,
		binary = "psql",
	): readonly string[] {
		const argv = [
			assertArgvValue(binary, "psql binary"),
			...targetArgv(target),
			"--no-psqlrc",
			"--quiet",
			"--set=ON_ERROR_STOP=1",
			"--file=-",
		];
		return assertArgvSafe(argv);
	}

	async function targetFromRef(
		resolver: SecretResolverPort,
		ref: SecretRef,
	): Promise<{ readonly target: PostgresTarget; readonly password: string }> {
		const secret = await resolveSecret(resolver, ref);
		const uri = secret.expose();
		const parts = parsePostgresConnectionUri(uri);
		const password = new URL(uri).password;
		if (password === "") {
			throw new ProviderError(
				"MIGRATION_FAILED",
				"the resolved connection string carries no password",
			);
		}
		const sslModeParameter = parts.parameters.sslmode;
		return {
			target: {
				host: parts.host,
				port: parts.port,
				database: parts.database,
				username: parts.username,
				sslMode:
					sslModeParameter === "verify-full"
						? "verify-full"
						: sslModeParameter === "prefer"
							? "prefer"
							: "require",
			},
			password: decodeURIComponent(password),
		};
	}

	function createPostgresMigrationDriver(
		options: MigrationDriverOptions,
	): LogicalMigrationDriver {
		const defaultTimeoutMs = options.defaultTimeoutMs ?? 600_000;

		async function run(
			argv: readonly string[],
			env: Readonly<Record<string, string>>,
			timeoutMs: number,
			stdin?: string,
		): Promise<MigrationOutcome> {
			const result = await options.runner.run(assertArgvSafe(argv), {
				env,
				timeoutMs,
				...(stdin !== undefined ? { stdin } : undefined),
			});
			const stderr = redactProviderText(result.stderr, 512);
			if (result.code !== 0) {
				throw new ProviderError(
					"MIGRATION_FAILED",
					`${argv[0] ?? "migration"} exited with code ${result.code}: ${stderr}`,
					{ detail: { code: result.code, command: argv[0] ?? "" } },
				);
			}
			return { ok: true, code: result.code, argv, stderr };
		}

		return {
			async dump(input) {
				const { target, password } = await targetFromRef(
					options.resolver,
					input.credentialRef,
				);
				return run(
					buildPgDumpArgv({
						target,
						filePath: input.filePath,
						format: input.format ?? "custom",
						...(input.schemaOnly !== undefined
							? { schemaOnly: input.schemaOnly }
							: undefined),
						...(input.noOwner !== undefined
							? { noOwner: input.noOwner }
							: undefined),
					}),
					libpqEnv(target, password),
					input.timeoutMs ?? defaultTimeoutMs,
				);
			},

			async restore(input) {
				const { target, password } = await targetFromRef(
					options.resolver,
					input.credentialRef,
				);
				return run(
					buildPgRestoreArgv({
						target,
						filePath: input.filePath,
						...(input.noOwner !== undefined
							? { noOwner: input.noOwner }
							: undefined),
						...(input.cleanFirst !== undefined
							? { cleanFirst: input.cleanFirst }
							: undefined),
					}),
					libpqEnv(target, password),
					input.timeoutMs ?? defaultTimeoutMs,
				);
			},

			async applySourceStatements(input) {
				const { target, password } = await targetFromRef(
					options.resolver,
					input.credentialRef,
				);
				for (const statement of input.statements) {
					assertArgvValue(statement.replace(/\n/gu, " "), "SQL statement");
				}
				return run(
					buildPsqlArgv(target),
					libpqEnv(target, password),
					input.timeoutMs ?? defaultTimeoutMs,
					`${input.statements.join("\n")}\n`,
				);
			},
		};
	}
	return {
		assertArgvSafe,
		buildPgDumpArgv,
		buildPgRestoreArgv,
		buildPsqlArgv,
		createPostgresMigrationDriver,
	};
}
