import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import {
	FreightOrigin,
	ReleaseBindingRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS } from "../../src/events.js";
import { createFreightLedger } from "../../src/freight/ledger.js";
import { parseRelease } from "../../src/freight/release.js";
import {
	createReleaseLedger,
	type ReleaseSelection,
} from "../../src/freight/release-journal.js";
import { createReleaseSignals } from "../../src/telemetry/release-signals.js";
import { CD_METRICS } from "../../src/telemetry/semconv.js";
import { artifact, manifest } from "./builders.js";
import {
	AGENT,
	clock,
	context,
	digestOf,
	FakeAuthorizer,
	fid,
	MapArtifactVerifier,
	MemoryEventStore,
	RecordingTelemetry,
	TENANT,
} from "./fakes.js";

async function fixture() {
	const { now } = clock();
	const ctx = context(now);
	const store = new MemoryEventStore();
	const authorizer = new FakeAuthorizer();
	const artifacts = new MapArtifactVerifier();
	const base = { store, tenant: TENANT, now, authorizer };
	const freight = createFreightLedger({
		...base,
		artifacts,
		telemetry: new RecordingTelemetry(),
	});
	const createBinding = async (key: string, seed: string) => {
		const item = artifact(key, seed, `store://${seed}`);
		artifacts.register(item.coordinate, item.digest);
		const recorded = await freight.record(
			{
				manifest: manifest({
					bindle: "checkout",
					artifacts: [item],
					provenance: [],
				}),
				origin:
					key === "web"
						? FreightOrigin.MANIFEST
						: FreightOrigin.SOURCE_DISCOVERY,
				sourceName: key,
			},
			ctx,
		);
		if (!recorded.ok) throw new Error(JSON.stringify(recorded.reasons));
		return create(ReleaseBindingRecordSchema, {
			key,
			freightId: recorded.value.freightId,
			evidenceRefs: [digestOf(`${seed}-origin`)],
		});
	};
	const selection = async (seed = "web"): Promise<ReleaseSelection> => {
		const members = ["web", "api"].map((key) => ({
			key,
			type: "static",
			os: "portable",
			arch: "universal",
			entry: "index.html",
			content: digestOf(key === "web" ? seed : key),
		}));
		const result = parseRelease(
			JSON.stringify({ v: 1, app: "checkout", version: "2.4.0", members }),
		);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return {
			release: result.value,
			bindings: [
				await createBinding("web", seed),
				await createBinding("api", "api"),
			],
			selection: { kind: "review", ref: digestOf("review") },
		};
	};
	const open = (tenant = TENANT) =>
		createReleaseLedger({
			...base,
			tenant,
			freight,
			verifySelection: async (input) =>
				input.selection.ref === digestOf("review"),
		});
	const input = await selection();
	return { open, ctx, input, selection, store, freight, authorizer };
}

it("serializes protected labels and appends independent evidence without changing identity", async () => {
	const { open, ctx, input, selection, store } = await fixture();
	const recorded = await Promise.all(
		Array.from({ length: 20 }, () => open().record(input, ctx)),
	);
	const first = recorded[0];
	if (!first?.ok) throw new Error(JSON.stringify(first));
	const id = first.value.releaseId;
	expect(recorded.every((r) => r.ok && r.value.releaseId === id)).toBe(true);
	const reopened = open();
	expect((await reopened.get(id, ctx))?.bindings.map((b) => b.key)).toEqual([
		"api",
		"web",
	]);
	const other = await selection("other");
	expect(await reopened.record(other, ctx)).toMatchObject({
		ok: false,
		reasons: [{ code: "CONFLICT" }],
	});
	input.bindings[0]?.evidenceRefs.push(digestOf("second-source"));
	expect(await reopened.record(input, ctx)).toMatchObject({
		ok: true,
		value: { releaseId: id },
	});
	expect(await open().record(input, ctx)).toMatchObject({
		ok: true,
		value: { releaseId: id },
	});
	expect(
		(await open().get(id, ctx))?.bindings.find((b) => b.key === "web")
			?.evidenceRefs,
	).toHaveLength(2);
	const events: string[] = [];
	for await (const { event } of store.readAll({ tenant: TENANT }))
		if (event.type.startsWith("release.")) events.push(event.type);
	expect(events).toEqual([
		CD_EVENTS.ReleaseRecorded,
		CD_EVENTS.ReleaseEvidenceAttached,
	]);
	const signals = createReleaseSignals({ tenant: TENANT, store, now: ctx.now });
	const { points } = await signals.collect(ctx);
	expect(points.find((p) => p.name === CD_METRICS.ingest)?.value).toBe(0);
	expect(points.find((p) => p.attributes.decision === "duplicate")?.value).toBe(
		2,
	);
	expect(await open().list("checkout", ctx)).toHaveLength(1);
	expect(await open().withdraw(id, "supplier revoked", ctx)).toMatchObject({
		ok: true,
	});
	expect(await open().withdraw(id, "supplier revoked", ctx)).toMatchObject({
		ok: true,
	});
	expect(await open().get(id, ctx)).toMatchObject({
		withdrawal: { reason: "supplier revoked" },
	});
	expect(await open().isEligible(id, ctx)).toBe(false);
	expect((await open().record(input, ctx)).ok).toBe(false);
});

it("refuses foreign, missing or yanked Freight, unverified groups and unauthorized writes", async () => {
	const { open, input, ctx, freight, authorizer } = await fixture();
	const ledger = open();
	const foreign = { ...ctx, tenant: "south" };
	expect((await ledger.record(input, foreign)).ok).toBe(false);
	expect((await open("south").record(input, foreign)).ok).toBe(false);
	expect((await ledger.record(input, context(ctx.now, AGENT))).ok).toBe(false);
	expect(
		(
			await ledger.record(
				{
					...input,
					selection: { kind: "manifest", ref: digestOf("unverified") },
				},
				ctx,
			)
		).ok,
	).toBe(false);
	expect(
		(await ledger.record({ ...input, bindings: input.bindings.slice(1) }, ctx))
			.ok,
	).toBe(false);
	const [web] = input.bindings;
	if (!web) throw new Error("missing web");
	const saved = web.freightId;
	web.freightId = digestOf("missing");
	expect((await ledger.record(input, ctx)).ok).toBe(false);
	web.freightId = saved;
	expect(await ledger.list("checkout", ctx)).toEqual([]);
	expect((await ledger.record(input, ctx)).ok).toBe(true);
	const [active] = await ledger.list("checkout", ctx);
	if (!active) throw new Error("missing release");
	expect(await ledger.get(active.releaseId, foreign)).toBeUndefined();
	expect(await ledger.isEligible(active.releaseId, ctx)).toBe(true);
	authorizer.denied.add("freight.yank");
	expect((await ledger.withdraw(active.releaseId, "hold", ctx)).ok).toBe(false);
	authorizer.denied.clear();
	expect((await freight.yank(fid(saved), "withdrawn", ctx)).ok).toBe(true);
	expect(await ledger.isEligible(active.releaseId, ctx)).toBe(false);
	expect((await ledger.record(input, ctx)).ok).toBe(false);
});

it("pins authenticated provider revisions without inventing byte subjects", async () => {
	const { open, ctx, input } = await fixture();
	const release = parseRelease(
		JSON.stringify({
			v: 1,
			app: "checkout",
			version: "2.5.0",
			members: [
				{
					arch: "universal",
					entry: "",
					key: "web",
					os: "portable",
					revision: {
						account: "team-A",
						id: "dpl_A",
						project: "shop",
						provider: "vercel",
					},
					type: "staged",
				},
			],
		}),
	);
	if (!release.ok) throw new Error(JSON.stringify(release.reasons));
	const ledger = open();
	const binding = create(ReleaseBindingRecordSchema, {
		key: "web",
		evidenceRefs: [digestOf("provider-readback")],
	});
	const selection = {
		release: release.value,
		bindings: [binding],
		selection: input.selection,
	};
	const first = await ledger.record(selection, ctx);
	if (!first.ok) throw new Error(JSON.stringify(first.reasons));
	expect(await open().isEligible(first.value.releaseId, ctx)).toBe(true);
	binding.freightId = digestOf("fabricated");
	expect((await ledger.record(selection, ctx)).ok).toBe(false);
	expect(
		(await ledger.withdraw(first.value.releaseId, "line\nbreak", ctx)).ok,
	).toBe(false);
});
