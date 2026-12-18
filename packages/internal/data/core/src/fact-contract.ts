import { DataCoreError } from "./errors.js";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "./json.js";

type FieldType = "u32" | "uint" | "bool" | "strings" | "json" | "string";
type Field<K extends FieldType = FieldType> = readonly [
	name: string,
	tag: number,
	kind: K,
	optional?: true,
];

interface FactSchema<K extends FieldType = FieldType> {
	readonly version: number;
	readonly fields: readonly Field<K>[];
}
type MigrationFactSchema = FactSchema<Exclude<FieldType, "uint">>;

const schemas: ReadonlyMap<string, MigrationFactSchema> = new Map<
	string,
	MigrationFactSchema
>([
	[
		"migration.Planned",
		{
			version: 2,
			fields: [
				["migrationId", 1, "string"],
				["plannedAt", 3, "string"],
				["phases", 4, "strings"],
				["pattern", 5, "string"],
				["realization", 6, "string", true],
				["profile", 7, "string", true],
				["decisionDigest", 8, "string", true],
				["custodyDigest", 9, "string", true],
				["source", 10, "string", true],
				["target", 11, "string", true],
				["dataset", 12, "string", true],
			],
		},
	],
	[
		"migration.SnapshotTaken",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["snapshotRef", 2, "string"],
				["takenAt", 3, "string"],
			],
		},
	],
	[
		"migration.PhaseApplied",
		{
			version: 2,
			fields: [
				["migrationId", 1, "string"],
				["phase", 2, "string"],
				["statements", 3, "u32", true],
				["changes", 4, "u32", true],
				["appliedAt", 5, "string"],
				["checkpoint", 6, "json", true],
				["recovered", 7, "bool", true],
			],
		},
	],
	[
		"migration.Verified",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["point", 2, "string"],
				["verifiedAt", 3, "string"],
				["count", 4, "u32", true],
				["digest", 5, "string", true],
				["compared", 6, "bool", true],
			],
		},
	],
	[
		"migration.CutOver",
		{
			version: 2,
			fields: [
				["migrationId", 1, "string"],
				["cutOverAt", 2, "string"],
				["count", 4, "u32", true],
				["digest", 5, "string", true],
				["reverseTail", 6, "bool", true],
				["reversePosition", 7, "string", true],
				["authority", 8, "string", true],
				["logPosition", 9, "string", true],
				["fenceTokenDigest", 10, "string", true],
				["fencedFrom", 11, "string", true],
			],
		},
	],
	[
		"migration.RolledBack",
		{
			version: 2,
			fields: [
				["migrationId", 1, "string"],
				["reason", 2, "string"],
				["snapshotRef", 3, "string", true],
				["rolledBackAt", 4, "string"],
				["lossless", 5, "bool", true],
				["erasuresReplayed", 6, "u32", true],
			],
		},
	],
	[
		"migration.Failed",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["reason", 2, "string"],
				["failedAt", 3, "string"],
			],
		},
	],
	[
		"migration.Exported",
		{
			version: 1,
			fields: [
				["tenant", 1, "string"],
				["exportId", 2, "string"],
				["headSeq", 3, "u32"],
				["streamCount", 4, "u32"],
				["exportedAt", 5, "string"],
			],
		},
	],
	[
		"migration.Imported",
		{
			version: 1,
			fields: [
				["tenant", 1, "string"],
				["exportId", 2, "string"],
				["importedHeadSeq", 3, "u32"],
				["streamCount", 4, "u32"],
				["importedAt", 5, "string"],
			],
		},
	],
	[
		"migration.Held",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["phase", 2, "string"],
				["reason", 3, "string"],
				["heldAt", 4, "string"],
				["compensated", 5, "bool", true],
				["before", 6, "string", true],
				["failedPhase", 7, "string", true],
			],
		},
	],
	[
		"migration.Resumed",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["phase", 2, "string"],
				["resumedAt", 3, "string"],
			],
		},
	],
	[
		"migration.Completed",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["pattern", 2, "string"],
				["completedAt", 3, "string"],
			],
		},
	],
	[
		"migration.FenceRequested",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["side", 2, "string"],
				["phase", 3, "string"],
				["requestedAt", 4, "string"],
			],
		},
	],
	[
		"migration.RollbackDecided",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["lossless", 2, "bool"],
				["decidedAt", 3, "string"],
				["erasuresFrom", 4, "string", true],
				["count", 5, "u32", true],
				["digest", 6, "string", true],
				["targetFenced", 7, "bool", true],
				["policyFindings", 8, "strings", true],
			],
		},
	],
	[
		"migration.FenceRaised",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["side", 2, "string"],
				["phase", 3, "string"],
				["fenceTokenDigest", 4, "string"],
				["raisedAt", 5, "string"],
			],
		},
	],
	[
		"migration.PhaseIntended",
		{
			version: 1,
			fields: [
				["migrationId", 1, "string"],
				["phase", 2, "string"],
				["statements", 3, "u32"],
				["intendedAt", 4, "string"],
				["retry", 5, "bool", true],
			],
		},
	],
]);

const routeSchemas: ReadonlyMap<string, FactSchema> = new Map([
	[
		"trails.RouteInitialized",
		{
			version: 1,
			fields: [
				["scope", 1, "json"],
				["source", 2, "json"],
			],
		},
	],
	[
		"trails.RouteGeneration",
		{
			version: 1,
			fields: [
				["generation", 1, "uint"],
				["migrationId", 2, "string"],
				["source", 3, "json"],
				["target", 4, "json"],
			],
		},
	],
	[
		"trails.RouteFlipped",
		{
			version: 1,
			fields: [
				["generation", 1, "uint"],
				["migrationId", 2, "string"],
				["head", 3, "uint"],
				["direction", 4, "string"],
			],
		},
	],
]);

for (const schema of [...schemas.values(), ...routeSchemas.values()]) {
	for (const field of schema.fields) Object.freeze(field);
	Object.freeze(schema.fields);
	Object.freeze(schema);
}

export function unsupportedMigrationEvidence(): DataCoreError {
	return new DataCoreError(
		"UNSUPPORTED_MIGRATION_EVIDENCE",
		"Migration journal evidence does not satisfy the current contract",
	);
}

export function migrationFactSchema(type: string): MigrationFactSchema {
	const schema = schemas.get(type);
	if (!schema) throw unsupportedMigrationEvidence();
	return schema;
}

function matches(kind: FieldType, value: JsonValue): boolean {
	switch (kind) {
		case "u32":
			return (
				isJsonNumber(value) &&
				Number.isSafeInteger(value) &&
				value >= 0 &&
				value <= 0xffffffff
			);
		case "uint":
			return isJsonNumber(value) && Number.isSafeInteger(value) && value >= 0;
		case "bool":
			return isJsonBoolean(value);
		case "strings":
			return isJsonArray(value) && value.every(isJsonString);
		case "json":
			return isJsonObject(value);
		case "string":
			return isJsonString(value);
	}
}

function containsFenceToken(value: JsonValue): boolean {
	if (isJsonArray(value)) return value.some(containsFenceToken);
	return (
		isJsonObject(value) &&
		(Object.hasOwn(value, "fenceToken") ||
			Object.values(value).some(containsFenceToken))
	);
}

export function journalFactVersion(type: string): number {
	return (routeSchemas.get(type) ?? migrationFactSchema(type)).version;
}

export function assertFactFields(type: string, data: JsonValue): void {
	const { fields } = routeSchemas.get(type) ?? migrationFactSchema(type);
	if (
		!isJsonObject(data) ||
		containsFenceToken(data) ||
		Object.keys(data).some((key) => !fields.some(([name]) => name === key))
	)
		throw unsupportedMigrationEvidence();
	for (const [name, , kind, optional] of fields) {
		const value = data[name];
		if (value === undefined ? !optional : !matches(kind, value))
			throw unsupportedMigrationEvidence();
	}
}
