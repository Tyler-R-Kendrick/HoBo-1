import { readFileSync } from "node:fs";
import { fromJson, type JsonObject, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { FreightRecordSchema } from "../../src/_generated/cd_pb.js";
import { createArtifactStore } from "../../src/artifacts/store.js";
import {
	createReleaseUpgradeProjector,
	projectReleaseUpgrade,
	type ReleaseUpgradeInput,
	selectReleaseReader,
	type UpgradeCheckpoint,
} from "../../src/compose/release-upgrade.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { freightIdentity } from "../../src/freight/manifest.js";
import { parseRelease } from "../../src/freight/release.js";
import {
	normalizeApplicationRelease,
	verifyApplicationContent,
} from "../../src/ingest/release-normalization.js";
import { bytesOf, context } from "../../src/testing/artifacts.js";
import {
	digestOf,
	MemoryEventStore,
	OPERATOR,
	TENANT,
} from "../freight/fakes.js";
import { CORPUS, ID } from "../freight/golden-events.js";

const golden: {
	campId: string;
	events: { type: string; data: JsonObject }[];
	expected: { currentSetId: string };
} = JSON.parse(
	readFileSync(
		new URL("../sets/fixtures/golden-journal.json", import.meta.url),
		"utf8",
	),
);
const opts = { tenant: TENANT, actor: OPERATOR, expectedSeq: 0 };
async function fixture() {
	const store = new MemoryEventStore();
	await store.append(CD_STREAMS.freight(ID), [...CORPUS], opts);
	await store.append(CD_STREAMS.campSpec(golden.campId), golden.events, opts);
	return store;
}
it("preserves the original Freight, hold evidence and current set across every checkpoint boundary", async () => {
	const store = await fixture();
	await store.append(
		CD_STREAMS.promotion("manual"),
		[
			{
				type: CD_EVENTS.EnvPromoteRequested,
				meta: { promotionAction: "pin", promotionSlot: "web" },
				data: { promotionId: "manual" },
			},
		],
		opts,
	);
	const input = { store, tenant: TENANT };
	const writes = store.appendCalls;
	const result = await projectReleaseUpgrade(input);
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	const projection = result.value;
	expect(projection.freight).toEqual([
		expect.objectContaining({
			id: ID,
			alias: "juicy-geyser",
			status: "legacy-unbound",
			yanked: true,
			retired: true,
		}),
	]);
	expect(projection.camps).toContainEqual(
		expect.objectContaining({
			campId: golden.campId,
			setId: golden.expected.currentSetId,
		}),
	);
	expect(projection.holds).toMatchObject([{ action: "pin", slot: "web" }]);
	expect(await projectReleaseUpgrade(input)).toEqual(result);
	for (const crashAt of [1, CORPUS.length, CORPUS.length + 2]) {
		let saved: UpgradeCheckpoint | undefined;
		let step = 0;
		await expect(
			projectReleaseUpgrade({
				...input,
				checkpoint: async (state) => {
					if (++step === crashAt) throw new Error("power loss");
					saved = state;
				},
			}),
		).rejects.toThrow("power loss");
		expect(
			await projectReleaseUpgrade(saved ? { ...input, resume: saved } : input),
		).toEqual(result);
	}
	expect(store.appendCalls).toBe(writes);
	expect(selectReleaseReader(projection, { mode: "shadow" })).toMatchObject({
		ok: true,
		value: { read: "legacy", write: false },
	});
	expect(
		selectReleaseReader(projection, {
			mode: "active",
			expectedDigest: projection.digest,
			writers: [{ version: 1, drained: false }],
		}),
	).toMatchObject({ ok: false });
	expect(selectReleaseReader(projection, { mode: "legacy" })).toMatchObject({
		ok: true,
		value: { read: "legacy", write: false },
	});
});
it("refuses unknown event versions and a checkpoint from a different tenant", async () => {
	const store = await fixture();
	const first = await projectReleaseUpgrade({ store, tenant: TENANT });
	if (!first.ok) throw new Error("projection failed");
	expect(
		await projectReleaseUpgrade({
			store,
			tenant: "other",
			resume: first.value,
		}),
	).toMatchObject({ ok: false });
	await store.append(
		CD_STREAMS.freight(ID),
		[{ type: CD_EVENTS.FreightYanked, v: 9, data: { freightId: ID } }],
		{ ...opts, expectedSeq: CORPUS.length },
	);
	expect(
		await projectReleaseUpgrade({ store, tenant: TENANT, resume: first.value }),
	).toMatchObject({ ok: false, reasons: [{ code: "INCOMPATIBLE" }] });
});
const proof: ReleaseUpgradeInput["resolve"] = async (freight) => {
	const artifact = freight.manifest?.artifacts[0];
	if (!artifact) return;
	return {
		evidenceDigest: digestOf("verified"),
		release: JSON.stringify({
			app: "shop",
			version: "2.4.0",
			v: 1,
			members: [
				{
					key: "web",
					type: "static",
					os: "portable",
					arch: "universal",
					entry: "index.html",
					content: artifact.digest,
				},
			],
		}),
	};
};
async function directProjection(changed: boolean) {
	const store = new MemoryEventStore();
	const [original] = CORPUS;
	if (!original) throw new Error("missing corpus");
	const record = fromJson(FreightRecordSchema, original.data);
	const manifest = record.manifest;
	if (!manifest) throw new Error("missing manifest");
	Object.assign(record, freightIdentity(manifest));
	if (changed) manifest.declarationHash = digestOf("other declaration");
	await store.append(
		CD_STREAMS.freight(record.freightId),
		[{ ...original, data: toJson(FreightRecordSchema, record) }],
		opts,
	);
	const input = { store, tenant: TENANT };
	const result = await projectReleaseUpgrade({
		...input,
		resolve: proof,
	});
	if (!result.ok) throw new Error("projection failed");
	return { store, result };
}
it("projects incrementally like a full read while resolving members afresh", async () => {
	const { store, result } = await directProjection(false);
	const project = createReleaseUpgradeProjector(TENANT, store);
	expect(await project({})).toMatchObject({
		ok: true,
		value: { freight: [{ status: "legacy-unbound" }] },
	});
	expect(await project({ resolve: proof })).toEqual(result);
	const stream = CD_STREAMS.campSpec(golden.campId);
	for (const [seq, event] of golden.events.entries()) {
		await store.append(stream, [event], { ...opts, expectedSeq: seq });
		expect(await project({ resolve: proof })).toEqual(
			await projectReleaseUpgrade({ store, tenant: TENANT, resolve: proof }),
		);
	}
	await store.append(stream, [{ type: CD_EVENTS.SetCreated, v: 9, data: {} }], {
		...opts,
		expectedSeq: golden.events.length,
	});
	for (let attempt = 0; attempt < 2; attempt++)
		expect(await project({ resolve: proof })).toMatchObject({
			ok: false,
			reasons: [{ code: "INCOMPATIBLE" }],
		});
});

it("refuses activation when direct content keeps its bytes but loses its declaration binding", async () => {
	const { store, result } = await directProjection(true);
	expect(result.value.freight[0]?.status).toBe("legacy-unbound");
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: result.value.digest,
			writers: [{ version: 2, drained: false }],
		}),
	).toMatchObject({ ok: false, reasons: [{ code: "INCOMPATIBLE" }] });
	expect(store.appendCalls).toBe(1);
});

it("binds only verified historical content and requires a current reviewed digest plus a drained writer fleet", async () => {
	const { store, result } = await directProjection(false);
	expect(result.value.freight[0]?.status).toBe("bound");
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: digestOf("stale"),
			writers: [{ version: 2, drained: false }],
		}),
	).toMatchObject({ ok: false });
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: result.value.digest,
			writers: [
				{ version: 1, drained: false },
				{ version: 2, drained: false },
			],
		}),
	).toMatchObject({ ok: false });
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: result.value.digest,
			writers: [
				{ version: 1, drained: true },
				{ version: 2, drained: false },
			],
		}),
	).toMatchObject({ ok: true, value: { read: "release", write: true } });
	expect(store.appendCalls).toBe(1);
});

it("requires trusted normalized-content verification even when one stored digest matches", async () => {
	const store = new MemoryEventStore();
	const [original] = CORPUS;
	if (!original) throw new Error("missing corpus");
	const record = fromJson(FreightRecordSchema, original.data);
	const manifest = record.manifest;
	const file = manifest?.artifacts[0];
	if (!file || !manifest) throw new Error("missing manifest");
	file.name = "application.index";
	record.freightId = freightIdentity(manifest).freightId;
	await store.append(
		CD_STREAMS.freight(record.freightId),
		[{ ...original, data: toJson(FreightRecordSchema, record) }],
		opts,
	);
	const input = {
		store,
		tenant: TENANT,
		resolve: async () => ({
			release: JSON.stringify({
				app: "shop",
				version: "1.0.0",
				v: 1,
				members: [
					{
						key: "web",
						type: "static",
						os: "portable",
						arch: "universal",
						entry: "index.html",
						content: file.digest,
					},
				],
			}),
			evidenceDigest: digestOf("proof"),
		}),
	};
	expect(await projectReleaseUpgrade(input)).toMatchObject({
		ok: true,
		value: { freight: [{ status: "legacy-unbound" }] },
	});
	expect(
		await projectReleaseUpgrade({
			...input,
			verifyNormalized: async () => false,
		}),
	).toMatchObject({
		ok: true,
		value: { freight: [{ status: "legacy-unbound" }] },
	});
	expect(
		await projectReleaseUpgrade({
			...input,
			verifyNormalized: async (release, key, projected) =>
				release.app === "shop" &&
				key === "web" &&
				freightIdentity(projected).freightId === record.freightId,
		}),
	).toMatchObject({ ok: true, value: { freight: [{ status: "bound" }] } });
});

it("requires an explicit matching key and verified normalized bytes for multi-member replay", async () => {
	const [original] = CORPUS;
	if (!original) throw new Error("missing corpus");
	const file = {
		type: "static",
		os: "portable",
		arch: "universal",
		entry: "index.html",
	};
	const web = { ...file, key: "web", content: digestOf("web") };
	const release = JSON.stringify({
		app: "shop",
		version: "1.2.3",
		v: 1,
		members: [{ ...file, key: "docs", content: digestOf("docs") }, web],
	});
	const parsed = parseRelease(release);
	if (!parsed.ok) throw new Error("missing release");
	const ctx = context();
	const artifacts = createArtifactStore(
		{ backend: "memory" },
		{ tenant: TENANT, store: new MemoryEventStore(), now: ctx.now },
	);
	const deps = { artifacts, tenant: TENANT };
	const normalized = await normalizeApplicationRelease(
		{
			release: parsed.value,
			memberKey: web.key,
			payload: { kind: "raw", bytes: bytesOf("web") },
		},
		deps,
		ctx,
	);
	if (!normalized.ok) throw new Error(JSON.stringify(normalized.reasons));
	const record = fromJson(FreightRecordSchema, original.data);
	record.manifest = normalized.value.manifest;
	record.freightId = normalized.value.freightId;
	const store = new MemoryEventStore();
	await store.append(
		CD_STREAMS.freight(record.freightId),
		[{ ...original, data: toJson(FreightRecordSchema, record) }],
		opts,
	);
	const proof = { release, evidenceDigest: digestOf("web approval") };
	const input: ReleaseUpgradeInput = {
		store,
		tenant: TENANT,
		resolve: async () => ({ ...proof, memberKey: web.key }),
		verifyNormalized: async (candidate, key, manifest) =>
			verifyApplicationContent(candidate, key, manifest, ctx, deps),
	};
	const projected = await projectReleaseUpgrade(input);
	if (!projected.ok) throw new Error("projection failed");
	expect(projected.value.freight).toMatchObject([
		{
			status: "bound",
			releaseId: normalized.value.releaseId,
			evidenceDigest: proof.evidenceDigest,
		},
	]);
	expect(await projectReleaseUpgrade(input)).toEqual(projected);
	expect(
		await projectReleaseUpgrade({ ...input, resume: projected.value }),
	).toEqual(projected);
	for (const invalid of [
		proof,
		{ ...proof, memberKey: "docs" },
		{ ...proof, memberKey: "unknown" },
		{ ...proof, memberKey: "" },
	]) {
		const mismatch = await projectReleaseUpgrade({
			...input,
			resolve: async () => invalid,
		});
		if (!mismatch.ok) throw new Error("projection failed");
		expect(mismatch.value.freight).toMatchObject([
			{ status: "legacy-unbound" },
		]);
		expect(mismatch.value.digest).not.toBe(projected.value.digest);
		expect(
			selectReleaseReader(mismatch.value, {
				mode: "active",
				expectedDigest: mismatch.value.digest,
				writers: [{ version: 2, drained: false }],
			}).ok,
		).toBe(false);
	}
	expect(store.appendCalls).toBe(1);
});
