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

export interface PlanetscalePostgresBranchPlan {
	readonly branchName: string;
	readonly parentBranch: "main";
	readonly clusterSize: Planetscale.PostgresClusterSize;
	readonly arch: "x86" | "arm";
	readonly replicas?: number;
	readonly migrationsDir?: string;
}

export function planPlanetscalePostgresBranch(
	spec: PlanetscalePostgresStackSpec,
): PlanetscalePostgresBranchPlan {
	return {
		branchName: selectDatabaseBranchForStage(spec.stage),
		parentBranch: "main",
		clusterSize: spec.clusterSize ?? "PS_10",
		arch: spec.arch ?? "arm",
		...(spec.replicas !== undefined ? { replicas: spec.replicas } : undefined),
		...(spec.migrationsDir !== undefined
			? { migrationsDir: spec.migrationsDir }
			: undefined),
	};
}

export function declarePlanetscalePostgresStack(
	spec: PlanetscalePostgresStackSpec,
) {
	const plan = planPlanetscalePostgresBranch(spec);
	return Effect.gen(function* () {
		const database = yield* Planetscale.PostgresDatabase(spec.databaseId, {
			...(spec.databaseName !== undefined
				? { name: spec.databaseName }
				: undefined),
			clusterSize: plan.clusterSize,
			arch: plan.arch,
		});
		const branch = yield* Planetscale.PostgresBranch(spec.branchId, {
			database,
			name: plan.branchName,
			parentBranch: plan.parentBranch,
			...(plan.replicas !== undefined
				? { replicas: plan.replicas }
				: undefined),
			...(plan.migrationsDir !== undefined
				? { migrationsDir: plan.migrationsDir }
				: undefined),
		});
		return {
			provider: "planetscale" as const,
			branchName: plan.branchName,
			database,
			branch,
		};
	});
}

export { Planetscale };
