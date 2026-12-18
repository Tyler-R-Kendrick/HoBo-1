import { create } from "@bufbuild/protobuf";
import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { registrySources } from "../../../../providers/cd/package-registries/src/sources.js";
import {
	ArtifactKind,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { createArtifactStore } from "../../src/artifacts/store.js";
import { CD_DEFAULTS } from "../../src/events.js";
import {
	createOciDriver,
	parseChallenge,
	parseOciLocator,
} from "../../src/sources/drivers/oci.js";
import type {
	OciResolutionBindings,
	OciSelection,
} from "../../src/sources/drivers/oci-resolution.js";
import {
	COMMIT_A,
	COMMIT_B,
	DIGESTS,
	OCI_BASE,
	OCI_FIXTURES,
	statementFor,
	TOKEN_URL,
} from "./oci-fixtures.js";
import {
	clock,
	context,
	digestOf,
	type Exchange,
	FakeProvenance,
	FixtureTransport,
	json,
	MemoryEventStore,
	StaticCredentials,
	type SubscriptionInit,
	signal,
	TENANT,
} from "./support.js";

const artifactType = "application/vnd.example.web.v1";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const indexType = "application/vnd.oci.image.index.v1+json";
const zip = {
	kind: "artifact",
	artifactType,
	mediaType: "application/zip",
} as const;
const arm = { kind: "image", os: "linux", architecture: "arm64" } as const;
const media = "application/vnd.dev.sigstore.bundle.v0.3+json";
const pinnedPublisher = {
	version: digestOf("policy"),
	required: "producer-verified",
	builderId: "builder",
	signerIdentity: "signer",
	issuer: "issuer",
	repository: "org/repo",
	workflow: "release.yml",
	ref: "refs/heads/main",
	maxAgeMs: 300_000,
	clockSkewMs: 0,
} as const;

async function registryFixture(fault = "") {
	const time = clock();
	const ctx = context(time.now);
	const bytes = "PK\x03\x04zip";
	const layer = {
		digest: digestOf(bytes),
		size: bytes.length,
		mediaType: zip.mediaType,
	};
	const descriptor = (data: string, mediaType: string) => ({
		digest: digestOf(data),
		size: data.length,
		mediaType,
	});
	const empty = descriptor("{}", "application/vnd.oci.empty.v1+json");
	const layers =
		fault === "duplicate"
			? [layer, layer]
			: [
					fault === "unknown"
						? { ...layer, mediaType: "application/other" }
						: fault === "size"
							? { ...layer, size: layer.size + 1 }
							: layer,
				];
	const document = json({
		schemaVersion: 2,
		mediaType: manifestType,
		artifactType,
		config: empty,
		layers,
	});
	const file = { ...descriptor(document, manifestType), artifactType };
	const exchanges: Exchange[] = [];
	function image(architecture: string) {
		const platform = { os: "linux", architecture };
		const config = json(platform);
		const data = `layer-${architecture}`;
		const body = json({
			schemaVersion: 2,
			mediaType: manifestType,
			config: descriptor(config, "application/vnd.oci.image.config.v1+json"),
			layers: [descriptor(data, "application/vnd.oci.image.layer.v1.tar+gzip")],
		});
		exchanges.push(
			{ url: `${OCI_BASE}/manifests/${digestOf(body)}`, response: body },
			{ url: `${OCI_BASE}/blobs/${digestOf(config)}`, response: config },
			{ url: `${OCI_BASE}/blobs/${digestOf(data)}`, response: data },
		);
		return { ...descriptor(body, manifestType), platform };
	}
	const armImage = image("arm64");
	const amdImage = image("amd64");
	const index = json({
		schemaVersion: 2,
		mediaType: indexType,
		manifests: [amdImage, armImage, file],
	});
	const tag = "2.4.0";
	const indexDigest = digestOf(index);
	exchanges.push(
		{ url: `${OCI_BASE}/tags/list?n=1000`, response: json({ tags: [tag] }) },
		{
			method: "HEAD",
			url: `${OCI_BASE}/manifests/${tag}`,
			responseHeaders: { "docker-content-digest": indexDigest },
		},
		{ url: `${OCI_BASE}/manifests/${indexDigest}`, response: index },
		{
			url: `${OCI_BASE}/manifests/${file.digest}`,
			response: fault === "manifest" ? `${document} ` : document,
		},
		{ url: `${OCI_BASE}/blobs/${empty.digest}`, response: "{}" },
		{
			url: `${OCI_BASE}/blobs/${layer.digest}`,
			response: fault === "blob" ? "tamper!" : bytes,
		},
	);
	for (const subject of [file, armImage]) {
		const statement = json({
			subjects: [fault === "signature" ? digestOf("other") : subject.digest],
			builder: "builder",
			signer: "signer",
			predicate: {
				buildDefinition: {
					externalParameters: {
						workflow: {
							repository: "org/repo",
							path: "release.yml",
							ref: "refs/heads/main",
						},
					},
				},
			},
		});
		const bundle = json({
			dsseEnvelope: { payload: Buffer.from(statement).toString("base64") },
			verificationMaterial: {
				tlogEntries: [
					{
						integratedTime: String(time.now() / 1000),
						inclusionPromise: { signedEntryTimestamp: "signed" },
					},
				],
			},
		});
		const referrer = json({
			schemaVersion: 2,
			mediaType: manifestType,
			artifactType: media,
			subject,
			layers: [descriptor(bundle, media)],
		});
		exchanges.push(
			{
				url: `${OCI_BASE}/referrers/${subject.digest}`,
				response: json({
					manifests: [
						{ ...descriptor(referrer, manifestType), artifactType: media },
					],
				}),
			},
			{
				url: `${OCI_BASE}/manifests/${digestOf(referrer)}`,
				response: referrer,
			},
			{ url: `${OCI_BASE}/blobs/${digestOf(bundle)}`, response: bundle },
		);
	}
	const fixture = new FixtureTransport(exchanges);
	const ranges: string[] = [];
	let retagged = false;
	const http: HttpTransport = async (request) => {
		if (retagged && request.url.endsWith(`/${tag}`))
			throw new Error("tag moved");
		if (fault === "interrupted" && request.url.endsWith(layer.digest)) {
			ranges.push(request.headers.range ?? "");
			if (ranges.length === 2) throw new Error("dropped connection");
			const offset = ranges.length === 1 ? 0 : 3;
			const body = offset === 0 ? bytes.slice(0, 3) : bytes.slice(3);
			return {
				status: 206,
				headers: {
					"content-range": `bytes ${offset}-${offset + body.length - 1}/${bytes.length}`,
				},
				body,
			};
		}
		return fixture.http(request);
	};
	const driver = createOciDriver({ http });
	const request = { source: "app", subscription: sub(), signal };
	const seen = await driver.discover(request, ctx);
	if (!seen.ok || !seen.value.artifacts[0]) throw new Error("OCI discovery");
	const artifact = seen.value.artifacts[0];
	retagged = true;
	const verifier = new FakeProvenance();
	const artifacts = createArtifactStore(
		{ backend: "memory" },
		{ tenant: TENANT, store: new MemoryEventStore(), now: ctx.now },
	);
	const bound: OciResolutionBindings = {
		tenant: TENANT,
		artifacts,
		authorize: async () => true,
		allowsOrigin: (origin) => origin === "https://registry.example.com",
		publisher: {
			policy: pinnedPublisher,
			provenance: {
				verify: async (input) => {
					const checked = await verifier.verify(input);
					return checked.ok
						? {
								ok: true,
								value: checked.value.map((record) => ({
									...record,
									issuer: "issuer",
								})),
							}
						: checked;
				},
			},
		},
	};
	return {
		fixture,
		artifacts,
		layer,
		indexDigest,
		file,
		armImage,
		amdImage,
		bytes,
		ranges,
		verifier,
		resolve: (selection: OciSelection = zip) =>
			driver.resolve({ ...request, artifact }, selection, bound, ctx),
	};
}

function sub(extra: SubscriptionInit = {}) {
	return create(SubscriptionRecordSchema, {
		name: "image",
		kind: SubscriptionKind.OCI_REPOSITORY,
		locator: "registry.example.com/team/app",
		selection: SelectionStrategy.SEMVER,
		...extra,
	});
}

describe("OCI driver", () => {
	it("pins a single publisher-verified ZIP across ten replays after a retag and resumes a dropped range", async () => {
		const h = await registryFixture("interrupted");
		const identities = new Set<ReturnType<typeof digestOf>>();
		for (let i = 0; i < 10; i++) {
			const response = await h.resolve();
			if (!response.ok) throw new Error(JSON.stringify(response.reasons));
			const { content, assurance } = response.value;
			identities.add(response.value.receipt);
			expect(response.value).toMatchObject({
				index: h.indexDigest,
				manifest: { digest: h.file.digest },
				repository: "registry.example.com/team/app",
				selection: zip,
				layers: [h.layer],
			});
			expect(content.artifact).toMatchObject({
				kind: ArtifactKind.PACKAGE,
				digest: h.layer.digest,
			});
			expect(assurance.digest).toBe(h.file.digest);
			expect(content.evidence).toHaveLength(2);
		}
		expect(identities.size).toBe(1);
		for (const receipt of identities) {
			const bytes = await h.artifacts.get(receipt);
			if (!bytes) throw new Error("missing OCI receipt");
			expect(digestOf(bytes)).toBe(receipt);
			expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({
				index: h.indexDigest,
				manifest: { digest: h.file.digest },
				layers: [h.layer],
				subject: h.layer.digest,
			});
		}
		expect(h.ranges).toEqual(["bytes=0-6", "bytes=3-6", "bytes=3-6"]);
		expect(await h.artifacts.get(h.layer.digest)).toEqual(
			Uint8Array.from(Buffer.from(h.bytes, "latin1")),
		);
		expect(
			h.fixture.requests.some(
				(request) =>
					request.url.endsWith(h.armImage.digest) ||
					request.url.endsWith(h.amdImage.digest),
			),
		).toBe(false);
		expect(h.fixture.unmatched).toEqual([]);
	});
	it("keeps image selection independent and refuses a platform without an exact match", async () => {
		const h = await registryFixture();
		expect(await h.resolve(arm)).toMatchObject({
			ok: true,
			value: {
				selection: arm,
				index: h.indexDigest,
				manifest: { digest: h.armImage.digest },
				content: {
					artifact: { kind: ArtifactKind.OCI_IMAGE, digest: h.armImage.digest },
				},
			},
		});
		expect((await h.resolve({ ...arm, architecture: "s390x" })).ok).toBe(false);
		expect(
			h.fixture.requests.some(
				(request) =>
					request.url.endsWith(h.file.digest) ||
					request.url.endsWith(h.amdImage.digest),
			),
		).toBe(false);
	});
	it("refuses ambiguous layers, unsupported media, failed publisher or corrupt bytes before delivery", async () => {
		for (const fault of [
			"duplicate",
			"unknown",
			"size",
			"manifest",
			"blob",
			"signature",
		]) {
			const h = await registryFixture(fault);
			expect((await h.resolve()).ok, fault).toBe(false);
			expect(await h.artifacts.has(h.layer.digest)).toBe(false);
		}
	});
	it("refreshes a rejected scoped token and never forwards credentials to an arbitrary realm", async () => {
		const credentials = new StaticCredentials({
			"reg-ro": { username: "bot", password: "pw" },
		});
		const ctx = context(clock().now);
		const request = {
			source: "app",
			subscription: sub({ credentialRef: "reg-ro" }),
			signal,
		};
		const tokens: string[] = [];
		const realm = "https://registry.example.com/token";
		let current = "first";
		const http: HttpTransport = async (req) => {
			if (req.url.startsWith(`${realm}?`)) {
				tokens.push(req.url);
				return { status: 200, headers: {}, body: json({ token: current }) };
			}
			if (req.headers.authorization === `Bearer ${current}`)
				return { status: 200, headers: {}, body: json({ tags: [] }) };
			return {
				status: 401,
				headers: {
					"www-authenticate": `Bearer realm="${realm}",scope="repository:team/app:pull"`,
				},
				body: "",
			};
		};
		const driver = createOciDriver({ http, credentials });
		expect((await driver.discover(request, ctx)).ok).toBe(true);
		current = "second";
		expect((await driver.discover(request, ctx)).ok).toBe(true);
		expect(tokens).toEqual(
			Array(2).fill(`${realm}?scope=repository%3Ateam%2Fapp%3Apull`),
		);
		const hostile = new FixtureTransport(OCI_FIXTURES);
		const refused = await createOciDriver({
			http: hostile.http,
			credentials,
		}).discover(request, ctx);
		expect(refused.ok).toBe(false);
		expect(hostile.requests).toHaveLength(1);
		expect(hostile.requests[0]?.headers.authorization).toBeUndefined();
	});
	it("caps a registry token's cache lifetime however long expires_in claims", async () => {
		const time = clock();
		const ctx = context(time.now);
		const realm = "https://registry.example.com/token";
		const issued: string[] = [];
		const http: HttpTransport = async (req) => {
			if (req.url.startsWith(`${realm}?`)) {
				issued.push(req.url);
				return {
					status: 200,
					headers: {},
					body: json({ token: `t${issued.length}`, expires_in: 1e308 }),
				};
			}
			if (req.headers.authorization?.startsWith("Bearer t"))
				return { status: 200, headers: {}, body: json({ tags: [] }) };
			return {
				status: 401,
				headers: {
					"www-authenticate": `Bearer realm="${realm}",scope="repository:team/app:pull"`,
				},
				body: "",
			};
		};
		const driver = createOciDriver({ http });
		const request = { source: "app", subscription: sub(), signal };
		expect((await driver.discover(request, ctx)).ok).toBe(true);
		time.advance(2 * 60 * 60 * 1000);
		expect((await driver.discover(request, ctx)).ok).toBe(true);
		expect(issued).toHaveLength(2);
	});
	it("bounds the registry token cache across many repositories", async () => {
		const ctx = context(clock().now);
		const realm = "https://registry.example.com/token";
		const issued: string[] = [];
		const http: HttpTransport = async (req) => {
			if (req.url.startsWith(`${realm}?`)) {
				issued.push(req.url);
				return {
					status: 200,
					headers: {},
					body: json({ token: `t${issued.length}`, expires_in: 300 }),
				};
			}
			if (req.headers.authorization?.startsWith("Bearer t"))
				return { status: 200, headers: {}, body: json({ tags: [] }) };
			const repository = new URL(req.url).pathname
				.replace(/^\/v2\//, "")
				.replace(/\/tags\/list$/, "");
			return {
				status: 401,
				headers: {
					"www-authenticate": `Bearer realm="${realm}",scope="repository:${repository}:pull"`,
				},
				body: "",
			};
		};
		const driver = createOciDriver({ http });
		const discover = (repository: string) =>
			driver.discover(
				{
					source: "app",
					subscription: sub({
						locator: `registry.example.com/${repository}`,
					}),
					signal,
				},
				ctx,
			);
		expect((await discover("team/first")).ok).toBe(true);
		expect((await discover("team/first")).ok).toBe(true);
		expect(issued).toHaveLength(1);
		for (let i = 0; i < 300; i++)
			expect((await discover(`team/app-${i}`)).ok).toBe(true);
		const before = issued.length;
		expect((await discover("team/first")).ok).toBe(true);
		expect(issued).toHaveLength(before + 1);
	});

	it("lists tags across pages through the bearer-token flow and resolves digests by HEAD", async () => {
		const fixture = new FixtureTransport(OCI_FIXTURES);
		const driver = createOciDriver({ http: fixture.http });
		const outcome = await driver.discover(
			{ source: "app", subscription: sub(), signal },
			context(clock().now),
		);
		if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
		expect(fixture.unmatched).toEqual([]);
		expect(
			outcome.value.artifacts.map((item) => [
				item.version,
				item.artifact?.digest,
				item.commit,
			]),
		).toEqual([
			["1.0.0", DIGESTS["1.0.0"], COMMIT_A],
			["1.1.0", DIGESTS["1.1.0"], COMMIT_A],
			["1.2.0", DIGESTS["1.2.0"], COMMIT_B],
		]);
		expect(outcome.value.artifacts[2]?.artifact?.coordinate).toBe(
			`registry.example.com/team/app@${DIGESTS["1.2.0"]}`,
		);
		expect(
			fixture.requests.filter((item) => item.method === "HEAD").length,
		).toBe(3);
		expect(
			fixture.requests.filter((item) => item.url === TOKEN_URL).length,
		).toBe(1);
	});

	it("never discovers an older tag after a newer one", async () => {
		const ctx = context(clock().now);
		const driver = createOciDriver({
			http: new FixtureTransport(OCI_FIXTURES).http,
		});
		const cursor = JSON.stringify({ hw: "1.1.0" });
		const outcome = await driver.discover(
			{ source: "app", subscription: sub(), cursor, signal },
			ctx,
		);
		expect(
			outcome.ok && outcome.value.artifacts.map((item) => item.version),
		).toEqual(["1.2.0"]);
	});

	it("selects NEWEST_BUILD by the created annotation", async () => {
		const outcome = await createOciDriver({
			http: new FixtureTransport(OCI_FIXTURES).http,
		}).discover(
			{
				source: "app",
				subscription: sub({
					selection: SelectionStrategy.NEWEST_BUILD,
					allowPattern: "^\\d",
					discoveryLimit: 1,
				}),
				signal,
			},
			context(clock().now),
		);
		expect(
			outcome.ok && outcome.value.artifacts.map((item) => item.version),
		).toEqual(["1.2.0"]);
	});

	it("fetches Sigstore-bundle attestations through the referrers API, with the tag-schema fallback", async () => {
		const driver = createOciDriver({
			http: new FixtureTransport(OCI_FIXTURES).http,
		});
		const ctx = context(clock().now);
		const discovered = await driver.discover(
			{ source: "app", subscription: sub(), signal },
			ctx,
		);
		if (!discovered.ok) throw new Error("discover");
		const [one, two, three] = discovered.value.artifacts;
		if (!one || !two || !three) throw new Error("artifacts");
		const signed = await driver.attestations(
			{ subscription: sub(), artifact: three, signal },
			ctx,
		);
		if (!signed.ok) throw new Error(JSON.stringify(signed.reasons));
		expect(signed.value).toHaveLength(1);
		expect(new TextDecoder().decode(signed.value[0]?.statement)).toBe(
			statementFor(DIGESTS["1.2.0"]),
		);
		expect(signed.value[0]?.bundle).toBeDefined();
		const fallback = await driver.attestations(
			{ subscription: sub(), artifact: two, signal },
			ctx,
		);
		expect(fallback.ok && fallback.value).toEqual([]);
		const none = await driver.attestations(
			{ subscription: sub(), artifact: one, signal },
			ctx,
		);
		expect(none.ok && none.value).toEqual([]);
	});

	it("sends the subscription credential only to the token realm", async () => {
		const credentials = new StaticCredentials({
			"reg-ro": { username: "bot", password: "pw" },
		});
		const fixture = new FixtureTransport(OCI_FIXTURES);
		const driver = createOciDriver({
			http: fixture.http,
			credentials,
			allowsTokenRealm: (registry, realm) =>
				registry === "registry.example.com" &&
				realm === "https://auth.example.com/token",
		});
		const outcome = await driver.discover(
			{ source: "app", subscription: sub({ credentialRef: "reg-ro" }), signal },
			context(clock().now),
		);
		expect(outcome.ok).toBe(true);
		const basic = `Basic ${Buffer.from("bot:pw").toString("base64")}`;
		const withBasic = fixture.requests
			.filter((item) => item.headers.authorization === basic)
			.map((item) => item.url);
		expect(withBasic).toEqual([TOKEN_URL]);
	});

	it("backs off on a 429 from the registry", async () => {
		const fixture = new FixtureTransport([
			{
				url: `${OCI_BASE}/tags/list?n=1000`,
				status: 429,
				responseHeaders: { "retry-after": "30" },
			},
		]);
		const outcome = await createOciDriver({ http: fixture.http }).discover(
			{ source: "app", subscription: sub(), signal },
			context(clock().now),
		);
		expect(
			!outcome.ok && [outcome.reasons[0]?.code, outcome.reasons[0]?.subject],
		).toEqual(["source-rate-limited", "retry-after-ms:30000"]);
	});

	it("caps a registry Retry-After at the source backoff ceiling", async () => {
		const fixture = new FixtureTransport([
			{
				url: `${OCI_BASE}/tags/list?n=1000`,
				status: 429,
				responseHeaders: { "retry-after": "10000000" },
			},
		]);
		const outcome = await createOciDriver({ http: fixture.http }).discover(
			{ source: "app", subscription: sub(), signal },
			context(clock().now),
		);
		expect(!outcome.ok && outcome.reasons[0]?.subject).toBe(
			`retry-after-ms:${CD_DEFAULTS.sourceBackoffMaxMs}`,
		);
	});

	it("parses locators and challenges", () => {
		expect(parseOciLocator("docker.io/nginx", registrySources)).toMatchObject({
			ok: true,
			value: { host: "registry-1.docker.io", repository: "library/nginx" },
		});
		expect(parseOciLocator("https://registry.example.com/x").ok).toBe(false);
		expect(parseOciLocator("registry.example.com/Team/App").ok).toBe(false);
		expect(
			parseChallenge(
				'Bearer realm="https://a/token",service="s",scope="repository:x:pull"',
			),
		).toEqual({
			scheme: "bearer",
			realm: "https://a/token",
			service: "s",
			scope: "repository:x:pull",
		});
	});
});
