import { createHash, randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	DiscoveredArtifactRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import type { ApplicationDelivery } from "@hobo/cd-core/compose";
import { parseRelease, releaseId } from "@hobo/cd-core/freight";
import { APPLICATION_DECLARATION_HASH } from "@hobo/cd-core/ingest";
import {
	CI_RESULT_EVENT,
	createGitDriver,
	createHttpIndexDriver,
	type HttpIndexResolution,
} from "@hobo/cd-core/sources";
import type { HttpTransport } from "@hobo-labs/core";
import { parseManifest, serializeManifest } from "@hobo-labs/sdk";
import type {
	ApplicationSource,
	ApplicationSources,
} from "../../src/cd-release-sources.js";
import { openCdRuntime } from "../../src/cd-runtime.js";
import fixture from "../fixtures/cd-application-inputs.json" with {
	type: "json",
};

const archive = Buffer.from(fixture.archive, "base64");
const digest = sha256Digest(archive);
const hash = (text: string) => sha256Digest(Buffer.from(text));
const release = parseRelease(JSON.stringify(fixture.release));
if (!release.ok) throw new Error("Input fixture is not a release");
const version = "1.0.0";
const web = "web";
const plain = Buffer.from(
	serializeManifest(
		parseManifest({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "application", version: "1" },
			resources: {
				application: { type: "data.v1", port: "hobo:hobo.application/v1" },
			},
		}),
	),
);
const instant = Date.UTC(2026, 10, 1, 9, 31);
const app = release.value;
const issued = fixture.signature;
const output = {
	key: web,
	path: "site.tgz",
	encoding: "archive" as const,
	statement: Buffer.from(issued.dsseEnvelope.payload, "base64"),
	bundle: Buffer.from(JSON.stringify(issued)),
};
const reference = hash("approved release input");
const repository = "https://github.com/acme/api";
const workflow = ".github/workflows/release.yml";
const ref = "refs/tags/v1.4.0";
const issuer = "https://token.actions.githubusercontent.com";
const registry = "https://registry.example.org";
const npm = "https://packages.example.org/team";
const repo = "https://git.example.org/shop.git";
const asset = fixture.location;
const mediaType = "application/gzip";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const artifactType = "application/vnd.example.web.v1";
const root = hash(fixture.document);
const media = "application/vnd.dev.sigstore.bundle.v0.3+json";
const signed = JSON.stringify(fixture.bundle);
const descriptor = (text: string, type: string) => ({
	digest: hash(text),
	size: Buffer.byteLength(text),
	mediaType: type,
});
const referrer = JSON.stringify({
	schemaVersion: 2,
	mediaType: manifestType,
	artifactType: media,
	subject: { ...descriptor(fixture.document, manifestType), artifactType },
	layers: [descriptor(signed, media)],
});
const ociBase = `${registry}/v2/team/shop`;
const blobUrl = `${npm}/shop/-/shop-1.0.0.tgz`;
const dist = {
	tarball: blobUrl,
	integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
};
const routes = new Map([
	[
		`${npm}/shop`,
		JSON.stringify({
			name: "shop",
			versions: { [version]: { name: "shop", version, dist } },
		}),
	],
	[blobUrl, archive.toString("latin1")],
	[`${ociBase}/manifests/${root}`, fixture.document],
	[
		`${ociBase}/referrers/${root}`,
		JSON.stringify({
			manifests: [
				{ ...descriptor(referrer, manifestType), artifactType: media },
			],
		}),
	],
	[`${ociBase}/manifests/${hash(referrer)}`, referrer],
	[`${ociBase}/blobs/${hash(signed)}`, signed],
	[`${ociBase}/blobs/${hash("{}")}`, "{}"],
	[`${ociBase}/blobs/${digest}`, archive.toString("latin1")],
]);
export const published = {
	routes,
	archive,
	fixture,
	digest,
	repository,
	dist,
	version,
	mediaType,
	plain,
};
type Family = ApplicationSource["kind"] | "ci";
export async function releaseFixture(
	home: string,
	family: Family,
	directory = false,
	transfer?: (url: string, init?: RequestInit) => Promise<Response>,
) {
	const selected = directory ? fixture.directory : fixture;
	const enrolled = parseRelease(JSON.stringify(selected.release));
	const content = parseDigest(selected.release.members[0]?.content ?? "");
	if (!enrolled.ok || !content) throw new Error("broken release fixture");
	const pinned = enrolled.value;
	const proof = {
		statement: Buffer.from(selected.signature.dsseEnvelope.payload, "base64"),
		bundle: Buffer.from(JSON.stringify(selected.signature)),
	};
	const evidence = [sha256Digest(proof.bundle), sha256Digest(proof.statement)];
	const state = {
		referenceOnly: false,
		mismatchedReference: false,
		operations: 0,
		offline: false,
		authorized: true,
		clock: instant,
		indexReads: 0,
		failures: 0,
		candidates: [] as string[],
	};
	function access() {
		state.operations++;
		if (state.offline) throw new Error("upstream unavailable");
	}
	const http: HttpTransport = async (request) => {
		access();
		if (transfer) {
			const response = await transfer(request.url, {
				method: request.method,
				...(request.headers ? { headers: request.headers } : undefined),
				...(request.body
					? { body: Buffer.from(request.body, "latin1") }
					: undefined),
			});
			return {
				status: response.status,
				headers: Object.fromEntries(response.headers),
				body: Buffer.from(await response.arrayBuffer()).toString("latin1"),
			};
		}
		const command = request.body ?? "";
		const git = selected.git;
		const body = request.url.startsWith(repo)
			? request.method === "GET"
				? git.hello
				: command.includes("command=ls-refs")
					? git.refs
					: command.includes("filter blob:limit=")
						? git.body
						: git.metadata
			: routes.get(request.url);
		if (body === undefined) throw new Error("unexpected route");
		return { status: 200, headers: {}, body };
	};
	const httpIndexResolution: HttpIndexResolution = {
		approvedPaths: ["https://cdn.example.org/output/"],
		trustedDigest: async (request) =>
			request.url === asset ? digest : undefined,
		transport: {
			resolve: async () => ["93.184.216.34"],
			get: async ({ url }) => {
				access();
				if (transfer) return transfer(url);
				if (url === "https://cdn.example.org/output/index.json") {
					state.indexReads++;
					if (state.indexReads > 1) return new Response(null, { status: 304 });
					return Response.json(
						[{ version, url: asset, digest, size: archive.length, mediaType }],
						{ headers: { etag: '"v1"' } },
					);
				}
				if (url !== asset) return new Response(null, { status: 404 });
				state.candidates.push(url);
				if (state.failures > 0) {
					state.failures--;
					return new Response(null, {
						status: 429,
						headers: { "retry-after": "37" },
					});
				}
				return new Response(archive, {
					headers: {
						"content-type": mediaType,
						"content-length": String(archive.length),
					},
				});
			},
		},
	};
	const artifact = create(ArtifactRefSchema, {
		name: web,
		kind: ArtifactKind.PACKAGE,
		digest,
		sizeBytes: BigInt(archive.length),
		mediaType,
		coordinate: asset,
		ecosystem: "http",
	});
	const signal = new AbortController().signal;
	const select: ApplicationSources["select"] = async (pin, key, ctx) => {
		if (
			!state.authorized ||
			pin !== reference ||
			key !== web ||
			ctx.tenant !== "local"
		)
			return;
		const source = "shop";
		switch (family) {
			case "https":
				return {
					kind: family,
					selection: {
						source,
						name: web,
						url: asset,
						version,
						digest,
						size: archive.length,
						mediaType,
					},
				};
			case "npm":
				return {
					kind: family,
					source,
					version,
					digest,
					subscription: create(SubscriptionRecordSchema, {
						name: web,
						kind: SubscriptionKind.PACKAGE_REGISTRY,
						locator: `${npm}|shop`,
						ecosystem: "npm",
						selection: SelectionStrategy.SEMVER,
					}),
				};
			case "oci":
				return {
					kind: family,
					selection: { kind: "artifact", artifactType, mediaType },
					input: {
						source,
						subscription: create(SubscriptionRecordSchema, {
							kind: SubscriptionKind.OCI_REPOSITORY,
							name: web,
							locator: "registry.example.org/team/shop",
						}),
						artifact: create(DiscoveredArtifactRecordSchema, {
							source,
							subscription: web,
							version,
							artifact: {
								name: web,
								kind: ArtifactKind.PACKAGE,
								digest: root,
								coordinate: `registry.example.org/team/shop@${root}`,
								mediaType: manifestType,
								ecosystem: "oci",
							},
						}),
						signal,
					},
				};
			case "git": {
				const input = {
					source,
					subscription: create(SubscriptionRecordSchema, {
						kind: SubscriptionKind.GIT_REPOSITORY,
						name: web,
						locator: repo,
						branch: "main",
					}),
					signal,
				};
				const found = await createGitDriver({ http }).discover(input, ctx);
				if (!found.ok || !found.value.artifacts[0]) return;
				return {
					kind: family,
					releaseId: selected.id,
					input: { ...input, artifact: found.value.artifacts[0] },
					selection: directory
						? { kind: "directory", path: ".", release: pinned }
						: { kind: "declaration", path: "release.json" },
					evidence: {
						proof: async (item) =>
							directory || item.digest === digest ? proof : undefined,
						external: async (url, expected) =>
							url === asset && expected === digest
								? {
										driver: createHttpIndexDriver({
											http,
											httpIndexResolution,
										}),
										input: {
											source,
											subscription: create(SubscriptionRecordSchema, {
												kind: SubscriptionKind.HTTP_INDEX,
												name: web,
												locator: asset,
											}),
											signal,
											artifact: create(DiscoveredArtifactRecordSchema, {
												source,
												subscription: web,
												version,
												artifact,
											}),
										},
									}
								: undefined,
					},
				};
			}
			case "s3":
				return {
					kind: family,
					location: {
						endpoint: "https://objects.example.test",
						bucket: "publisher-outputs",
						account: "111122223333",
						region: "us-east-1",
						prefix: "shop/",
						credentialRef: "owner://PUBLISHER_READ",
					},
					selection: { key: "shop/site.tgz", versionId: "saved", digest },
					access: {
						authorize: async (location) =>
							location.account === "111122223333" &&
							location.prefix === "shop/",
						fetch: async (url, init) => {
							access();
							if (transfer) return transfer(String(url), init);
							if (
								new URL(String(url)).searchParams.get("versionId") !== "saved"
							)
								return new Response(null, { status: 404 });
							return new Response(archive, {
								headers: {
									"content-type": mediaType,
									"x-amz-version-id": "saved",
								},
							});
						},
					},
				};
			case "github": {
				const metadata = {
					id: 10,
					tag_name: "v1",
					draft: false,
					prerelease: false,
					immutable: true,
				};
				const body = {
					id: 72,
					name: "site.tgz",
					state: "uploaded",
					size: archive.length,
					digest,
				};
				return {
					kind: family,
					pin: {
						asset: {
							releaseId: "10",
							assetId: "72",
							tag: "v1",
							repositoryId: "42",
							immutable: true,
							prerelease: false,
							draft: false,
							name: "site.tgz",
							size: archive.length,
							publishedDigest: digest,
						},
						digest,
					},
					binding: {
						credentialRef: "github-app://north/shop",
						repositoryId: "42",
						installationId: 90,
						resolveInstallation: async (credentialRef) => ({
							credentialRef,
							installationId: 90,
							contents: "read",
							token: randomUUID(),
						}),
						fetchImpl: async (url, init) => {
							access();
							if (transfer) return transfer(String(url), init);
							switch (
								String(url).replace(
									"https://api.github.com/repos/north/shop",
									"",
								)
							) {
								case "":
									return Response.json({ id: 42, full_name: "north/shop" });
								case "/releases/10":
									return Response.json(metadata);
								case "/releases/10/assets?per_page=100&page=1":
									return Response.json([body]);
								case "/releases/assets/72":
									return new Response(archive);
								default:
									return new Response(null, { status: 404 });
							}
						},
					},
				};
			}
			case "ci":
				return;
		}
	};
	const delivery: ApplicationDelivery = {
		release: app,
		runId: "run-12",
		attempt: 2,
		declarationPath: "declaration.json",
		declarationHash: APPLICATION_DECLARATION_HASH,
		outputs: [output],
		source:
			family === "ci" ? { kind: "ci" } : { kind: "repository", reference },
	};
	const observed = await openCdRuntime({
		home,
		cwd: home,
		env: {},
		simulate: !transfer,
		http,
		now: () => state.clock,
		trustPolicy: {
			sigstore: { trustedRoot: fixture.trustedRoot, issuers: [issuer] },
		},
		credentials: {
			async resolve(locator) {
				if (locator !== "owner://PUBLISHER_READ")
					throw new Error("unexpected credential");
				return { accessKeyId: "AKIDEXAMPLE", secretAccessKey: randomUUID() };
			},
		},
		applicationSources: {
			httpIndexResolution,
			select,
			policy: {
				version: hash("v1"),
				required: "producer-verified",
				repository,
				workflow,
				ref,
				issuer,
				builderId: "https://github.com/actions/runner/github-hosted",
				signerIdentity: `${repository}/${workflow}@${ref}`,
				maxAgeMs: 300000,
				clockSkewMs: 0,
			},
			verifyReleaseSelection: async (value, ctx) => {
				if (
					ctx.tenant !== "local" ||
					!state.authorized ||
					releaseId(value.release) !== selected.id ||
					value.selection.kind !== "manifest" ||
					value.bindings.length !== 1 ||
					value.bindings[0]?.key !== web
				)
					return false;
				if (!state.referenceOnly) {
					for (const [name, bytes] of Object.entries(proof)) {
						const ref = await runtime.cd.artifacts.put(
							bytes,
							{
								name,
								kind: ArtifactKind.PACKAGE,
								mediaType: "application/json",
							},
							ctx,
						);
						if (ref.digest !== sha256Digest(bytes)) return false;
					}
				}
				return true;
			},
			authorize: async (req, ctx) =>
				ctx.tenant === "local" && req.source === "shop" && state.authorized,
			allowsOrigin: (origin) =>
				[registry, new URL(repo).origin, new URL(asset).origin].includes(
					origin,
				),
			retention: {
				residency: "west",
				revalidate: async ({ source }) => {
					access();
					return {
						ok: true,
						value: {
							...source,
							origin: state.mismatchedReference
								? hash("foreign")
								: source.origin,
						},
					};
				},
				receipt: async (id, key) =>
					id === selected.id && key === web
						? {
								destination: "stage",
								source: {
									artifact: { ...artifact, digest: content },
									origin: reference,
									evidence,
								},
							}
						: undefined,
				authorize: async (scope, ctx) =>
					!state.authorized ||
					ctx.tenant !== "local" ||
					scope.destination !== "stage" ||
					scope.origin !== reference ||
					scope.releaseId !== selected.id
						? undefined
						: {
								mode: state.referenceOnly ? "reference" : "mirror",
								origin: reference,
								digest: content,
								signerEvidence: evidence,
								copyAllowed: true,
								residency: "west",
								dependencies: [],
								retention: {
									proof: sha256Digest(proof.bundle),
									expiresAtMs: instant + 120000,
								},
							},
			},
		},
		async *readCiEvents() {
			access();
			if (transfer) {
				const response = await transfer(
					"https://handoff.example.test/run-12/result",
				);
				if (!response.ok) return;
				yield {
					cursor: "1",
					type: CI_RESULT_EVENT,
					data: { detail: await response.text() },
				};
				return;
			}
			yield {
				cursor: "1",
				type: CI_RESULT_EVENT,
				data: {
					detail: JSON.stringify({
						id: delivery.runId,
						repository,
						runAttempt: 2,
						result: {
							id: delivery.runId,
							status: "passed",
							artifacts: [
								{ path: output.path, sha256: digest.slice(7) },
								{
									path: delivery.declarationPath,
									sha256: APPLICATION_DECLARATION_HASH.slice(7),
								},
							],
						},
					}),
				},
			};
		},
		async readCiArtifact(run, path) {
			access();
			if (run !== delivery.runId) return;
			if (transfer) {
				const response = await transfer(
					`https://handoff.example.test/${run}/${path}`,
				);
				if (response.ok) return new Uint8Array(await response.arrayBuffer());
				return;
			}
			if (path === output.path) return archive;
			if (path === delivery.declarationPath) return plain;
			return;
		},
	});
	if (!observed.ok) throw new Error(JSON.stringify(observed.reasons));
	const runtime = observed.value;
	const { cd, ctx } = runtime;
	const adopt = cd.adoptDelivery;
	if (!adopt) throw new Error("release intake not composed");
	return {
		runtime,
		state,
		id: selected.id,
		reference,
		delivery,
		digest,
		submit: () => adopt(delivery, ctx),
	};
}
