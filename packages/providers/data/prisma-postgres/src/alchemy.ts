import * as Prisma from "@alchemy.run/prisma";
import { selectDatabaseBranchForStage } from "@hobo/yards";
import * as Effect from "effect/Effect";

export interface PrismaPostgresStackSpec {
	readonly projectId: string;
	readonly projectName?: string;
	readonly databaseId: string;
	readonly databaseName?: string;
	readonly stage: string;
	readonly region?: Prisma.Types.PrismaRegionId;
	readonly databaseRegion?: Prisma.Types.PrismaDatabaseRegionId;
}

export function declarePrismaPostgresStack(spec: PrismaPostgresStackSpec) {
	const branchName = selectDatabaseBranchForStage(spec.stage);
	return Effect.gen(function* () {
		const project = yield* Prisma.Project(spec.projectId, {
			...(spec.projectName !== undefined
				? { name: spec.projectName }
				: undefined),
			createDatabase: false,
			...(spec.region !== undefined ? { region: spec.region } : undefined),
		});
		const database = yield* Prisma.Database(spec.databaseId, {
			project,
			name: spec.databaseName ?? `${spec.databaseId}-${branchName}`,
			...(spec.databaseRegion !== undefined
				? { region: spec.databaseRegion }
				: undefined),
		});
		return {
			provider: "prisma" as const,
			branchName,
			project,
			database,
		};
	});
}

export { Prisma };
