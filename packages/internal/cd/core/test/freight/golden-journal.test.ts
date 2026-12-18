import { describe, expect, it } from "vitest";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { createFreightLedger } from "../../src/freight/index.js";
import {
	clock,
	fid,
	MapArtifactVerifier,
	MemoryEventStore,
	OPERATOR,
	RecordingTelemetry,
	TENANT,
} from "./fakes.js";
import { CORPUS, ID } from "./golden-events.js";

describe("golden Freight journal corpus (v1 bodies)", () => {
	it("folds every v1 body into the same ledger state", async () => {
		const store = new MemoryEventStore();
		await store.append(
			CD_STREAMS.freight(ID),
			CORPUS.map((entry) => ({
				type: entry.type,
				v: entry.v,
				data: entry.data,
			})),
			{ expectedSeq: 0, actor: OPERATOR, tenant: TENANT },
		);
		const time = clock();
		const ledger = createFreightLedger({
			store,
			tenant: TENANT,
			now: time.now,
			artifacts: new MapArtifactVerifier(),
			telemetry: new RecordingTelemetry(),
		});
		const id = fid(ID);
		const record = await ledger.get(id);
		expect(record?.alias).toBe("juicy-geyser");
		expect(record?.manifest?.artifacts[0]?.sizeBytes).toBe(1024n);
		expect(await ledger.getByAlias("juicy-geyser")).toEqual(record);
		expect(
			(await ledger.qualifications(id)).map((q) => [
				q.campId,
				q.verificationId,
			]),
		).toEqual([["staging", "ver-1"]]);
		expect(
			(await ledger.approvals(id)).map((a) => [
				a.campId,
				a.decisionId,
				a.expiresAt,
			]),
		).toEqual([["prod-eu", "dec-9", "2026-11-13T13:30:00.000Z"]]);
		expect(await ledger.isUsable(id)).toBe(false);
	});

	it("tolerates unknown fields added by a later minor version", async () => {
		const store = new MemoryEventStore();
		const first = CORPUS[0];
		if (!first) throw new Error("corpus empty");
		await store.append(
			CD_STREAMS.freight(ID),
			[{ type: first.type, data: { ...first.data, addedLater: true } }],
			{
				expectedSeq: 0,
				actor: OPERATOR,
				tenant: TENANT,
			},
		);
		const time = clock();
		const ledger = createFreightLedger({
			store,
			tenant: TENANT,
			now: time.now,
			artifacts: new MapArtifactVerifier(),
			telemetry: new RecordingTelemetry(),
		});
		expect(await ledger.isUsable(fid(ID))).toBe(true);
	});

	it("an unreadable body makes the Freight unusable (fail closed)", async () => {
		const store = new MemoryEventStore();
		const first = CORPUS[0];
		if (!first) throw new Error("corpus empty");
		await store.append(
			CD_STREAMS.freight(ID),
			[
				{ type: first.type, data: first.data },
				{ type: CD_EVENTS.FreightYanked, data: "corrupt" },
			],
			{ expectedSeq: 0, actor: OPERATOR, tenant: TENANT },
		);
		const time = clock();
		const ledger = createFreightLedger({
			store,
			tenant: TENANT,
			now: time.now,
			artifacts: new MapArtifactVerifier(),
			telemetry: new RecordingTelemetry(),
		});
		expect(await ledger.isUsable(fid(ID))).toBe(false);
	});
});
