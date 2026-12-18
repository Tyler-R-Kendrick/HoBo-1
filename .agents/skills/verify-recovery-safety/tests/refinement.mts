import "../../../../test/setup/install-sqlite-provider.ts";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openVolumeStore } from "../../../../packages/internal/core/control-plane/src/recovery/volume.ts";
import { transferCost } from "../../../../packages/internal/core/trails/src/recovery/rehearsal.ts";
import {
	decodeSnapshot,
	encodeSnapshot,
} from "../../../../packages/internal/core/trails/src/recovery/snapshot.ts";

const move = {
	source: "first",
	target: "second",
	applicationDigest: "a".repeat(64),
	routeDigest: "b".repeat(64),
	snapshotDigest: "c".repeat(64),
	sourceSchema: "v1",
	supportedSchemas: ["v1"],
	resources: [
		{ id: "web", kind: "web", bytes: null, supported: true },
		{ id: "worker", kind: "worker", bytes: null, supported: true },
		{ id: "db", kind: "database", bytes: 0, supported: true },
		{ id: "files", kind: "files", bytes: 0, supported: true },
	],
	capacityBytes: Number.MAX_SAFE_INTEGER,
	availableSlots: 2,
	overlapMs: 3000,
	dnsTtlMs: 10,
	freezeLimitMs: 1000,
	budgetMicros: Number.MAX_SAFE_INTEGER,
	validatedBackup: true,
} as const;
let count = 0;
for (const rate of [0, 1, 3600000, 1000000000, 900719925]) {
	for (const units of [
		0, 1, 3599999, 3600000, 3600001, 999999999, 1000000000, 1000000001,
		8000000000000,
	]) {
		const product = BigInt(units) * BigInt(rate);
		const cost = transferCost(
			{
				...move,
				egressMicrosPerGB: rate,
				overlapMicrosPerHour: rate,
			},
			units,
			units,
		);
		for (const [value, divisor] of [
			[cost.egress, 1000000000n],
			[cost.overlap, 3600000n],
		] as const) {
			assert(value !== null);
			assert(
				(BigInt(value) - 1n) * divisor < product &&
					BigInt(value) * divisor >= product,
			);
			count++;
		}
	}
}
console.log(`PASS ${count} charge boundary checks`);
for (const path of [
	"../a",
	"x//y",
	"/absolute",
	"a/../b",
	"a/.",
	"a/b/",
	"b\\c",
	"C:/file",
	"a\0z",
])
	assert.throws(() => encodeSnapshot([{ path, bytes: Buffer.alloc(0) }]));
const encoded = encodeSnapshot([{ path: "db", bytes: Buffer.from("row") }]);
for (let n = 0; n < encoded.length; n++)
	assert.throws(() => decodeSnapshot(encoded.subarray(0, n)));
assert.equal(decodeSnapshot(encoded).length, 1);
console.log(
	`PASS ${encoded.length} truncated frames and 9 unsafe paths rejected`,
);
const root = mkdtempSync(join(tmpdir(), "lease-proof-"));
try {
	const store = openVolumeStore(join(root, "volume.db"), "tenant");
	try {
		let volume = store.allocate({
			id: "data",
			origin: "created",
			region: "west",
			access: "exclusive",
			backupPolicy: "daily",
			monthlyMicros: 11,
		});
		const spec = { workload: "worker", persistent: true, region: "west" };
		for (let i = 0; i < 32; i++) {
			const removal = store.previewRemoval(volume.id);
			const mount = store.mount(volume.id, spec, volume.revision);
			assert.deepEqual(store.mount(volume.id, spec, volume.revision), mount);
			assert.throws(() =>
				store.mount(volume.id, { ...spec, workload: "other" }, volume.revision),
			);
			store.write(
				volume.id,
				mount.revision,
				spec.workload,
				"record",
				Uint8Array.of(i),
			);
			volume = store.transition(volume.id, mount.revision, "detach");
			assert.throws(() =>
				store.write(
					volume.id,
					mount.revision,
					spec.workload,
					"record",
					Uint8Array.of(0),
				),
			);
			assert.throws(() => store.remove(volume.id, removal.confirmation));
			assert.equal(volume.revision, mount.revision + 1);
		}
		console.log(
			"PASS 32 same-holder retries, competing holders, revoked writes and stale confirmations",
		);
	} finally {
		store.close();
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
