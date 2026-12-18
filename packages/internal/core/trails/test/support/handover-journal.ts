import { fenceTokenDigest } from "@hobo/data-core";
import type { DataMigrationJournal } from "../../src/migration-executor.js";

export async function recordCutover(
	journal: DataMigrationJournal,
	migrationId: string,
	fenceToken: string,
): Promise<number> {
	const at = "2026-11-10T00:00:00.000Z";
	const digest = fenceTokenDigest(fenceToken);
	const facts = [
		{
			type: "migration.Planned",
			data: {
				migrationId,
				plannedAt: at,
				phases: [],
				pattern: "snapshot-and-tail",
				realization: "hub",
			},
		},
		{
			type: "migration.FenceRequested",
			data: {
				migrationId,
				side: "source",
				phase: "fence-and-flip",
				requestedAt: at,
			},
		},
		{
			type: "migration.FenceRaised",
			data: {
				migrationId,
				side: "source",
				phase: "fence-and-flip",
				fenceTokenDigest: digest,
				raisedAt: at,
			},
		},
		{
			type: "migration.CutOver",
			data: {
				migrationId,
				cutOverAt: at,
				fenceTokenDigest: digest,
				fencedFrom: at,
			},
		},
	];
	for (const [index, fact] of facts.entries())
		await journal.append(migrationId, fact, index);
	return facts.length;
}
