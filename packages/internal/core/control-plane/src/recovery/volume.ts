import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { isJsonNumber, isJsonString } from "@hobo/core/json";
import {
	openSqlite,
	type SqliteResultRow,
	sqliteProvider,
} from "@hobo/core/sqlite";

export interface VolumeSpec {
	readonly id: string;
	readonly region: string;
	readonly origin: "created" | "adopted";
	readonly access: "exclusive" | "read-only";
	readonly backupPolicy: string;
	readonly monthlyMicros: number | null;
}

export interface VolumeMount {
	readonly persistent: boolean;
	readonly region: string;
	readonly workload: string;
}

export type VolumeTransition = "pause" | "resume" | "teardown" | "detach";

function name(value: string) {
	if (!isJsonString(value) || !/^[\w.:-]{1,180}$/.test(value))
		throw new Error("Invalid volume identifier");
	return value;
}

function definition(spec: VolumeSpec) {
	const { origin, access, monthlyMicros } = spec;
	if (
		(origin !== "created" && origin !== "adopted") ||
		(access !== "exclusive" && access !== "read-only") ||
		(monthlyMicros !== null &&
			(!Number.isSafeInteger(monthlyMicros) || monthlyMicros < 0))
	)
		throw new Error("Invalid ownership, access or retained cost");
	return {
		id: name(spec.id),
		region: name(spec.region),
		origin,
		access,
		backupPolicy: name(spec.backupPolicy),
		monthlyMicros,
	};
}

function decode(row: SqliteResultRow) {
	const {
		tenant,
		id,
		region,
		origin,
		access,
		backupPolicy,
		monthlyMicros,
		revision,
		workload,
		phase,
	} = row;
	if (
		!isJsonString(tenant) ||
		!isJsonString(id) ||
		!isJsonString(region) ||
		!isJsonString(backupPolicy) ||
		(origin !== "created" && origin !== "adopted") ||
		(access !== "exclusive" && access !== "read-only") ||
		(monthlyMicros !== null && !isJsonNumber(monthlyMicros)) ||
		!isJsonNumber(revision) ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		(workload !== null && !isJsonString(workload)) ||
		(phase !== "retained" && phase !== "mounted" && phase !== "paused") ||
		(phase === "retained") !== (workload === null)
	)
		throw new Error("Invalid stored volume");
	return {
		...definition({ id, region, origin, access, backupPolicy, monthlyMicros }),
		tenant: name(tenant),
		revision,
		workload: workload === null ? null : name(workload),
		phase,
	};
}

function deletionDigest(state: ReturnType<typeof decode>) {
	return createHash("sha256")
		.update("delete-volume/v1:")
		.update(JSON.stringify(state))
		.digest("hex");
}

export function openVolumeStore(location: string, tenant: string) {
	name(tenant);
	if (!isAbsolute(location) || sqliteProvider().storage !== "filesystem")
		throw new Error("A durable local SQLite partition is required");
	const db = openSqlite(location, { timeout: 5000 });
	try {
		db.exec(`
 PRAGMA foreign_keys = ON;
 PRAGMA synchronous = FULL;
 CREATE TABLE IF NOT EXISTS recovery_volumes (
 tenant TEXT NOT NULL, id TEXT NOT NULL, region TEXT NOT NULL,
 origin TEXT NOT NULL, access TEXT NOT NULL, backupPolicy TEXT NOT NULL,
 monthlyMicros INTEGER, revision INTEGER NOT NULL, workload TEXT,
 phase TEXT NOT NULL, PRIMARY KEY (tenant,id),
 CHECK ((phase IN ('mounted','paused')) = (workload IS NOT NULL)),
 CHECK (phase!='removed' OR origin='created')) STRICT;
 CREATE TABLE IF NOT EXISTS recovery_blocks (
 tenant TEXT NOT NULL, id TEXT NOT NULL, object TEXT NOT NULL, data BLOB NOT NULL,
 PRIMARY KEY (tenant,id,object), FOREIGN KEY (tenant,id) REFERENCES recovery_volumes(tenant,id)) STRICT;`);
	} catch (error) {
		db.close();
		throw error;
	}
	function commit<T>(apply: () => T) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = apply();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}
	function inspect(id: string) {
		const row = db
			.prepare(
				"SELECT * FROM recovery_volumes WHERE tenant=? AND id=? AND phase!='removed'",
			)
			.get(tenant, name(id));
		if (!row) throw new Error("No retained volume for this tenant");
		return decode(row);
	}
	function inventory() {
		return db
			.prepare(
				"SELECT * FROM recovery_volumes WHERE tenant=? AND phase!='removed' ORDER BY id",
			)
			.all(tenant)
			.map(decode);
	}
	function checked(id: string, expected: number) {
		const state = inspect(id);
		if (state.revision !== expected)
			throw new Error("Stale volume lease. Refresh the inventory.");
		return state;
	}
	function update(
		id: string,
		workload: string | null,
		phase: "mounted" | "paused" | "retained",
	) {
		db.prepare(
			"UPDATE recovery_volumes SET phase=?,workload=?,revision=revision+1 WHERE tenant=? AND id=?",
		).run(phase, workload, tenant, id);
		return inspect(id);
	}
	function previewRemoval(id: string) {
		const state = inspect(id);
		if (state.phase !== "retained" || state.origin !== "created")
			throw new Error("Only a detached, created volume can be removed");
		return { ...state, confirmation: deletionDigest(state) };
	}
	function requireAccess(id: string, revision: number, workload: string) {
		const state = checked(id, revision);
		if (state.phase !== "mounted" || state.workload !== name(workload))
			throw new Error("Volume is not mounted by this workload");
		return state;
	}
	return {
		inspect,
		inventory,
		previewRemoval,
		close: () => db.close(),
		allocate(input: VolumeSpec) {
			const spec = definition(input);
			return commit(() => {
				db.prepare(
					"INSERT INTO recovery_volumes VALUES(?,?,?,?,?,?,?,1,NULL,'retained') ON CONFLICT(tenant,id) DO NOTHING",
				).run(
					tenant,
					spec.id,
					spec.region,
					spec.origin,
					spec.access,
					spec.backupPolicy,
					spec.monthlyMicros,
				);
				const found = inspect(spec.id);
				if (JSON.stringify(definition(found)) !== JSON.stringify(spec))
					throw new Error("A different volume already owns this identity");
				return found;
			});
		},
		mount(id: string, target: VolumeMount, expected: number) {
			return commit(() => {
				const current = inspect(id);
				if (target.persistent !== true || current.region !== target.region)
					throw new Error(
						"Mount requires persistent compute in the volume region",
					);
				const workload = name(target.workload);
				if (
					current.phase === "mounted" &&
					current.workload === workload &&
					current.revision === expected + 1
				)
					return current;
				if (current.revision !== expected || current.phase !== "retained")
					throw new Error("The mount requires the current detached revision");
				return update(id, workload, "mounted");
			});
		},
		transition(id: string, expected: number, action: VolumeTransition) {
			return commit(() => {
				const current = checked(id, expected);
				if (action === "pause" && current.phase === "mounted")
					return update(id, current.workload, "paused");
				if (action === "resume" && current.phase === "paused")
					return update(id, current.workload, "mounted");
				if (action === "detach" || action === "teardown")
					return current.phase === "retained"
						? current
						: update(id, null, "retained");
				throw new Error("Incompatible volume transition");
			});
		},
		write(
			id: string,
			revision: number,
			workload: string,
			object: string,
			data: Uint8Array,
		) {
			commit(() => {
				if (requireAccess(id, revision, workload).access !== "exclusive")
					throw new Error("Read-only mount");
				db.prepare(
					"INSERT INTO recovery_blocks VALUES(?,?,?,?) ON CONFLICT(tenant,id,object) DO UPDATE SET data=excluded.data",
				).run(tenant, id, name(object), data);
			});
		},
		read(id: string, revision: number, workload: string, object: string) {
			return commit(() => {
				requireAccess(id, revision, workload);
				const data = db
					.prepare(
						"SELECT data FROM recovery_blocks WHERE tenant=? AND id=? AND object=?",
					)
					.get(tenant, id, name(object))?.data;
				if (data !== undefined && !(data instanceof Uint8Array))
					throw new Error("Invalid volume contents");
				return data;
			});
		},
		remove(id: string, confirmation: string) {
			return commit(() => {
				if (previewRemoval(id).confirmation !== confirmation)
					throw new Error(
						"Confirm the current volume deletion target separately",
					);
				db.prepare("DELETE FROM recovery_blocks WHERE tenant=? AND id=?").run(
					tenant,
					id,
				);
				db.prepare(
					"UPDATE recovery_volumes SET phase='removed',revision=revision+1 WHERE tenant=? AND id=?",
				).run(tenant, id);
				const residual = inventory();
				if (
					residual.some((v) => v.id === id) ||
					db
						.prepare("SELECT 1 FROM recovery_blocks WHERE tenant=? AND id=?")
						.get(tenant, id)
				)
					throw new Error("Deletion verification failed");
				return residual;
			});
		},
	};
}
