import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	FreightSourceRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";
import { createStoreOver } from "../../src/artifacts/store.js";
import { createArtifactVerifier } from "../../src/artifacts/verifier.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import {
	createFreightSources,
	createHttpIndexDriver,
	createSubscriptionDrivers,
	type HttpIndexResolution,
	type HttpsSourceTransport,
	resolveHttpsSelection,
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
	StaticCredentials,
	type SubscriptionInit,
	signal,
	TENANT,
} from "./support.js";

const INDEX = "https://downloads.example.com/web/index.json";

function subscription(overrides: SubscriptionInit = {}) {
	return create(SubscriptionRecordSchema, {
		name: "bundle",
		kind: SubscriptionKind.HTTP_INDEX,
		locator: INDEX,
		selection: SelectionStrategy.SEMVER,
		artifactKind: ArtifactKind.STATIC_ASSETS,
		...overrides,
	});
}

const entries = [
	{
		version: "1.0.0",
		url: "https://downloads.example.com/web/1.0.0.tgz",
		digest: digestOf("1.0.0"),
	},
	{
		version: "1.2.0",
		url: "https://downloads.example.com/web/1.2.0.tgz",
		digest: digestOf("1.2.0"),
		commit: "a".repeat(40),
	},
	{
		version: "1.1.0",
		url: "https://downloads.example.com/web/1.1.0.tgz",
		digest: digestOf("1.1.0"),
	},
	{
		version: "nightly",
		url: "https://downloads.example.com/web/nightly.tgz",
		digest: digestOf("n"),
	},
	{
		version: "1.3.0",
		url: "https://downloads.example.com/web/1.3.0.tgz",
		digest: "md5:abc",
	},
];

describe("HTTP index driver", () => {
	it("discovers SemVer entries from a recorded index, oldest first, skipping malformed digests", async () => {
		const fixture = new FixtureTransport([
			{
				url: INDEX,
				headers: { accept: "application/json" },
				response: json(entries),
			},
		]);
		const driver = createHttpIndexDriver({ http: fixture.http });
		const ctx = context(clock().now);
		const outcome = await driver.discover(
			{ source: "web", subscription: subscription(), signal },
			ctx,
		);
		if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
		expect(outcome.value.artifacts.map((item) => item.version)).toEqual([
			"1.0.0",
			"1.1.0",
			"1.2.0",
		]);
		const newest = outcome.value.artifacts.at(-1);
		expect(newest?.artifact?.digest).toBe(digestOf("1.2.0"));
		expect(newest?.artifact?.coordinate).toBe(
			"https://downloads.example.com/web/1.2.0.tgz",
		);
		expect(newest?.artifact?.ecosystem).toBe("http");
		expect(newest?.commit).toBe("a".repeat(40));
	});

	it("never discovers an older version after a newer one (forward-only high-water mark)", async () => {
		const ctx = context(clock().now);
		const first = new FixtureTransport([
			{ url: INDEX, response: json(entries.slice(0, 2)) },
		]);
		const one = await createHttpIndexDriver({ http: first.http }).discover(
			{ source: "web", subscription: subscription(), signal },
			ctx,
		);
		if (!one.ok) throw new Error("first poll");
		const later = new FixtureTransport([
			{ url: INDEX, response: json(entries) },
		]);
		const two = await createHttpIndexDriver({ http: later.http }).discover(
			{
				source: "web",
				subscription: subscription(),
				cursor: one.value.cursor,
				signal,
			},
			ctx,
		);
		if (!two.ok) throw new Error("second poll");
		expect(two.value.artifacts).toEqual([]);
	});

	it("honours the discovery limit by keeping the newest", async () => {
		const fixture = new FixtureTransport([
			{ url: INDEX, response: json({ items: entries }) },
		]);
		const outcome = await createHttpIndexDriver({
			http: fixture.http,
		}).discover(
			{
				source: "web",
				subscription: subscription({ discoveryLimit: 1 }),
				signal,
			},
			context(clock().now),
		);
		expect(
			outcome.ok && outcome.value.artifacts.map((item) => item.version),
		).toEqual(["1.2.0"]);
	});

	it("backs off on a rate-limit response", async () => {
		const fixture = new FixtureTransport([
			{ url: INDEX, status: 429, responseHeaders: { "Retry-After": "120" } },
		]);
		const outcome = await createHttpIndexDriver({
			http: fixture.http,
		}).discover(
			{ source: "web", subscription: subscription(), signal },
			context(clock().now),
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.reasons[0]?.code).toBe("source-rate-limited");
			expect(outcome.reasons[0]?.subject).toBe("retry-after-ms:120000");
		}
	});

	it("refuses an index entry URL that is not https or carries credentials", async () => {
		const bad = [
			{
				version: "2.0.0",
				url: "http://downloads.example.com/2.tgz",
				digest: digestOf("2"),
			},
			{
				version: "2.1.0",
				url: "https://user:pw@downloads.example.com/2.1.tgz",
				digest: digestOf("21"),
			},
		];
		const fixture = new FixtureTransport([{ url: INDEX, response: json(bad) }]);
		const outcome = await createHttpIndexDriver({
			http: fixture.http,
		}).discover(
			{ source: "web", subscription: subscription(), signal },
			context(clock().now),
		);
		expect(outcome.ok && outcome.value.artifacts).toEqual([]);
	});
});

const MEDIA = "application/gzip";
const OUTPUT = "https://downloads.example.com/web/1.2.0.tgz";
const ORIGIN = "https://downloads.example.com";
const BYTES = Uint8Array.of(0, 128, 255, 99, 102, 45);
const DIGEST = digestOf(BYTES);
const CHOICE = {
	source: "web",
	name: "bundle",
	version: "1.2.0",
	url: OUTPUT,
	digest: DIGEST,
	size: BYTES.length,
	mediaType: MEDIA,
};

function mirrored() {
	const time = clock();
	const ctx = context(time.now);
	const store = new MemoryEventStore();
	const base = { store, tenant: TENANT, now: time.now };
	const artifacts = createStoreOver(createMemoryBackend(), base);
	const ledger = new FakeLedger();
	const legacy = new FixtureTransport([]);
	const verifier = createArtifactVerifier({
		...base,
		artifacts,
		http: legacy.http,
	});
	const credentials = new StaticCredentials({
		"owner-session/index": { token: "synthetic" },
	});
	const requests: Parameters<HttpsSourceTransport["get"]>[0][] = [];
	const state = {
		index: () => new Response(json([CHOICE])),
		artifact: () =>
			new Response(BYTES, {
				headers: {
					"content-type": MEDIA,
					"content-length": String(BYTES.length),
				},
			}),
		digest: DIGEST,
		addresses: ["93.184.216.34"],
	};
	const policy: HttpIndexResolution = {
		approvedPaths: [`${ORIGIN}/web/`, "https://cdn.example.com/web/"],
		async trustedDigest() {
			return state.digest;
		},
		transport: {
			async resolve() {
				return state.addresses;
			},
			async get(request) {
				requests.push(request);
				return request.url === INDEX ? state.index() : state.artifact();
			},
		},
	};
	const drivers = createSubscriptionDrivers({
		http: legacy.http,
		credentials,
		httpIndexResolution: policy,
	});
	const driver = drivers.find(
		(item) => item.kind === SubscriptionKind.HTTP_INDEX,
	);
	if (!driver) throw new Error("missing HTTP driver");
	const bindings = {
		tenant: TENANT,
		artifacts,
		authorize: async () => true,
		allowsOrigin: (url: string) =>
			[ORIGIN, "https://cdn.example.com"].includes(url),
	};
	const service = () =>
		createFreightSources({
			...base,
			drivers,
			resolution: bindings,
			resolutionJitter: false,
			authorizer: new FakeAuthorizer(),
			provenance: new FakeProvenance(),
			webhookSecrets: credentials,
			ledger: {
				...asLedger(ledger),
				async record(input, context) {
					const verified = await verifier.verify(input.manifest, context);
					return verified.ok ? ledger.record(input, context) : verified;
				},
			},
		});
	const define = () =>
		service().define(
			create(FreightSourceRecordSchema, {
				name: "web",
				bindle: "web",
				subscriptions: [subscription({ credentialRef: "owner-session/index" })],
			}),
			ctx,
		);
	const poll = () => service().poll("web", ctx);
	const events = () => store.events(CD_STREAMS.source("web"));
	const select = (selection = CHOICE) =>
		resolveHttpsSelection(driver, selection, ctx, bindings);
	return {
		state,
		time,
		ctx,
		policy,
		bindings,
		events,
		requests,
		ledger,
		legacy,
		artifacts,
		define,
		poll,
		select,
	};
}

describe("HTTPS resolution and retention", () => {
	it("mirrors before verification, then reuses retained bytes after upstream deletion for a direct selection", async () => {
		const f = mirrored();
		expect(await f.artifacts.has(DIGEST)).toBe(false);
		expect((await f.define()).ok).toBe(true);
		expect((await f.poll()).ok).toBe(true);
		expect(f.ledger.calls).toHaveLength(1);
		expect(f.ledger.calls[0]?.artifacts[0]).toMatchObject({
			digest: DIGEST,
			coordinate: `store://memory/${DIGEST}`,
			sizeBytes: 6n,
			mediaType: MEDIA,
		});
		f.state.artifact = () => new Response(null, { status: 404 });
		expect(await f.artifacts.get(DIGEST)).toEqual(BYTES);
		expect(await f.select()).toMatchObject({
			ok: true,
			value: { artifact: { digest: DIGEST } },
		});
		expect(f.requests.map(({ url, address }) => [url, address])).toEqual([
			[INDEX, "93.184.216.34"],
			[OUTPUT, "93.184.216.34"],
		]);
		expect(f.legacy.requests).toHaveLength(0);
		expect(json(f.events())).not.toContain("synthetic");
	});
	it("selects a completed output once without a definition, cursor, index request or persisted query", async () => {
		const f = mirrored();
		f.policy.signedUrl = async (coordinate) =>
			`${coordinate}?signature=ephemeral`;
		expect(await f.select()).toMatchObject({
			ok: true,
			value: { artifact: { digest: DIGEST } },
		});
		expect(f.requests.map((item) => item.url)).toEqual([
			`${OUTPUT}?signature=ephemeral`,
		]);
		expect(f.events()).toHaveLength(0);
		expect(await f.artifacts.get(DIGEST)).toEqual(BYTES);
		expect(json(f.requests.map((item) => item.headers))).not.toContain(
			"signature",
		);
	});
	it("binds signed URLs to the selected path, keeping transient query material out of the receipt", async () => {
		const f = mirrored();
		f.policy.signedUrl = async (coordinate) =>
			`${coordinate}?signature=ephemeral`;
		await f.define();
		await f.poll();
		expect(f.requests[1]?.headers.authorization).toBeUndefined();
		expect(f.requests[1]?.url).toBe(`${OUTPUT}?signature=ephemeral`);
		expect(f.ledger.calls).toHaveLength(1);
		expect(json(f.events())).not.toContain("ephemeral");
		const other = mirrored();
		other.policy.signedUrl = async () =>
			"https://cdn.example.com/web/changed?signature=ephemeral";
		const driver = createHttpIndexDriver({ httpIndexResolution: other.policy });
		expect(
			await resolveHttpsSelection(driver, CHOICE, other.ctx, other.bindings),
		).toMatchObject({ ok: false, reasons: [{ code: "SOURCE_DENIED" }] });
		expect(other.requests).toHaveLength(0);
	});
	it("rejects private and mixed DNS answers, path escape, userinfo and unauthenticated origins before transfer", async () => {
		const f = mirrored();
		for (const url of [
			"http://downloads.example.com/web/file",
			"https://user@downloads.example.com/web/file",
			`${ORIGIN}/web/../other/file`,
			`${ORIGIN}/web/%252fescape`,
			`${ORIGIN}/web-malicious/file`,
			`${ORIGIN}:8443/web/file`,
			"https://other.example.com/web/file",
			`${OUTPUT}?token=private`,
		])
			expect((await f.select({ ...CHOICE, url })).ok).toBe(false);
		for (const bad of [
			"127.0.0.1",
			"169.254.169.254",
			"10.0.0.1",
			"::1",
			"::ffff:127.0.0.1",
			"fc00::1",
		]) {
			f.state.addresses = ["93.184.216.34", bad];
			expect((await f.select()).ok).toBe(false);
		}
		expect(f.requests).toHaveLength(0);
		expect(await f.artifacts.has(DIGEST)).toBe(false);
	});
	it("rejects a forged digest even for retained content and keeps credentials on the index origin", async () => {
		const f = mirrored();
		const url = "https://cdn.example.com/web/asset";
		f.state.index = () => new Response(json([{ ...CHOICE, url }]));
		await f.define();
		await f.poll();
		expect(f.requests[0]?.headers.authorization).toBe("Bearer synthetic");
		expect(f.requests[1]?.headers.authorization).toBeUndefined();
		expect(await f.artifacts.has(DIGEST)).toBe(true);
		f.state.digest = digestOf("different");
		expect(await f.select()).toMatchObject({
			ok: false,
			reasons: [{ code: "INTEGRITY_MISMATCH" }],
		});
		expect(f.requests).toHaveLength(2);
	});
	it("never retains changed, over-limit, partial or redirected content", async () => {
		for (const response of [
			new Response(new Uint8Array(6)),
			new Response(BYTES.slice(1)),
			new Response(new Uint8Array(7)),
			new Response(BYTES, { status: 206 }),
			new Response(BYTES, { headers: { "content-length": "7" } }),
			new Response(BYTES, { headers: { "content-type": "text/plain" } }),
			new Response(null, {
				status: 302,
				headers: { location: "https://elsewhere.example.com/?token=private" },
			}),
		]) {
			const f = mirrored();
			f.state.artifact = () => response;
			const result = await f.select();
			expect(result.ok).toBe(false);
			expect(json(result)).not.toContain("private");
			expect(f.requests).toHaveLength(1);
			expect(await f.artifacts.has(DIGEST)).toBe(false);
		}
		const f = mirrored();
		expect(await f.select({ ...CHOICE, size: 536870913 })).toMatchObject({
			ok: false,
			reasons: [{ code: "LIMIT_EXCEEDED" }],
		});
		expect(f.requests).toHaveLength(0);
	});
	it.each([404, 429, "disconnect"] as const)(
		"recovers %s while the index stays at 304, without another definition",
		async (failure) => {
			const f = mirrored();
			const available = f.state.artifact;
			f.state.artifact = () =>
				failure === "disconnect"
					? new Response(
							new ReadableStream<Uint8Array>({
								pull(controller) {
									controller.error(new Error("private response"));
								},
							}),
						)
					: new Response(null, {
							status: failure,
							headers: { "retry-after": "37" },
						});
			await f.define();
			expect((await f.poll()).ok).toBe(true);
			expect(await f.artifacts.has(DIGEST)).toBe(false);
			expect(f.ledger.calls).toHaveLength(0);
			expect(f.events().at(-1)?.type).toBe(CD_EVENTS.SourceResolutionPending);
			expect(json(f.events())).not.toContain("private");
			f.state.index = () => new Response(null, { status: 304 });
			f.state.artifact = available;
			f.time.advance(failure === 429 ? 36999 : 4999);
			expect((await f.poll()).ok).toBe(true);
			expect(f.ledger.calls).toHaveLength(0);
			f.time.advance(1);
			await f.poll();
			await f.poll();
			expect(f.ledger.calls).toHaveLength(1);
			expect(await f.artifacts.get(DIGEST)).toEqual(BYTES);
			expect(
				f.events().filter((item) => item.type === CD_EVENTS.SourceDefined),
			).toHaveLength(1);
		},
	);
});
