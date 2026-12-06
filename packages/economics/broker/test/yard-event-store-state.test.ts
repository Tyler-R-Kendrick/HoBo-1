import { describe, expect, it } from "vitest";
import {
	emptyYardEventStoreState,
	foldYardEventStore,
	foldYardEventStoreAll,
	inventorySnapshotFromFold,
	localYardInstance,
	restoreYardEventStore,
	snapshotYardEventStore,
	YARD_EVENTS,
	yardEvent,
} from "../src/index.js";

const yardOf = (yardId: string) =>
	localYardInstance({ yardId, ownerTenantId: "t1", providerId: "local" });

const empty = () => emptyYardEventStoreState("broker:test");

const fold = (...events: Parameters<typeof yardEvent>[]) =>
	foldYardEventStoreAll(
		"broker:test",
		events.map((args) => yardEvent(...args)),
	);

describe("yard event store state projection", () => {
	it("creates frozen empty state, advances monotonic sequence, and ignores no-op events", () => {
		const e = empty();
		expect(e.brokerId).toBe("broker:test");
		expect(e.seq).toBe(0);
		expect(Object.isFrozen(e) && Object.isFrozen(e.yards)).toBe(true);
		expect([
			e.yards,
			e.generationAttempts,
			e.placements,
			e.lastMatchByRequest,
		]).toEqual([{}, {}, {}, {}]);

		const ahead = foldYardEventStore(
			e,
			yardEvent(YARD_EVENTS.Registered, { yard: yardOf("yard:a") }, { seq: 9 }),
		);
		expect(ahead.seq).toBe(9);
		expect(ahead.yards["yard:a"]?.status).toBe("ready");
		expect(
			foldYardEventStore(
				ahead,
				yardEvent(YARD_EVENTS.Ready, { yardId: "yard:a" }, { seq: 3 }),
			).seq,
		).toBe(9);
		expect(
			foldYardEventStore(
				ahead,
				yardEvent(YARD_EVENTS.StatusChanged, { yardId: "" }, { seq: 9 }),
			),
		).toBe(ahead);
		expect(fold([YARD_EVENTS.ProviderSignalNormalized, {}]).seq).toBe(1);
	});

	it("orders and hashes inventory snapshots deterministically and round-trips snapshots", () => {
		const [a, b] = [yardOf("yard:a"), yardOf("yard:b")];
		const ab = fold(
			[YARD_EVENTS.Registered, { yard: b }],
			[YARD_EVENTS.Registered, { yard: a }],
		);
		const ba = fold(
			[YARD_EVENTS.Registered, { yard: a }],
			[YARD_EVENTS.Registered, { yard: b }],
		);
		const snap = inventorySnapshotFromFold(ab);
		expect(snap.yards.map((y) => y.yardId)).toEqual(["yard:a", "yard:b"]);
		expect([
			snap.brokerId,
			snap.seq,
			Object.isFrozen(snap),
			Object.isFrozen(snap.yards),
		]).toEqual(["broker:test", 2, true, true]);
		expect(inventorySnapshotFromFold(ba).contentHash).toBe(snap.contentHash);
		expect(inventorySnapshotFromFold(empty()).contentHash).toMatch(/^sha256:/u);
		expect(
			inventorySnapshotFromFold(
				foldYardEventStore(
					ab,
					yardEvent(YARD_EVENTS.Ready, { yardId: "yard:a" }),
				),
			).contentHash,
		).not.toBe(snap.contentHash);

		const state = fold(
			[YARD_EVENTS.Registered, { yard: a }],
			[YARD_EVENTS.Ready, { yardId: "yard:a" }],
			[
				YARD_EVENTS.GenerationStarted,
				{ attemptId: "gen-1", idempotencyKey: "k1" },
			],
			[YARD_EVENTS.PlacementRequested, { requestId: "r1" }],
		);
		const restored = restoreYardEventStore(snapshotYardEventStore(state));
		expect([
			Object.isFrozen(restored),
			restored.yards["yard:a"]?.status,
			restored.generationAttempts["gen-1"]?.idempotencyKey,
			restored.generationByIdempotency.k1,
			restored.placements.r1?.outcome,
			restored.seq,
			restored.brokerId,
		]).toEqual([
			true,
			"ready",
			"k1",
			"gen-1",
			"pending",
			state.seq,
			"broker:test",
		]);
		expect(
			foldYardEventStore(
				restored,
				yardEvent(YARD_EVENTS.StatusChanged, {
					yardId: "yard:a",
					status: "draining",
				}),
			).yards["yard:a"]?.status,
		).toBe("draining");
		for (const raw of [
			JSON.stringify({ schemaVersion: "hobo.yard-event-store/v2", state }),
			JSON.stringify({ schemaVersion: "hobo.yard-event-store/v1" }),
			"not json",
		]) {
			expect(() => restoreYardEventStore(raw)).toThrow();
		}
		const ev = yardEvent(
			YARD_EVENTS.Ready,
			{},
			{ occurredAt: "2020-01-01T00:00:00.000Z" },
		);
		expect(Object.isFrozen(ev)).toBe(true);
		expect(ev.occurredAt).toBe("2020-01-01T00:00:00.000Z");
	});
});
