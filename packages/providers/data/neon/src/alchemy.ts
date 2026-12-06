import * as Neon from "@alchemy.run/neon";
import type * as Migrations from "@alchemy.run/sql/Migrations";
import {
	isProductionYardStage,
	selectDatabaseBranchForStage,
} from "@hobo/yards";
import * as Effect from "effect/Effect";

export interface NeonPostgresStackSpec {
	readonly projectId: string;
	readonly projectName?: string;
	readonly branchId: string;
	readonly stage: string;
	readonly region?: Neon.NeonRegion;
	readonly pgVersion?: Neon.NeonPgVersion;
	readonly migrations?: Migrations.MigrationsInput;
	readonly roleId?: string;
	readonly roleName?: string;
}

export function declareNeonPostgresStack(spec: NeonPostgresStackSpec) {
	const branchName = selectDatabaseBranchForStage(spec.stage);
	const isProduction = isProductionYardStage(spec.stage);
	return Effect.gen(function* () {
		const project = yield* Neon.Project(spec.projectId, {
			...(spec.projectName !== undefined
				? { name: spec.projectName }
				: undefined),
			region: spec.region ?? "aws-us-east-1",
			pgVersion: spec.pgVersion ?? 17,
		});
		const branch = yield* Neon.Branch(spec.branchId, {
			project,
			name: branchName,
			protected: isProduction,
			...(spec.migrations !== undefined
				? { migrations: spec.migrations }
				: undefined),
		});
		const role =
			spec.roleId !== undefined
				? yield* Neon.Role(spec.roleId, {
						branch,
						name: spec.roleName ?? "hobo_app",
					})
				: undefined;
		return {
			provider: "neon" as const,
			branchName,
			project,
			branch,
			role,
		};
	});
}

export { Neon };
