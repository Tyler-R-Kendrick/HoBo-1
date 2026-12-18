import { generateKeySync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { SignedEnvelopeSchema } from "@hobo/fleet-core";
import { expect, it, vi } from "vitest";
import { createFileKeyStore } from "../../src/keystore/index.js";
import {
	restoreFleetWorker,
	snapshotFleetWorker,
	type WorkerRestorePorts,
} from "../../src/keystore/recovery.js";

it("restores a fenced projection without rolling authority back or redispatching pending receipts", async () => {
	const home = await mkdtemp(join(tmpdir(), "hobo-recovery-"));
	try {
		const old = createFileKeyStore(join(home, "old"));
		const fresh = createFileKeyStore(join(home, "new"));
		await old.writeState({
			...(await old.readState()),
			generation: 7,
			pendingRefreshNonce: new Uint8Array([1]),
			seenOrderIds: ["one"],
			lastSequence: { orders: 10 },
			pendingReceipts: [create(SignedEnvelopeSchema, { keyId: "original" })],
		});
		await fresh.open();
		await fresh.rotateOperational();
		await fresh.writeState({ ...(await fresh.readState()), generation: 9 });
		const key = generateKeySync("aes", { length: 256 });
		const { point, sealed } = await snapshotFleetWorker(
			old,
			{ worker: "one", tenant: "acme", epoch: 2, capturedAt: 100 },
			key,
		);
		let current = 2;
		const reconcile = vi.fn(async () => true);
		const ports: WorkerRestorePorts = {
			nowMs: () => 110,
			maxAgeMs: 20,
			reconcile,
			async installIfFenced(checkpoint, projection) {
				if (checkpoint.epoch !== current) return false;
				current++;
				await fresh.writeState({ ...(await fresh.readState()), ...projection });
				return true;
			},
		};
		await expect(
			restoreFleetWorker({ ...point, tenant: "other" }, sealed, key, ports),
		).rejects.toThrow();
		await expect(
			restoreFleetWorker(point, sealed.slice(0, -1), key, ports),
		).rejects.toThrow();
		await expect(
			restoreFleetWorker(point, sealed, key, { ...ports, maxAgeMs: 5 }),
		).rejects.toThrow();
		await expect(
			restoreFleetWorker(point, sealed, key, {
				...ports,
				reconcile: async () => false,
			}),
		).rejects.toThrow("unresolved");
		expect(current).toBe(2);
		expect(await restoreFleetWorker(point, sealed, key, ports)).toEqual({
			ageMs: 10,
			elapsedMs: 0,
			orders: 1,
			receipts: 1,
		});
		expect(reconcile).toHaveBeenCalledOnce();
		expect(await fresh.readState()).toMatchObject({
			generation: 9,
			pendingRefreshNonce: undefined,
			pendingReceipts: [],
			seenOrderIds: ["one"],
			lastSequence: { orders: 10 },
		});
		await expect(restoreFleetWorker(point, sealed, key, ports)).rejects.toThrow(
			"fenced",
		);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
