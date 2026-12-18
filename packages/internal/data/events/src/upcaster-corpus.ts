import { migrationFactSchema } from "@hobo/data-core";
import {
	type CorpusBaseline,
	createCorpusBaseline,
	createCorpusEntry,
	type EventBody,
	type EventBodySchema,
	type EventEvolutionContract,
	eventSchema,
} from "./upcaster.js";

function currentContract(
	type: string,
	body: EventBody,
): EventEvolutionContract {
	const { version, fields } = migrationFactSchema(type);
	const schema = eventSchema(
		type,
		version,
		fields.map(([name, tag, kind, optional]) => ({
			name,
			tag,
			type: kind,
			required: !optional,
		})),
	);
	return Object.freeze({
		type,
		currentVersion: version,
		schemas: Object.freeze([schema]),
		upcasters: Object.freeze([]),
		goldenCorpus: Object.freeze([
			createCorpusEntry(
				schema,
				`${type.replaceAll(".", "-")}-v${version}`,
				body,
			),
		]),
	});
}

export const MIGRATION_EVENT_CONTRACTS: readonly EventEvolutionContract[] =
	Object.freeze([
		currentContract("migration.Planned", {
			migrationId: "mig-002",
			plannedAt: "2026-11-10T00:00:00.000Z",
			phases: [
				"plan",
				"gate",
				"prepare",
				"seed",
				"converge",
				"verify",
				"shift-reads",
				"fence-and-flip",
				"soak",
				"finalize",
			],
			pattern: "snapshot-and-tail",
			realization: "hub",
			source: "postgres",
			target: "mongodb",
			dataset: "orders",
		}),
		currentContract("migration.SnapshotTaken", {
			migrationId: "mig-001",
			snapshotRef: "/data/store.db.snapshot-1",
			takenAt: "2026-08-03T00:00:01.000Z",
		}),
		currentContract("migration.PhaseApplied", {
			migrationId: "mig-002",
			phase: "converge",
			appliedAt: "2026-11-10T00:00:02.000Z",
			checkpoint: {
				applied: 12,
				position: "0/16B3748",
			},
		}),
		currentContract("migration.Verified", {
			migrationId: "mig-001",
			point: "after-backfill",
			verifiedAt: "2026-08-03T00:00:03.000Z",
		}),
		currentContract("migration.CutOver", {
			migrationId: "mig-002",
			cutOverAt: "2026-11-10T00:00:04.000Z",
			count: 42,
			digest:
				"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
			reverseTail: true,
			reversePosition: "17",
			fenceTokenDigest:
				"sha256:eca55ad89a60a18a449cd4da50a108405ee0824b7c596696c25a0d9ba8340859",
			fencedFrom: "2026-11-10T00:00:03.000Z",
		}),
		currentContract("migration.RolledBack", {
			migrationId: "mig-002",
			reason: "rolled back from soak under a reverse tail",
			rolledBackAt: "2026-11-10T00:00:05.000Z",
			lossless: true,
		}),
		currentContract("migration.Failed", {
			migrationId: "mig-001",
			reason: "restore failed after contract phase failed",
			failedAt: "2026-08-03T00:00:06.000Z",
		}),
		currentContract("migration.Exported", {
			tenant: "tenant-a",
			exportId: "export:tenant-a:1",
			headSeq: 42,
			streamCount: 7,
			exportedAt: "2026-08-03T00:00:07.000Z",
		}),
		currentContract("migration.Imported", {
			tenant: "tenant-a",
			exportId: "export:tenant-a:1",
			importedHeadSeq: 42,
			streamCount: 7,
			importedAt: "2026-08-03T00:00:08.000Z",
		}),
		currentContract("migration.Held", {
			migrationId: "mig-001",
			phase: "converge",
			reason:
				"policy verdict is negative before verify: CUSTODY_RESIDENCY_CONFLICT",
			heldAt: "2026-11-10T00:00:00.000Z",
		}),
		currentContract("migration.Resumed", {
			migrationId: "mig-001",
			phase: "verify",
			resumedAt: "2026-11-10T00:05:00.000Z",
		}),
		currentContract("migration.Completed", {
			migrationId: "mig-001",
			pattern: "snapshot-and-tail",
			completedAt: "2026-11-10T01:00:00.000Z",
		}),
		currentContract("migration.FenceRequested", {
			migrationId: "mig-002",
			side: "source",
			phase: "fence-and-flip",
			requestedAt: "2026-11-10T00:00:03.000Z",
		}),
		currentContract("migration.RollbackDecided", {
			migrationId: "mig-002",
			lossless: false,
			decidedAt: "2026-11-10T00:30:00.000Z",
			erasuresFrom: "2026-11-10T00:00:03.000Z",
		}),
		currentContract("migration.FenceRaised", {
			migrationId: "mig-003",
			side: "source",
			phase: "fence-and-flip",
			fenceTokenDigest:
				"sha256:eca55ad89a60a18a449cd4da50a108405ee0824b7c596696c25a0d9ba8340859",
			raisedAt: "2026-11-10T00:00:03.500Z",
		}),
		currentContract("migration.PhaseIntended", {
			migrationId: "mig-003",
			phase: "contract",
			statements: 1,
			intendedAt: "2026-11-10T00:00:02.500Z",
		}),
	]);

export function currentMigrationEventSchema(
	type: string,
): EventBodySchema | undefined {
	return MIGRATION_EVENT_CONTRACTS.find((contract) => contract.type === type)
		?.schemas[0];
}

export function migrationCorpusBaseline(): CorpusBaseline {
	return createCorpusBaseline(
		MIGRATION_EVENT_CONTRACTS.flatMap((contract) => contract.goldenCorpus),
	);
}
