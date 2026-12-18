import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import type { ArtifactStore } from "@hobo/cd-core";
import {
	ArtifactKind,
	type ArtifactRef,
	ArtifactRefSchema,
	FreightManifestRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "@hobo/cd-core";
import {
	ARTIFACT_REASON,
	createArtifactStore,
	createArtifactVerifier,
} from "@hobo/cd-core/artifacts";
import {
	bytesOf,
	context,
	json,
	MemoryEventStore,
	pinned,
	RecordingTelemetry,
	ScriptedTransport,
	T0,
	TENANT,
} from "@hobo/cd-core/testing/artifacts";
import { describe, expect, it } from "vitest";
import {
	artifactRegistryVerifiers,
	cratesIndexPath,
} from "../src/artifacts/index.js";
import {
	createPackageRegistryDriver,
	createRegistrySources,
} from "../src/sources.js";

const hex = (algorithm: string, bytes: Uint8Array) =>
	createHash(algorithm).update(bytes).digest("hex");
const b64 = (algorithm: string, bytes: Uint8Array) =>
	createHash(algorithm).update(bytes).digest("base64");
const digestOf = (bytes: Uint8Array) => `sha256:${hex("sha256", bytes)}`;

function artifact(
	fields: Pick<ArtifactRef, "digest" | "coordinate" | "ecosystem"> &
		Partial<Pick<ArtifactRef, "name" | "kind" | "sizeBytes">>,
): ArtifactRef {
	return create(ArtifactRefSchema, {
		name: "app",
		kind: ArtifactKind.PACKAGE,
		...fields,
	});
}

function manifestOf(...artifacts: ArtifactRef[]) {
	return create(FreightManifestRecordSchema, {
		schemaVersion: "hobo.freight-manifest/v1",
		bindle: "acme/api",
		declarationHash: `sha256:${"d".repeat(64)}`,
		artifacts,
	});
}

function harness() {
	const transport = new ScriptedTransport();
	const telemetry = new RecordingTelemetry();
	const deps = { store: new MemoryEventStore(), tenant: TENANT, now: () => T0 };
	const artifacts: ArtifactStore = createArtifactStore(
		{ backend: "memory" },
		deps,
	);
	const verifier = createArtifactVerifier({
		registries: artifactRegistryVerifiers,
		...deps,
		artifacts,
		http: transport.http,
		telemetry,
	});
	return { transport, telemetry, artifacts, verifier };
}

async function codes(h: ReturnType<typeof harness>, ...items: ArtifactRef[]) {
	const outcome = await h.verifier.verify(manifestOf(...items), context());
	return outcome.ok ? [] : outcome.reasons.map((reason) => reason.code);
}

const TARBALL = bytesOf("package tarball bytes v1.2.3");
const OTHER = bytesOf("a different tarball");

describe("OCI manifest digest", () => {
	const manifestBody = JSON.stringify({
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		config: { digest: `sha256:${"c".repeat(64)}`, size: 7 },
		layers: [],
	});
	const digest = digestOf(bytesOf(manifestBody));

	function registry(
		h: ReturnType<typeof harness>,
		body: string,
		advertise = digestOf(bytesOf(body)),
	) {
		h.transport
			.route((request) =>
				request.url === `https://ghcr.io/v2/acme/api/manifests/${digest}` &&
				request.headers.authorization === undefined
					? {
							status: 401,
							headers: {
								"www-authenticate":
									'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:acme/api:pull"',
							},
							body: "",
						}
					: undefined,
			)
			.route((request) =>
				request.url.startsWith("https://ghcr.io/token?")
					? json(200, { token: "anon-pull-token" })
					: undefined,
			)
			.route((request) =>
				request.url === `https://ghcr.io/v2/acme/api/manifests/${digest}` &&
				request.headers.authorization === "Bearer anon-pull-token"
					? {
							status: 200,
							headers: { "docker-content-digest": advertise },
							body,
						}
					: undefined,
			);
	}

	it("passes when the registry serves the pinned manifest (anonymous token flow)", async () => {
		const h = harness();
		registry(h, manifestBody);
		expect(
			await codes(
				h,
				artifact({
					digest,
					coordinate: `ghcr.io/acme/api:1.4.0@${digest}`,
					ecosystem: "oci",
					kind: ArtifactKind.OCI_IMAGE,
				}),
			),
		).toEqual([]);
		expect(h.transport.requests[0]?.headers.accept).toContain(
			"application/vnd.oci.image.index.v1+json",
		);
		expect(
			new URL(h.transport.requests[1]?.url ?? "").searchParams.get("scope"),
		).toBe("repository:acme/api:pull");
	});

	it("fails on a manifest that does not hash to the pinned digest", async () => {
		const h = harness();
		registry(h, `${manifestBody} `, digest);
		expect(
			await codes(
				h,
				artifact({
					digest,
					coordinate: `ghcr.io/acme/api@${digest}`,
					ecosystem: "oci",
				}),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});

	it("fails when the coordinate pins a different digest than the manifest names", async () => {
		const h = harness();
		registry(h, manifestBody);
		const other = `sha256:${"e".repeat(64)}`;
		expect(
			await codes(
				h,
				artifact({
					digest: other,
					coordinate: `ghcr.io/acme/api@${digest}`,
					ecosystem: "oci",
				}),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});

	it("refuses a mutable tag-only reference without resolving it", async () => {
		const h = harness();
		expect(
			await codes(
				h,
				artifact({
					digest,
					coordinate: "ghcr.io/acme/api:latest",
					ecosystem: "oci",
				}),
			),
		).toEqual([ARTIFACT_REASON.coordinateMutable]);
		expect(h.transport.requests).toEqual([]);
	});

	it("expands Docker Hub short names", async () => {
		const h = harness();
		h.transport.on(
			"GET",
			`https://registry-1.docker.io/v2/library/nginx/manifests/${digest}`,
			{ body: manifestBody },
		);
		expect(
			await codes(
				h,
				artifact({ digest, coordinate: `nginx@${digest}`, ecosystem: "oci" }),
			),
		).toEqual([]);
	});
});

describe("npm dist.integrity", () => {
	const url = "https://registry.npmjs.org/@acme%2Fapi/1.2.3";
	const coordinate = "pkg:npm/%40acme/api@1.2.3";
	const registry = "https://packages.example.org/team";
	const tarball = `${registry}/@acme/api/-/api-1.2.3.tgz`;
	const binary = Uint8Array.of(31, 139, 8, 0, 255, 128, 0, 127);
	const integrity = `sha512-${b64("sha512", binary)}`;
	const version = {
		name: "@acme/api",
		version: "1.2.3",
		dist: { tarball, integrity },
	};
	function input(signal = new AbortController().signal) {
		return {
			source: "pkgs",
			signal,
			subscription: create(SubscriptionRecordSchema, {
				name: "api",
				kind: SubscriptionKind.PACKAGE_REGISTRY,
				ecosystem: "npm",
				locator: `${registry}|@acme/api`,
				selection: SelectionStrategy.SEMVER,
			}),
		};
	}
	function packument(entry: Parameters<typeof json>[1] = version) {
		const h = harness();
		h.transport.on(
			"GET",
			`${registry}/@acme%2fapi`,
			json(200, { name: "@acme/api", versions: { "1.2.3": entry } }),
		);
		h.transport.on("GET", tarball, {
			body: Buffer.from(binary).toString("latin1"),
		});
		return h;
	}

	it("retains the original tarball on first discovery and verifies a scoped private coordinate with no second download", async () => {
		const h = packument();
		const digest = digestOf(binary);
		expect(await h.artifacts.has(pinned(digest))).toBe(false);
		const driver = createPackageRegistryDriver({
			http: h.transport.http,
			npmContent: { tenant: TENANT, store: h.artifacts },
		});
		const found = await driver.discover(input(), context());
		if (!found.ok) throw new Error("private registry discovery failed");
		const item = found.value.artifacts[0]?.artifact;
		if (!item) throw new Error("no npm artifact");
		expect(item).toMatchObject({
			coordinate: `${coordinate}?repository_url=${encodeURIComponent(registry)}`,
			digest,
			ecosystem: "npm",
		});
		expect(await h.artifacts.get(pinned(digest))).toEqual(binary);
		h.transport.on("GET", `${registry}/@acme%2Fapi/1.2.3`, json(200, version));
		expect(await codes(h, item)).toEqual([]);
		expect(h.transport.requests.map((r) => r.url)).toEqual([
			`${registry}/@acme%2fapi`,
			tarball,
			`${registry}/@acme%2Fapi/1.2.3`,
		]);
	});

	it.each([
		["missing integrity", { dist: { tarball } }, 1],
		[
			"mismatched integrity",
			{ dist: { tarball, integrity: `sha512-${b64("sha512", OTHER)}` } },
			2,
		],
		[
			"credential in URL",
			{
				dist: {
					tarball: "https://private@packages.example.org/team/file.tgz",
					integrity,
				},
			},
			1,
		],
		[
			"foreign origin",
			{
				dist: {
					tarball: "https://foreign.example.org/team/file.tgz",
					integrity,
				},
			},
			1,
		],
		[
			"registry scope escape",
			{ dist: { tarball: `${registry}/../other/file.tgz`, integrity } },
			1,
		],
		["changed package", { ...version, name: "@other/api" }, 1],
		["changed pin", { ...version, version: "1.2.4" }, 1],
	] as const)("refuses %s before retention", async (_case, entry, count) => {
		const h = packument(entry);
		const driver = createRegistrySources({
			tenant: TENANT,
			store: h.artifacts,
		}).createPackageDriver({ http: h.transport.http });
		const found = await driver.discover(input(), context());
		expect(!found.ok && found.reasons[0]?.code).toBe("source-upstream-invalid");
		expect(h.transport.requests).toHaveLength(count);
		expect(await h.artifacts.has(pinned(digestOf(binary)))).toBe(false);
	});

	it("rejects an npm verifier response for a different pinned version", async () => {
		const h = harness();
		h.transport.on("GET", url, json(200, { ...version, version: "9.9.9" }));
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(binary), coordinate, ecosystem: "npm" }),
			),
		).toEqual([ARTIFACT_REASON.registryMalformed]);
	});

	it("rejects a different tenant and URL credentials before accessing the registry", async () => {
		const h = packument();
		const driver = createRegistrySources({
			tenant: TENANT,
			store: h.artifacts,
		}).createPackageDriver({ http: h.transport.http });
		const denied = await driver.discover(input(), {
			...context(),
			tenant: "other",
		});
		expect(!denied.ok && denied.reasons[0]?.code).toBe("source-unauthorized");
		const invalid = input();
		invalid.subscription.locator =
			"https://private@packages.example.org/team|@acme/api";
		const result = await driver.discover(invalid, context());
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toContain("private");
		expect(h.transport.requests).toHaveLength(0);
	});

	it("discards a cancelled first chunk, then retains the exact bytes on replay", async () => {
		const h = packument();
		const controller = new AbortController();
		const digest = pinned(digestOf(binary));
		let downloads = 0,
			cancelled = 0;
		const driver = createRegistrySources({
			tenant: TENANT,
			store: h.artifacts,
			readTarball: async (request) => {
				expect(request.url).toBe(tarball);
				const first = ++downloads === 1;
				let chunks = 0;
				return new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(stream) {
								if (chunks++ === 0) {
									stream.enqueue(binary.subarray(0, 4));
									return;
								}
								if (first) {
									controller.abort();
									return;
								}
								stream.enqueue(binary.subarray(4));
								stream.close();
							},
							cancel() {
								cancelled++;
							},
						},
						{ highWaterMark: 0 },
					),
				);
			},
		}).createPackageDriver({ http: h.transport.http });
		const aborted = await driver.discover(input(controller.signal), context());
		expect(!aborted.ok && aborted.reasons[0]?.code).toBe("source-unreachable");
		expect(cancelled).toBe(1);
		expect(await h.artifacts.has(digest)).toBe(false);
		const replay = await driver.discover(input(), context());
		expect(replay.ok && replay.value.artifacts[0]?.artifact?.digest).toBe(
			digest,
		);
		expect(await h.artifacts.get(digest)).toEqual(binary);
		expect(downloads).toBe(2);
	});

	it("refuses a streamed tarball beyond the configured byte budget", async () => {
		const h = packument();
		const driver = createRegistrySources({
			tenant: TENANT,
			store: h.artifacts,
			maxBytes: binary.length - 1,
			readTarball: async () => new Response(binary),
		}).createPackageDriver({ http: h.transport.http });
		const result = await driver.discover(input(), context());
		expect(!result.ok && result.reasons[0]?.message).toContain(
			"exceeds 7 bytes",
		);
		expect(await h.artifacts.has(pinned(digestOf(binary)))).toBe(false);
	});

	it("refuses inconsistent storage receipts and redacts transport errors", async () => {
		const h = packument();
		const sources = createRegistrySources({
			tenant: TENANT,
			store: {
				put: async () =>
					artifact({
						digest: digestOf(OTHER),
						coordinate,
						ecosystem: "store",
						sizeBytes: BigInt(binary.length),
					}),
			},
		});
		const mismatch = await sources
			.createPackageDriver({ http: h.transport.http })
			.discover(input(), context());
		expect(!mismatch.ok && mismatch.reasons[0]?.code).toBe(
			"source-upstream-invalid",
		);
		const failed = await sources
			.createPackageDriver({
				http: async () => {
					throw new Error("private details");
				},
			})
			.discover(input(), context());
		expect(!failed.ok && failed.reasons[0]?.code).toBe("source-unreachable");
		expect(JSON.stringify(failed)).not.toContain("private details");
	});

	it("passes against sha512 integrity using the store's verified copy", async () => {
		const h = harness();
		await h.artifacts.put(
			TARBALL,
			{
				name: "api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/gzip",
			},
			context(),
		);
		h.transport.on(
			"GET",
			url,
			json(200, {
				name: "@acme/api",
				version: "1.2.3",
				dist: {
					integrity: `sha512-${b64("sha512", TARBALL)}`,
					shasum: hex("sha1", TARBALL),
				},
			}),
		);
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "npm" }),
			),
		).toEqual([]);
	});

	it("fails when the published integrity is for other bytes", async () => {
		const h = harness();
		await h.artifacts.put(
			TARBALL,
			{
				name: "api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/gzip",
			},
			context(),
		);
		h.transport.on(
			"GET",
			url,
			json(200, { dist: { integrity: `sha512-${b64("sha512", OTHER)}` } }),
		);
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "npm" }),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});

	it("refuses as incomparable when only sha512 is published and the store has no copy", async () => {
		const h = harness();
		h.transport.on(
			"GET",
			url,
			json(200, { dist: { integrity: `sha512-${b64("sha512", TARBALL)}` } }),
		);
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "npm" }),
			),
		).toEqual([ARTIFACT_REASON.digestIncomparable]);
	});

	it("compares a published sha256 integrity directly", async () => {
		const h = harness();
		h.transport.on(
			"GET",
			url,
			json(200, { dist: { integrity: `sha256-${b64("sha256", TARBALL)}` } }),
		);
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "npm" }),
			),
		).toEqual([]);
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(OTHER), coordinate, ecosystem: "npm" }),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});

	it("refuses a version-less coordinate as mutable", async () => {
		const h = harness();
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:npm/left-pad",
					ecosystem: "npm",
				}),
			),
		).toEqual([ARTIFACT_REASON.coordinateMutable]);
	});
});

describe("PyPI digests.sha256", () => {
	const url = "https://pypi.org/pypi/acme-api/1.2.3/json";
	const coordinate =
		"pkg:pypi/acme-api@1.2.3?file_name=acme_api-1.2.3-py3-none-any.whl";
	const body = (bytes: Uint8Array) =>
		json(200, {
			info: { name: "acme-api" },
			urls: [
				{
					filename: "acme_api-1.2.3.tar.gz",
					digests: { sha256: hex("sha256", OTHER) },
				},
				{
					filename: "acme_api-1.2.3-py3-none-any.whl",
					digests: { sha256: hex("sha256", bytes), md5: "x" },
				},
			],
		});

	it("passes when the named file's sha256 matches", async () => {
		const h = harness();
		h.transport.on("GET", url, body(TARBALL));
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "pypi" }),
			),
		).toEqual([]);
	});

	it("fails on mismatch and on a file the release does not have", async () => {
		const h = harness();
		h.transport.on("GET", url, body(OTHER));
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "pypi" }),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:pypi/acme-api@1.2.3?file_name=nope.whl",
					ecosystem: "pypi",
				}),
			),
		).toEqual([ARTIFACT_REASON.registryNotFound]);
	});
});

describe("NuGet catalog packageHash", () => {
	const leaf =
		"https://api.nuget.org/v3/registration5-semver1/acme.api/1.2.3.json";
	const catalog =
		"https://api.nuget.org/v3/catalog0/data/2026.11.01/acme.api.1.2.3.json";

	function nuget(
		h: ReturnType<typeof harness>,
		bytes: Uint8Array,
		catalogUrl = catalog,
	) {
		h.transport.on(
			"GET",
			leaf,
			json(200, {
				"@id": leaf,
				catalogEntry: catalogUrl,
				packageContent:
					"https://api.nuget.org/v3-flatcontainer/acme.api/1.2.3/acme.api.1.2.3.nupkg",
			}),
		);
		h.transport.on(
			"GET",
			catalogUrl,
			json(200, {
				id: "Acme.Api",
				version: "1.2.3",
				packageHash: b64("sha512", bytes),
				packageHashAlgorithm: "SHA512",
			}),
		);
	}

	it("passes against the SHA512 catalog hash of the stored package", async () => {
		const h = harness();
		await h.artifacts.put(
			TARBALL,
			{
				name: "Acme.Api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/zip",
			},
			context(),
		);
		nuget(h, TARBALL);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:nuget/Acme.Api@1.2.3",
					ecosystem: "nuget",
				}),
			),
		).toEqual([]);
	});

	it("fails on mismatch and refuses a catalog entry on another host", async () => {
		const h = harness();
		await h.artifacts.put(
			TARBALL,
			{
				name: "Acme.Api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/zip",
			},
			context(),
		);
		nuget(h, OTHER);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:nuget/Acme.Api@1.2.3",
					ecosystem: "nuget",
				}),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
		const elsewhere = harness();
		await elsewhere.artifacts.put(
			TARBALL,
			{
				name: "Acme.Api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/zip",
			},
			context(),
		);
		nuget(elsewhere, TARBALL, "https://evil.example.com/catalog.json");
		expect(
			await codes(
				elsewhere,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:nuget/Acme.Api@1.2.3",
					ecosystem: "nuget",
				}),
			),
		).toEqual([ARTIFACT_REASON.registryMalformed]);
		expect(
			elsewhere.transport.requests.map((request) => request.url),
		).not.toContain("https://evil.example.com/catalog.json");
	});
});

describe("Maven .sha256/.sha1", () => {
	const file =
		"https://repo.maven.apache.org/maven2/com/acme/api/1.2.3/api-1.2.3.jar";
	const coordinate = "pkg:maven/com.acme/api@1.2.3?type=jar";

	it("passes against .sha256", async () => {
		const h = harness();
		h.transport.on("GET", `${file}.sha256`, {
			body: `${hex("sha256", TARBALL)}\n`,
		});
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "maven" }),
			),
		).toEqual([]);
	});

	it("falls back to .sha1 through the stored copy, and fails on mismatch", async () => {
		const h = harness();
		await h.artifacts.put(
			TARBALL,
			{
				name: "api.jar",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/java-archive",
			},
			context(),
		);
		h.transport.on("GET", `${file}.sha1`, {
			body: `${hex("sha1", TARBALL)}  api-1.2.3.jar`,
		});
		expect(
			await codes(
				h,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "maven" }),
			),
		).toEqual([]);
		const bad = harness();
		bad.transport.on("GET", `${file}.sha256`, { body: hex("sha256", OTHER) });
		expect(
			await codes(
				bad,
				artifact({ digest: digestOf(TARBALL), coordinate, ecosystem: "maven" }),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});

	it("uses a classifier and an https repository_url override", async () => {
		const h = harness();
		h.transport.on(
			"GET",
			"https://maven.acme.example/releases/com/acme/api/1.2.3/api-1.2.3-linux.jar.sha256",
			{ body: hex("sha256", TARBALL) },
		);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate:
						"pkg:maven/com.acme/api@1.2.3?classifier=linux&repository_url=https%3A%2F%2Fmaven.acme.example%2Freleases",
					ecosystem: "maven",
				}),
			),
		).toEqual([]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate:
						"pkg:maven/com.acme/api@1.2.3?repository_url=http%3A%2F%2Fmaven.acme.example",
					ecosystem: "maven",
				}),
			),
		).toEqual([ARTIFACT_REASON.coordinateInvalid]);
	});
});

describe("crates.io index cksum", () => {
	it("computes the sparse index path", () => {
		expect(cratesIndexPath("a")).toBe("1/a");
		expect(cratesIndexPath("ab")).toBe("2/ab");
		expect(cratesIndexPath("abc")).toBe("3/a/abc");
		expect(cratesIndexPath("Serde")).toBe("se/rd/serde");
	});

	it("passes on the pinned version's cksum and fails on mismatch", async () => {
		const lines = (bytes: Uint8Array) =>
			[
				JSON.stringify({
					name: "serde",
					vers: "1.0.0",
					deps: [],
					cksum: hex("sha256", OTHER),
					features: {},
					yanked: false,
				}),
				JSON.stringify({
					name: "serde",
					vers: "1.0.1",
					deps: [],
					cksum: hex("sha256", bytes),
					features: {},
					yanked: false,
				}),
			].join("\n");
		const h = harness();
		h.transport.on("GET", "https://index.crates.io/se/rd/serde", {
			body: lines(TARBALL),
		});
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:cargo/serde@1.0.1",
					ecosystem: "cargo",
				}),
			),
		).toEqual([]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:cargo/serde@1.0.0",
					ecosystem: "cargo",
				}),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:cargo/serde@9.9.9",
					ecosystem: "cargo",
				}),
			),
		).toEqual([ARTIFACT_REASON.registryNotFound]);
	});
});

describe("RubyGems sha", () => {
	it("passes on the version's sha and fails on mismatch", async () => {
		const h = harness();
		h.transport.on(
			"GET",
			"https://rubygems.org/api/v2/rubygems/rack/versions/3.1.8.json",
			json(200, {
				name: "rack",
				version: "3.1.8",
				sha: hex("sha256", TARBALL),
			}),
		);
		h.transport.on(
			"GET",
			"https://rubygems.org/api/v2/rubygems/nokogiri/versions/1.16.0.json?platform=x86_64-linux",
			json(200, { sha: hex("sha256", OTHER) }),
		);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:gem/rack@3.1.8",
					ecosystem: "rubygems",
				}),
			),
		).toEqual([]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:gem/nokogiri@1.16.0?platform=x86_64-linux",
					ecosystem: "rubygems",
				}),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});
});

describe("fail-closed registry behaviour", () => {
	it("never consults a registry for an unregistered ecosystem", async () => {
		const h = harness();
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:hex/phoenix@1.7.0",
					ecosystem: "hex",
				}),
			),
		).toEqual([ARTIFACT_REASON.ecosystemUnsupported]);
		expect(h.transport.requests).toEqual([]);
	});

	it("maps unreachable, erroring and missing registries to typed refusals", async () => {
		const h = harness();
		h.transport.route((request) => {
			if (request.url.includes("/down/")) throw new Error("ECONNREFUSED");
			return request.url.includes("/flaky/")
				? { status: 503, headers: {}, body: "" }
				: undefined;
		});
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:gem/down@1.0.0",
					ecosystem: "rubygems",
				}),
			),
		).toEqual([ARTIFACT_REASON.registryUnavailable]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:gem/flaky@1.0.0",
					ecosystem: "rubygems",
				}),
			),
		).toEqual([ARTIFACT_REASON.registryUnavailable]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "pkg:gem/absent@1.0.0",
					ecosystem: "rubygems",
				}),
			),
		).toEqual([ARTIFACT_REASON.registryNotFound]);
	});

	it("git and http artifacts verify only through a stored copy", async () => {
		const h = harness();
		const git = artifact({
			digest: digestOf(TARBALL),
			coordinate:
				"https://git.example.com/acme/api.git@0123456789abcdef0123456789abcdef01234567",
			ecosystem: "git",
			kind: ArtifactKind.SOURCE_TREE,
		});
		expect(await codes(h, git)).toEqual([ARTIFACT_REASON.unverifiable]);
		await h.artifacts.put(
			TARBALL,
			{
				name: "src",
				kind: ArtifactKind.SOURCE_TREE,
				mediaType: "application/x-tar",
			},
			context(),
		);
		expect(await codes(h, git)).toEqual([]);
	});

	it("reports every failing artifact, not just the first", async () => {
		const h = harness();
		const outcome = await h.verifier.verify(
			manifestOf(
				artifact({
					name: "a",
					digest: digestOf(TARBALL),
					coordinate: "pkg:hex/a@1",
					ecosystem: "hex",
				}),
				artifact({
					name: "b",
					digest: digestOf(OTHER),
					coordinate: `store://memory/${digestOf(OTHER)}`,
					ecosystem: "store",
				}),
			),
			context(),
		);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(
				outcome.reasons.map((reason) => [reason.subject, reason.code]),
			).toEqual([
				["a", ARTIFACT_REASON.ecosystemUnsupported],
				["b", ARTIFACT_REASON.missing],
			]);
			expect(outcome.reasons.every((reason) => reason.remediation !== "")).toBe(
				true,
			);
		}
		expect(
			h.telemetry.count("hobo.cd.artifact.verify", {
				outcome: ARTIFACT_REASON.missing,
			}),
		).toBe(1);
	});
});
