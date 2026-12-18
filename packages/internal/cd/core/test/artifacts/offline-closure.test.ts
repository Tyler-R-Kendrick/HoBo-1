import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	FreightOrigin,
	RetentionPolicyRecordSchema,
} from "../../src/_generated/cd_pb.js";
import {
	collectReleaseContent,
	createArtifactStore,
	createArtifactVerifier,
	lookupOfflinePackageSubject,
	type OfflinePackageKind,
	type ReleaseCollectorDeps,
	type ReleaseInventory,
	type ReleaseRetentionDeps,
	type ReleaseStoragePolicy,
	readOfflinePackageClosure,
	sha256Digest,
	verifyReleaseRetention,
} from "../../src/artifacts/index.js";
import { createFreightLedger } from "../../src/freight/index.js";
import { parseRelease } from "../../src/freight/release.js";
import {
	canonicalFileIndex,
	normalizeApplicationRelease,
} from "../../src/ingest/release-normalization.js";
import { manifest } from "../freight/builders.js";
import {
	clock,
	context,
	FakeAuthorizer,
	fid,
	MemoryEventStore,
	RecordingTelemetry,
	TENANT,
} from "../freight/fakes.js";
import { bytesOf, ScriptedTransport } from "./fakes.js";

const kinds: readonly OfflinePackageKind[] = [
	"npm",
	"wit",
	"wasm",
	"oci",
	"bundle",
];

async function harness() {
	const store = new MemoryEventStore();
	const time = clock();
	const ctx = context(time.now);
	const base = { store, tenant: TENANT, now: time.now };
	const artifacts = createArtifactStore({ backend: "memory" }, base);
	const network = new ScriptedTransport();
	const verifier = createArtifactVerifier({
		...base,
		artifacts,
		http: network.http,
	});
	const freight = createFreightLedger({
		...base,
		artifacts: verifier,
		telemetry: new RecordingTelemetry(),
		authorizer: new FakeAuthorizer(),
	});
	const refs = await Promise.all(
		kinds.map((kind) =>
			artifacts.put(
				bytesOf(kind),
				{
					name: kind,
					kind: ArtifactKind.PACKAGE,
					mediaType: "application/octet-stream",
				},
				ctx,
			),
		),
	);
	const [root, ...dependencies] = refs.map((artifact) => artifact.digest);
	if (root === undefined) throw new Error("missing root");
	async function record(labels: Record<string, string> = {}) {
		const result = await freight.record(
			{
				manifest: manifest({
					artifacts: refs,
					provenance: [],
					labels,
					declarationHash: sha256Digest(
						bytesOf(
							Object.keys(labels).length > 0 ? "replacement" : "original",
						),
					),
				}),
				origin: FreightOrigin.MANIFEST,
			},
			ctx,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value.freightId;
	}
	const freightId = await record();
	const request = {
		freightId,
		roots: [root],
		subjects: refs.map((artifact, index) => ({
			digest: artifact.digest,
			kind: kinds[index] ?? "bundle",
			dependencies: index === 0 ? dependencies : [root],
		})),
	};
	return {
		store,
		request,
		read: () =>
			readOfflinePackageClosure({ store, freight, artifacts }, request),
		record,
		freight,
		artifacts,
		network,
		ctx,
		time,
	};
}

async function retainedRelease(
	mode: ReleaseStoragePolicy["mode"],
	directory = false,
) {
	const h = await harness();
	const output = bytesOf("last healthy");
	const files = new Map([
		["index.html", output],
		["app.css", bytesOf("reviewed style")],
	]);
	const archive = directory
		? canonicalFileIndex(
				[...files].map(([path, bytes]) => ({
					path,
					size: bytes.byteLength,
					sha256: sha256Digest(bytes),
				})),
			)
		: bytesOf("archive 2.3.0");
	const digest = sha256Digest(archive);
	const origin = sha256Digest(bytesOf("pinned remote"));
	const evidence = sha256Digest(bytesOf("signer proof"));
	const put = (name: string, bytes: Uint8Array) =>
		h.artifacts.put(
			bytes,
			{
				name,
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/octet-stream",
			},
			h.ctx,
		);
	const artifact = await put("checkout", archive);
	await put("evidence", bytesOf("signer proof"));
	const release = parseRelease(
		JSON.stringify({
			v: 1,
			app: "checkout",
			version: "2.3.0",
			members: [
				{
					key: "web",
					type: "static",
					os: "portable",
					arch: "universal",
					entry: "index.html",
					content: digest,
				},
			],
		}),
	);
	if (!release.ok) throw new Error("release fixture");
	const result = await normalizeApplicationRelease(
		{
			release: release.value,
			memberKey: "web",
			payload: directory
				? { kind: "directory", files }
				: { kind: "archive", bytes: archive },
		},
		{
			tenant: TENANT,
			artifacts: h.artifacts,
			readArchive: async () => ({
				ok: true,
				value: new Map([["index.html", output]]),
			}),
		},
		h.ctx,
	);
	if (!result.ok) throw new Error("normalization failed");
	const normalized = result.value;
	const recorded = await h.freight.record(
		{ manifest: normalized.manifest, origin: FreightOrigin.MANIFEST },
		h.ctx,
	);
	if (!recorded.ok) throw new Error("record failed");
	const source = { artifact, origin, evidence: [evidence] };
	const request = { destination: "east/shop", source, normalized };
	const policy: ReleaseStoragePolicy = {
		mode,
		origin,
		digest,
		signerEvidence: [evidence],
		copyAllowed: true,
		residency: "east",
		dependencies: [h.request],
	};
	const deps: ReleaseRetentionDeps = {
		...h,
		tenant: TENANT,
		residency: "east",
		authorize: async (scope, ctx) =>
			scope.app === "checkout" &&
			scope.destination === "east/shop" &&
			scope.releaseId === normalized.releaseId &&
			ctx.tenant === TENANT
				? policy
				: undefined,
	};
	const check = (overrides: Partial<ReleaseRetentionDeps> = {}) =>
		verifyReleaseRetention({ ...deps, ...overrides }, request, h.ctx);
	return {
		...h,
		archive,
		output,
		digest,
		evidence,
		put,
		source,
		policy,
		deps,
		releaseRequest: request,
		check,
	};
}

describe("release storage policy", () => {
	it("reconstructs a loose directory from every pinned file without a separate archive", async () => {
		const h = await retainedRelease("mirror", true);
		await h.artifacts.delete(h.digest, "virtual index", h.ctx);
		const request = h.releaseRequest;
		expect(request.normalized.archiveDigest).toBeUndefined();
		expect(request.normalized.treeDigest).toBe(h.digest);
		const restored = await h.check();
		if (!restored.ok) throw new Error("expected verified file closure");
		expect(restored.value.digest).toBe(h.digest);
		expect(restored.value.digests).not.toContain(h.digest);
		for (const ref of request.normalized.manifest.artifacts) {
			expect(restored.value.digests).toContain(ref.digest);
			expect(
				(
					await h.check({
						artifacts: {
							get: async (key) =>
								key === ref.digest ? undefined : h.artifacts.get(key),
						},
					})
				).ok,
			).toBe(false);
		}
		for (const wrong of [
			sha256Digest(h.output),
			sha256Digest(bytesOf("unrelated")),
		]) {
			const source = {
				...request.source,
				artifact: { ...request.source.artifact, digest: wrong },
			};
			const deps = {
				...h.deps,
				authorize: async () => ({ ...h.policy, digest: wrong }),
			};
			for (const normalized of [
				request.normalized,
				{ ...request.normalized, treeDigest: wrong },
			]) {
				expect(
					await verifyReleaseRetention(
						deps,
						{ ...request, normalized, source },
						h.ctx,
					),
				).toMatchObject({
					ok: false,
					reasons: [{ code: "RECOVERY_UNAVAILABLE" }],
				});
			}
		}
	});

	it("recovers the prior mirror without upstream and checks every output, archive, dependency and signer", async () => {
		const h = await retainedRelease("mirror");
		let upstream = 0;
		const recovery = await h.check({
			revalidate: async () => {
				upstream++;
				throw new Error("offline");
			},
		});
		if (!recovery.ok) throw new Error("expected recovery");
		const expected = [
			...h.releaseRequest.normalized.manifest.artifacts.map(
				(item) => item.digest,
			),
			...h.request.subjects.map((item) => item.digest),
			h.digest,
			h.evidence,
		].sort();
		expect(recovery.value).toMatchObject({
			mode: "mirror",
			offline: true,
			digests: expected,
		});
		expect(upstream).toBe(0);
		expect(h.network.requests).toEqual([]);
		expect(await h.artifacts.get(sha256Digest(h.output))).toEqual(h.output);
		for (const corrupt of expected) {
			const check = await h.check({
				artifacts: {
					get: async (key) =>
						key === corrupt ? bytesOf("corrupt") : h.artifacts.get(key),
				},
			});
			expect(check.ok).toBe(false);
		}
		await h.artifacts.delete(
			sha256Digest(bytesOf("wit")),
			"lost dependency",
			h.ctx,
		);
		expect(await h.check()).toMatchObject({
			ok: false,
			reasons: [{ code: "RECOVERY_UNAVAILABLE" }],
		});
	});

	it("revalidates an evicted cache exactly once and rejects stale or missing readback", async () => {
		const h = await retainedRelease("cache");
		let fetched = 0;
		const revalidate = async () => {
			fetched++;
			await h.put("checkout", h.archive);
			return { ok: true, value: h.source } as const;
		};
		expect(await h.check({ revalidate })).toMatchObject({
			ok: true,
			value: { offline: false },
		});
		expect(fetched).toBe(0);
		await h.artifacts.delete(h.digest, "cache eviction", h.ctx);
		expect((await h.check()).ok).toBe(false);
		expect(
			(
				await h.check({
					revalidate: async () => ({ ok: true, value: h.source }),
				})
			).ok,
		).toBe(false);
		expect(
			(
				await h.check({
					revalidate: async () => ({
						ok: true,
						value: { ...h.source, origin: h.evidence },
					}),
				})
			).ok,
		).toBe(false);
		expect((await h.check({ revalidate })).ok).toBe(true);
		expect(fetched).toBe(1);
	});

	it("keeps only the pinned remote proof and never promises offline reference recovery", async () => {
		const h = await retainedRelease("reference");
		const retention = {
			proof: h.evidence,
			expiresAtMs: h.ctx.now() + 1,
		};
		const authorize = async () => ({
			...h.policy,
			copyAllowed: false,
			retention,
		});
		expect(await h.check()).toMatchObject({
			ok: false,
			reasons: [{ code: "RECOVERY_UNAVAILABLE" }],
		});
		const artifacts = {
			get: async () => {
				throw new Error("no local copy");
			},
		};
		expect(await h.check({ authorize, artifacts })).toMatchObject({
			ok: true,
			value: {
				mode: "reference",
				origin: h.source.origin,
				digest: h.digest,
				retention,
				offline: false,
				digests: [],
			},
		});
		h.time.advance(1);
		expect((await h.check({ authorize })).ok).toBe(false);
	});

	it("refuses cross-tenant or cross-destination reuse, lost access, forbidden copies, residency drift and retired inputs", async () => {
		const h = await retainedRelease("mirror");
		const denied = { ok: false, reasons: [{ code: "REVOKED" }] };
		expect(await h.check({ tenant: "south" })).toMatchObject(denied);
		expect(
			await verifyReleaseRetention(
				h.deps,
				{ ...h.releaseRequest, destination: "west/shop" },
				h.ctx,
			),
		).toMatchObject(denied);
		expect(
			await h.check({
				authorize: async () => ({ ...h.policy, copyAllowed: false }),
			}),
		).toMatchObject(denied);
		expect(await h.check({ residency: "west" })).toMatchObject(denied);
		expect(
			await h.check({
				authorize: async () => ({ ...h.policy, signerEvidence: [h.digest] }),
			}),
		).toMatchObject({
			ok: false,
			reasons: [{ code: "INSUFFICIENT_EVIDENCE" }],
		});
		let grants = 1;
		expect(
			await h.check({
				authorize: async () => (grants-- > 0 ? h.policy : undefined),
			}),
		).toMatchObject(denied);
		h.time.advance(60_000);
		await h.freight.retire(
			create(RetentionPolicyRecordSchema, {
				bindle: "checkout",
				keepUnpromotedMs: 1n,
			}),
			h.ctx,
		);
		expect((await h.check()).ok).toBe(false);
	});

	it("rechecks all active Sets, promotion pins and rollback holds at deletion in twenty schedules", async () => {
		let schedules = 0;
		for (let promote = 1; promote <= 5; promote++) {
			for (let rollback = 1; rollback <= 5; rollback++) {
				if (promote === rollback) continue;
				const h = await harness();
				const shared = sha256Digest(bytesOf("npm"));
				const active = sha256Digest(bytesOf("wit"));
				const promoted = sha256Digest(bytesOf("wasm"));
				const held = sha256Digest(bytesOf("oci"));
				const expired = sha256Digest(bytesOf("bundle"));
				const closures = new Map([
					["active", [active, shared]],
					["promoting", [promoted]],
					["rollback", [held]],
					["old", [expired, shared]],
				]);
				let reads = 0;
				const inventory = async (): Promise<ReleaseInventory> => ({
					tenant: TENANT,
					closures,
					activeSets: [["active"]],
					rollbackHolds: reads >= rollback ? ["rollback"] : [],
					retention: {
						nowMs: h.ctx.now(),
						policy: {
							bindle: "shop",
							keepPerCamp: 1,
							keepUnpromotedMs: 1,
							legalHoldLabels: [],
						},
						candidates: [...closures.keys()].map((freightId) => ({
							freightId,
							bindle: "shop",
							recordedAtMs: h.ctx.now() - 100,
							labels: {},
						})),
						deployments: [],
						pinned:
							reads >= promote
								? [{ freightId: "promoting", reason: "in-flight-promotion" }]
								: [],
					},
				});
				const deps: ReleaseCollectorDeps = {
					tenant: TENANT,
					inventory,
					artifacts: {
						get: async (key) => {
							reads++;
							return h.artifacts.get(key);
						},
						delete: h.artifacts.delete,
					},
					withExclusiveInventory: async (_, use) => use(await inventory()),
				};
				expect(await collectReleaseContent(deps, h.ctx)).toEqual({
					ok: true,
					value: {
						retainedBytes: 13n,
						reclaimableBytes: 6n,
						deleted: [expired],
					},
				});
				expect(await collectReleaseContent(deps, h.ctx)).toEqual({
					ok: true,
					value: { retainedBytes: 13n, reclaimableBytes: 0n, deleted: [] },
				});
				for (const digest of [active, shared, promoted, held])
					expect(await h.artifacts.has(digest)).toBe(true);
				schedules++;
			}
		}
		expect(schedules).toBe(20);
	});
});

describe("offline package closure", () => {
	it("reads a complete cyclic graph from the local digest store across package classes", async () => {
		const h = await harness();
		const before = await h.read();
		expect(before.ready).toBe(true);
		expect(before.entries.map((entry) => entry.kind).sort()).toEqual(
			[...kinds].sort(),
		);
		h.request.subjects.reverse();
		expect(await h.read()).toEqual(before);
		expect(h.network.requests).toEqual([]);
	});

	it("retains the closure identity after bytes disappear and reports missing dependency descriptions", async () => {
		const h = await harness();
		const before = await h.read();
		const [first] = before.entries;
		if (first === undefined) throw new Error("missing stored artifact");
		await h.artifacts.delete(first.digest, "fixture expiry", h.ctx);
		const offline = await h.read();
		expect(offline.ready).toBe(false);
		expect(offline.closureDigest).toBe(before.closureDigest);
		expect(lookupOfflinePackageSubject(offline, first.digest)?.state).toBe(
			"unavailable",
		);
		const unknown = sha256Digest(bytesOf("missing child"));
		h.request.subjects
			.find((subject) => subject.digest === h.request.roots[0])
			?.dependencies.push(unknown);
		expect(lookupOfflinePackageSubject(await h.read(), unknown)?.state).toBe(
			"missing-description",
		);
	});

	it("invalidates available bytes when Freight is explicitly replaced, expired, or withdrawn", async () => {
		const replaced = await harness();
		await replaced.record({
			"hobo.cd/replaces-freight": replaced.request.freightId,
		});
		expect(
			(await replaced.read()).entries.every(
				(entry) => entry.state === "replaced",
			),
		).toBe(true);

		const expired = await harness();
		expired.time.advance(60_000);
		await expired.freight.retire(
			create(RetentionPolicyRecordSchema, {
				bindle: "shop",
				keepUnpromotedMs: 1n,
			}),
			expired.ctx,
		);
		expect(
			(await expired.read()).entries.every(
				(entry) => entry.state === "expired",
			),
		).toBe(true);

		const withdrawn = await harness();
		const result = await withdrawn.freight.yank(
			fid(withdrawn.request.freightId),
			"fixture yank",
			withdrawn.ctx,
		);
		expect(result.ok).toBe(true);
		expect(
			(await withdrawn.read()).entries.every(
				(entry) => entry.state === "withdrawn",
			),
		).toBe(true);
	});
});
