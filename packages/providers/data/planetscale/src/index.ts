import * as Planetscale from "@alchemy.run/planetscale";
import { selectDatabaseBranchForStage } from "@hobo/yards";
import * as Effect from "effect/Effect";

export interface PlanetscalePostgresStackSpec {
	readonly databaseId: string;
	readonly databaseName?: string;
	readonly branchId: string;
	readonly stage: string;
	readonly clusterSize?: Planetscale.PostgresClusterSize;
	readonly arch?: "x86" | "arm";
	readonly replicas?: number;
	readonly migrationsDir?: string;
}

export function declarePlanetscalePostgresStack(
	spec: PlanetscalePostgresStackSpec,
) {
	const branchName = selectDatabaseBranchForStage(spec.stage);
	return Effect.gen(function* () {
		const database = yield* Planetscale.PostgresDatabase(spec.databaseId, {
			...(spec.databaseName !== undefined
				? { name: spec.databaseName }
				: undefined),
			clusterSize: spec.clusterSize ?? "PS_10",
			arch: spec.arch ?? "arm",
		});
		const branch = yield* Planetscale.PostgresBranch(spec.branchId, {
			database,
			name: branchName,
			parentBranch: "main",
			...(spec.replicas !== undefined
				? { replicas: spec.replicas }
				: undefined),
			...(spec.migrationsDir !== undefined
				? { migrationsDir: spec.migrationsDir }
				: undefined),
		});
		return {
			provider: "planetscale" as const,
			branchName,
			database,
			branch,
		};
	});
}

export { Planetscale };
