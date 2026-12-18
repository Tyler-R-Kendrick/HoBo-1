import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fingerprint } from "../../src/recovery/files.js";
import type { MoveRequest } from "../../src/recovery/rehearsal.js";
import { encodeSnapshot } from "../../src/recovery/snapshot.js";

export function receiptStore(parent?: string) {
	const home = mkdtempSync(join(parent ?? tmpdir(), "receipt-"));
	const file = join(home, "receipt.db");
	const image = join(home, "image");
	writeFileSync(image, "sample");
	const db = new DatabaseSync(file);
	db.exec("CREATE TABLE receipt(id INTEGER PRIMARY KEY,sha TEXT NOT NULL)");
	const insert = (id: number) =>
		db
			.prepare("INSERT INTO receipt VALUES (?,?)")
			.run(id, fingerprint(readFileSync(image)));
	insert(1);
	const capture = () => [
		{ path: "receipt.db", bytes: readFileSync(file) },
		{ path: "image", bytes: readFileSync(image) },
	];
	const objects = capture();
	const verify = async (path: string) => {
		const handle = new DatabaseSync(join(path, "receipt.db"), {
			readOnly: true,
		});
		try {
			return (
				handle.prepare("SELECT sha FROM receipt WHERE id=1").get()?.sha ===
				fingerprint(readFileSync(join(path, "image")))
			);
		} finally {
			handle.close();
		}
	};
	const input: MoveRequest = {
		source: "old",
		target: "new",
		sourceSchema: "v1",
		supportedSchemas: ["v1"],
		applicationDigest: fingerprint("pinned release"),
		routeDigest: fingerprint("route"),
		snapshotDigest: fingerprint(encodeSnapshot(objects)),
		resources: [
			{ id: "web", kind: "web", bytes: null, supported: true },
			{ id: "worker", kind: "worker", bytes: null, supported: true },
			{
				id: "database",
				kind: "database",
				bytes: objects[0].bytes.length,
				supported: true,
			},
			{
				id: "files",
				kind: "files",
				bytes: objects[1].bytes.length,
				supported: true,
			},
			{ id: "mail", kind: "external", bytes: null, supported: true },
		],
		capacityBytes: 1000000,
		availableSlots: 2,
		egressMicrosPerGB: 100000,
		overlapMicrosPerHour: 36000,
		overlapMs: 30000,
		dnsTtlMs: 400,
		freezeLimitMs: 10000,
		budgetMicros: 600,
		validatedBackup: true,
	};
	return { input, home, verify, capture, insert, db };
}
