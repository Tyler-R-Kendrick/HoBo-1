import type { DataStoreEngine, DataStoreProvider } from "@hobo/core";

const PROVIDER_ENGINES: Readonly<Record<DataStoreProvider, DataStoreEngine>> =
	Object.freeze({
		"sqlite-local": "sqlite",
		"cloudflare-d1": "sqlite",
		"supabase-postgres": "postgres",
		"aws-rds": "other",
		"gcp-cloudsql": "other",
		"azure-sql": "sqlserver",
		"neon-postgres": "postgres",
		"prisma-postgres": "postgres",
		"pgedge-cloud": "postgres",
		"planetscale-postgres": "postgres",
		"azure-postgres-flexible": "postgres",
		"azure-horizondb": "postgres",
		"aws-rds-postgres": "postgres",
		"aws-aurora-postgres": "postgres",
		"gcp-cloudsql-postgres": "postgres",
		"gcp-alloydb": "postgres",
		"self-hosted-postgres": "postgres",
		other: "other",
	});

export function engineOfDataStoreProvider(
	provider: DataStoreProvider,
): DataStoreEngine {
	return Object.hasOwn(PROVIDER_ENGINES, provider)
		? (PROVIDER_ENGINES[provider] ?? "other")
		: "other";
}

export const DATA_STORE_PROVIDERS: readonly DataStoreProvider[] = Object.freeze(
	Object.keys(PROVIDER_ENGINES),
);

export const DATA_STORE_PROVIDER_FAMILIES = Object.freeze({
	"aws-rds-postgres": "aws-rds",
	"gcp-cloudsql-postgres": "gcp-cloudsql",
} as const satisfies Partial<Record<DataStoreProvider, DataStoreProvider>>);
