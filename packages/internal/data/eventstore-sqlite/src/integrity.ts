import { EventStoreError } from "@hobo/core";
import type { SqliteDriver } from "./driver.js";

export function assertIntegrity(db: SqliteDriver): void {
	const integrity = db.prepare("PRAGMA integrity_check").get();
	const integrityValue = integrity
		? String(Object.values(integrity)[0] ?? "")
		: "";
	if (integrityValue !== "ok") {
		throw new EventStoreError(
			"INTEGRITY_FAILURE",
			`PRAGMA integrity_check failed: ${integrityValue}`,
		);
	}
	const fk = db.prepare("PRAGMA foreign_key_check").all();
	if (fk.length > 0) {
		throw new EventStoreError(
			"INTEGRITY_FAILURE",
			`PRAGMA foreign_key_check found ${fk.length} violation(s)`,
		);
	}
}
