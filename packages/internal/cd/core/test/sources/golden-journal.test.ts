// Golden v1 event bodies for every source fact (append-only upcaster corpus):
// a journal written by this release must fold identically in every later one.
// Changing a body or meta form needs an upcaster plus a new corpus entry,
// never an edit here.
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import type { JsonObject } from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { describe, expect, it, vi } from "vitest";
import {
	ArtifactKind,
	DiscoveredArtifactRecordSchema,
	FreightSourceRecordSchema,
	ReasonRecordSchema,
	SubscriptionKind,
} from "../../src/_generated/cd_pb.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";
import { createStoreOver } from "../../src/artifacts/store.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import {
	type AttestingDriver,
	createFreightSources,
	createSubscriptionDrivers,
	urlKey,
} from "../../src/sources/index.js";
import {
	asLedger,
	clock,
	context,
	digestOf,
	FakeAuthorizer,
	FakeLedger,
	FakeProvenance,
	FixtureTransport,
	json,
	MemoryEventStore,
	OPERATOR,
	StaticCredentials,
	T0,
	TENANT,
} from "./support.js";

const INDEX = "https://downloads.example.com/web/index.json";

const CORPUS: readonly Readonly<{
	type: string;
	v: 1;
	data: JsonObject;
	meta: JsonObject;
}>[] = [
	{
		type: CD_EVENTS.SourceDefined,
		v: 1,
		data: {
			schemaVersion: "hobo.cd.source/v1",
			name: "assets",
			bindle: "web",
			subscriptions: [
				{
					name: "assets",
					kind: "SUBSCRIPTION_KIND_HTTP_INDEX",
					locator: INDEX,
					selection: "SELECTION_STRATEGY_SEMVER",
					discoveryLimit: 20,
					artifactKind: "ARTIFACT_KIND_STATIC_ASSETS",
				},
			],
			assembly: "ASSEMBLY_RULE_INDEPENDENT",
			automatic: true,
			pollIntervalMs: "300000",
			definedBy: "ops@acme",
		},
		meta: {
			idempotencyKey:
				"defined:0000000000000000000000000000000000000000000000000000000000000000",
			decisionId: "decision-1",
		},
	},
	{
		type: CD_EVENTS.SourceArtifactDiscovered,
		v: 1,
		data: {
			source: "assets",
			subscription: "assets",
			artifact: {
				name: "assets",
				kind: "ARTIFACT_KIND_STATIC_ASSETS",
				digest: digestOf("1.1.0"),
				coordinate: "https://downloads.example.com/web/1.1.0.tgz",
				ecosystem: "http",
			},
			version: "1.1.0",
			discoveredAt: "2026-11-12T12:00:00.000Z",
		},
		meta: {
			idempotencyKey: `discovered:${"1".repeat(64)}`,
			cursor: '{"hw":"1.1.0"}',
			outcome: "recorded",
			reasons: [],
			freightIds: [digestOf("freight-1.1.0")],
			decisionId: "decision-2",
		},
	},
	{
		type: CD_EVENTS.SourceArtifactDiscovered,
		v: 1,
		data: {
			source: "assets",
			subscription: "assets",
			artifact: {
				name: "assets",
				kind: "ARTIFACT_KIND_STATIC_ASSETS",
				digest: digestOf("0.9.0"),
				coordinate: "https://downloads.example.com/web/0.9.0.tgz",
				ecosystem: "http",
			},
			version: "0.9.0",
			discoveredAt: "2026-11-12T12:00:00.000Z",
		},
		meta: {
			idempotencyKey: `discovered:${"2".repeat(64)}`,
			cursor: '{"hw":"1.1.0"}',
			outcome: "skipped",
			reasons: [
				{
					code: "source-older-than-high-water",
					message: "0.9.0 is not newer than a version already discovered",
					remediation: "discovery is forward-only; publish a newer version",
					subject: "0.9.0",
				},
			],
			freightIds: [],
			decisionId: "decision-2",
		},
	},
];

describe("golden source journal (v1 corpus)", () => {
	it("folds the corpus: definition listed, cursor resumed, history kept, nothing rediscovered", async () => {
		const time = clock();
		const store = new MemoryEventStore();
		await store.append(
			CD_STREAMS.source("assets"),
			CORPUS.map((entry) => ({
				type: entry.type,
				v: entry.v,
				data: entry.data,
				meta: entry.meta,
			})),
			{ expectedSeq: 0, actor: OPERATOR, tenant: TENANT },
		);
		const fixture = new FixtureTransport([
			{
				url: INDEX,
				response: json([
					{
						version: "1.0.0",
						url: "https://downloads.example.com/web/1.0.0.tgz",
						digest: digestOf("1.0.0"),
					},
					{
						version: "1.1.0",
						url: "https://downloads.example.com/web/1.1.0.tgz",
						digest: digestOf("1.1.0"),
					},
					{
						version: "1.2.0",
						url: "https://downloads.example.com/web/1.2.0.tgz",
						digest: digestOf("1.2.0"),
					},
				]),
			},
		]);
		const ledger = new FakeLedger();
		const sources = createFreightSources({
			store,
			tenant: TENANT,
			now: time.now,
			ledger: asLedger(ledger),
			drivers: createSubscriptionDrivers({
				http: fixture.http,
				credentials: new StaticCredentials({}),
			}),
			provenance: new FakeProvenance(),
			authorizer: new FakeAuthorizer(),
			webhookSecrets: new StaticCredentials({}),
		});
		const listed = await sources.list();
		expect(
			listed.map((item) => [item.name, item.bindle, item.pollIntervalMs]),
		).toEqual([["assets", "web", 300_000n]]);
		const polled = await sources.poll("assets", context(time.now));
		if (!polled.ok) throw new Error(JSON.stringify(polled.reasons));
		// Only 1.2.0 is above the journaled high-water mark.
		expect(ledger.calls.map((item) => item.artifacts[0]?.digest)).toEqual([
			digestOf("1.2.0"),
		]);
		expect(store.events(CD_STREAMS.source("assets")).length).toBe(
			CORPUS.length + 1,
		);
	});
});

const STREAM = CD_STREAMS.source("assets");
const ORIGIN = "https://downloads.example.com";
const A = "1.0.0";
const B = "1.1.0";
const INTERVALS = [5000, 15000, 60000, 300000, 900000];

function candidate(version: string, value = version) {
	return create(DiscoveredArtifactRecordSchema, {
		source: "assets",
		subscription: "assets",
		version,
		discoveredAt: new Date(T0).toISOString(),
		artifact: {
			kind: ArtifactKind.STATIC_ASSETS,
			name: "assets",
			digest: digestOf(value),
			sizeBytes: BigInt(value.length),
			coordinate: `${ORIGIN}/web/${version}.tgz`,
			mediaType: "application/gzip",
			ecosystem: "http",
		},
	});
}

async function resolutions(requireProvenance = false) {
	const time = clock();
	const ctx = context(time.now);
	const store = new MemoryEventStore();
	const definition = fromJson(FreightSourceRecordSchema, CORPUS[0]?.data ?? {});
	for (const sub of definition.subscriptions) {
		sub.requireProvenance = requireProvenance;
		sub.trustedBuilderIds = requireProvenance ? ["builder"] : [];
	}
	await store.append(
		STREAM,
		[
			{
				type: CD_EVENTS.SourceDefined,
				data: toJson(FreightSourceRecordSchema, definition),
			},
		],
		{ actor: OPERATOR, tenant: TENANT, expectedSeq: 0 },
	);
	const ledger = new FakeLedger();
	const artifacts = createStoreOver(createMemoryBackend(), {
		store,
		tenant: TENANT,
		now: time.now,
	});
	const provenance = new FakeProvenance();
	const fixture = {
		cursors: [] as (string | undefined)[],
		lookups: [] as string[],
		available: false,
		retryAfterMs: 0,
		denied: false,
		replaced: false,
		upstream: [candidate(A), candidate(B)],
		replay: false,
	};
	const driver: AttestingDriver = {
		kind: SubscriptionKind.HTTP_INDEX,
		async discover({ cursor }) {
			fixture.cursors.push(cursor);
			return {
				ok: true,
				value: {
					cursor: "B",
					artifacts: cursor && !fixture.replay ? [] : fixture.upstream,
				},
			};
		},
		async attestations() {
			return {
				ok: true,
				value: [
					{
						statement: new TextEncoder().encode(
							json({ builder: "wrong", subjects: [digestOf(A)] }),
						),
					},
				],
			};
		},
		resolution: {
			async lookup({ artifact }) {
				const ref = artifact.artifact;
				if (!ref) throw new Error("missing pin");
				fixture.lookups.push(ref.digest);
				if (artifact.version === A && !fixture.available)
					return {
						ok: false,
						reasons: [
							create(ReasonRecordSchema, {
								code: fixture.retryAfterMs
									? "source-rate-limited"
									: "source-not-found",
								subject: fixture.retryAfterMs
									? `retry-after-ms:${fixture.retryAfterMs}`
									: "",
								message: "sensitive upstream response",
							}),
						],
					};
				return {
					ok: true,
					value: fixture.replaced
						? { ...ref, digest: digestOf("replacement") }
						: ref,
				};
			},
			async evidence({ artifact }) {
				return { ok: true, value: [digestOf(`proof-${artifact.version}`)] };
			},
			async stream({ artifact }) {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(artifact.version));
						controller.close();
					},
				});
				return { ok: true, value: { origin: ORIGIN, body } };
			},
		},
	};
	const restart = () =>
		createFreightSources({
			store,
			tenant: TENANT,
			now: time.now,
			ledger: asLedger(ledger),
			drivers: [driver],
			provenance,
			authorizer: new FakeAuthorizer(
				fixture.denied ? new Set(["freight.record"]) : new Set(),
			),
			webhookSecrets: new StaticCredentials({
				"webhook/index": { token: "verified" },
			}),
			webhookReceivers: [
				{
					id: "index",
					authenticate(headers, _query, _body, secret) {
						return constantTimeEqual(
							secret.token,
							headers.get("authorization") ?? undefined,
						);
					},
					keys() {
						return [urlKey(INDEX) ?? ""];
					},
				},
			],
			resolutionJitter: false,
			resolution: {
				tenant: TENANT,
				artifacts,
				authorize: async () => true,
				allowsOrigin: (origin: string) => origin === ORIGIN,
			},
		});
	const events = () => store.events(STREAM);
	const pending = () =>
		events().filter((item) => item.type === CD_EVENTS.SourceResolutionPending);
	const recorded = () =>
		[...ledger.recorded.values()].map(
			(item) => item.manifest?.artifacts[0]?.digest,
		);
	const poll = () => restart().poll("assets", ctx);
	return {
		ctx,
		time,
		fixture,
		restart,
		events,
		pending,
		recorded,
		store,
		ledger,
		provenance,
		poll,
	};
}

describe("pinned source resolution checkpoints", () => {
	it("replays the missing A from the journal after B with unchanged discovery and one Freight per pin", async () => {
		const {
			ctx,
			time,
			fixture,
			restart,
			events,
			pending,
			recorded,
			ledger,
			poll,
		} = await resolutions();
		expect((await poll()).ok).toBe(true);
		expect(recorded()).toEqual([digestOf(B)]);
		expect(pending()).toHaveLength(1);
		expect(pending()[0]).toMatchObject({
			v: 1,
			tenant: TENANT,
			data: toJson(DiscoveredArtifactRecordSchema, candidate(A)),
			meta: {
				attempt: 0,
				nextAttemptAtMs: T0 + 5000,
				code: "SOURCE_PENDING",
				operator: false,
				cursor: "B",
				decisionId: "decision-1",
			},
		});
		expect(json(events())).not.toContain("sensitive upstream");
		fixture.available = true;
		const recovered = restart();
		time.advance(4999);
		await recovered.tick(ctx);
		expect(recorded()).toEqual([digestOf(B)]);
		time.advance(1);
		await recovered.tick(ctx);
		await poll();
		expect(fixture.cursors).toEqual([undefined, "B", "B"]);
		expect(fixture.lookups).toEqual([digestOf(A), digestOf(B), digestOf(A)]);
		expect(recorded()).toEqual([digestOf(B), digestOf(A)]);
		const proofs = events().filter(
			(item) => item.type === CD_EVENTS.SourceResolutionVerified,
		);
		expect(proofs).toHaveLength(2);
		expect(proofs[1]).toMatchObject({
			data: toJson(DiscoveredArtifactRecordSchema, candidate(A)),
			meta: {
				candidateId: pending()[0]?.meta?.candidateId,
				operator: false,
				evidence: [digestOf(`proof-${A}`)],
				origin: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
			},
		});
		expect(ledger.calls.map((item) => item.artifacts[0]?.ecosystem)).toEqual([
			"store",
			"store",
		]);
		expect(
			events().filter((item) => item.meta?.outcome === "recorded"),
		).toHaveLength(2);
	});
	it("honors Retry-After, exhausts five retries and requires an authorized operator for this exact pin", async () => {
		const { time, fixture, pending, restart, ctx, recorded, poll } =
			await resolutions();
		fixture.retryAfterMs = 37000;
		await poll();
		fixture.retryAfterMs = 0;
		for (const [attempt, delay] of [37000, ...INTERVALS.slice(1)].entries()) {
			expect(pending().at(-1)?.meta).toMatchObject({
				attempt,
				nextAttemptAtMs: time.now() + delay,
			});
			time.advance(delay - 1);
			await poll();
			expect(pending()).toHaveLength(attempt + 1);
			time.advance(1);
			await poll();
			expect(pending()).toHaveLength(attempt + 2);
		}
		const last = pending().at(-1)?.meta;
		expect(last).toMatchObject({
			attempt: 5,
			nextAttemptAtMs: 0,
			operator: false,
		});
		const id = String(last?.candidateId);
		fixture.available = true;
		time.advance(1_000_000);
		await poll();
		expect(
			(await restart().retryResolution("assets", digestOf("other"), ctx)).ok,
		).toBe(false);
		expect(
			(
				await restart().retryResolution("assets", id, {
					...ctx,
					tenant: "foreign",
				})
			).ok,
		).toBe(false);
		fixture.denied = true;
		expect((await restart().retryResolution("assets", id, ctx)).ok).toBe(false);
		expect(fixture.lookups).toHaveLength(7);
		fixture.denied = false;
		const before = fixture.cursors.length;
		expect((await restart().retryResolution("assets", id, ctx)).ok).toBe(true);
		expect(recorded()).toEqual([digestOf(B), digestOf(A)]);
		expect(fixture.cursors).toHaveLength(before);
		expect((await restart().retryResolution("assets", id, ctx)).ok).toBe(false);
	});
	it("coalesces valid nudges and rejects malformed payloads and a moved tag without replacing A", async () => {
		const { time, fixture, restart, ctx, recorded, poll } = await resolutions();
		await poll();
		fixture.upstream = [candidate(A, "replacement")];
		fixture.replay = true;
		const service = restart();
		const nudge = async (body: string, authorization = "verified") =>
			(
				await service.nudge(
					{
						method: "POST",
						path: "/nudge/index",
						headers: { authorization },
						body: new TextEncoder().encode(body),
					},
					ctx,
				)
			).status;
		expect(await nudge("bad")).toBe(400);
		expect(await nudge("{}", "wrong")).toBe(401);
		expect(await nudge('{"tag":"moved"}')).toBe(202);
		expect(await nudge('{"tag":"moved"}')).toBe(202);
		expect(fixture.cursors).toHaveLength(1);
		await service.tick(ctx);
		await service.tick(ctx);
		expect(fixture.cursors).toHaveLength(2);
		expect(fixture.lookups).toEqual([digestOf(A), digestOf(B)]);
		fixture.available = true;
		time.advance(5000);
		await service.tick(ctx);
		expect(recorded()).toEqual([digestOf(B), digestOf(A)]);
	});
	it("quarantines a bad signature before byte access and never retries it", async () => {
		const { time, fixture, events, pending, recorded, poll, provenance } =
			await resolutions(true);
		fixture.upstream = [candidate(A)];
		fixture.replay = true;
		await poll();
		time.advance(1_000_000);
		await poll();
		expect(events().at(-1)?.meta).toMatchObject({
			outcome: "skipped",
			reasons: [
				{ code: "source-provenance-rejected" },
				{ code: "provenance-untrusted" },
			],
		});
		expect(provenance.calls).toHaveLength(1);
		expect(fixture.lookups).toHaveLength(0);
		expect(pending()).toHaveLength(0);
		expect(recorded()).toHaveLength(0);
	});
	it("quarantines an immutable lookup mismatch and closes the pending pin", async () => {
		const { time, fixture, events, recorded, poll } = await resolutions();
		await poll();
		fixture.available = true;
		fixture.replaced = true;
		time.advance(5000);
		await poll();
		time.advance(1_000_000);
		await poll();
		expect(events().at(-1)?.meta).toMatchObject({
			outcome: "refused",
			reasons: [
				{ code: "source-freight-refused" },
				{ code: "INTEGRITY_MISMATCH" },
			],
		});
		expect(fixture.lookups).toHaveLength(3);
		expect(recorded()).toEqual([digestOf(B)]);
	});
	it("fails closed on a journaled candidate whose digest no longer matches the pin", async () => {
		const { time, fixture, pending, store, events, poll } = await resolutions();
		await poll();
		const original = pending()[0];
		if (!original?.meta) throw new Error("Missing checkpoint");
		await store.append(
			STREAM,
			[
				{
					type: original.type,
					data: toJson(
						DiscoveredArtifactRecordSchema,
						candidate(A, "replacement"),
					),
					meta: {
						...original.meta,
						idempotencyKey: `pending:${"1".repeat(64)}`,
					},
				},
			],
			{ actor: OPERATOR, tenant: TENANT, expectedSeq: events().length },
		);
		fixture.available = true;
		time.advance(5000);
		expect(await poll()).toMatchObject({
			ok: false,
			reasons: [{ code: "source-invalid" }],
		});
		expect(fixture.lookups).toHaveLength(2);
	});
	it("does not observe another tenant's cursor or re-resolve their pending records", async () => {
		const { time, fixture, pending, store, events, poll } = await resolutions();
		await poll();
		const original = pending()[0];
		if (!original?.meta) throw new Error("Missing checkpoint");
		await store.append(
			STREAM,
			[
				{
					type: original.type,
					data: original.data,
					meta: {
						...original.meta,
						cursor: "foreign",
						idempotencyKey: `pending:${"2".repeat(64)}`,
					},
				},
			],
			{ actor: OPERATOR, tenant: "foreign", expectedSeq: events().length },
		);
		time.advance(5000);
		await poll();
		expect(fixture.cursors).toEqual([undefined, "B"]);
		expect(fixture.lookups).toHaveLength(3);
	});
	it("never journals unsafe source metadata or signed download URLs", async () => {
		const { fixture, events, poll } = await resolutions();
		const artifact = fixture.upstream[0]?.artifact;
		if (!artifact) throw new Error("missing fixture");
		artifact.coordinate += "?signature=secret";
		expect(await poll()).toMatchObject({
			ok: false,
			reasons: [{ code: "source-upstream-invalid" }],
		});
		expect(events()).toHaveLength(1);
		expect(fixture.lookups).toHaveLength(0);
	});
	it.each(["before", "after"])(
		"recovers %s each atomic cursor and retry checkpoint, including the final record",
		async (side) => {
			const {
				time,
				store,
				events,
				fixture,
				pending,
				recorded,
				poll,
				restart,
				ctx,
			} = await resolutions();
			const append = store.append.bind(store);
			async function crash(operation: typeof poll) {
				const spy = vi
					.spyOn(store, "append")
					.mockImplementation(async (stream, inputs, opts) => {
						if (stream !== STREAM) return append(stream, inputs, opts);
						if (side === "after") await append(stream, inputs, opts);
						throw new Error("sensitive checkpoint error");
					});
				const outcome = await operation();
				spy.mockRestore();
				expect(outcome.ok).toBe(false);
				expect(json(outcome)).not.toContain("sensitive");
			}
			await crash(poll);
			expect(events()).toHaveLength(side === "before" ? 1 : 4);
			await poll();
			expect(fixture.cursors[1]).toBe(side === "before" ? undefined : "B");
			for (const [index, interval] of INTERVALS.entries()) {
				time.advance(interval);
				await crash(poll);
				await poll();
				expect(pending()).toHaveLength(index + 2);
				expect(pending().at(-1)?.meta?.attempt).toBe(index + 1);
			}
			const id = String(pending().at(-1)?.meta?.candidateId);
			const manual = () => restart().retryResolution("assets", id, ctx);
			fixture.available = true;
			await crash(manual);
			expect((await manual()).ok).toBe(side === "before");
			expect(recorded()).toEqual([digestOf(B), digestOf(A)]);
			expect(
				events().filter((item) => item.meta?.outcome === "recorded"),
			).toHaveLength(2);
		},
	);
});
