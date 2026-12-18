import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { declareLatin1Transport } from "@hobo/cloud-oci-registry";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { HttpTransport, ResourceMutationJournal } from "@hobo-labs/core";
import { expect, it } from "vitest";
import {
	type AppleBuildHost,
	appleBuildTarget,
	distributionTarget,
	publishNative,
	reconcileAppleBuild,
} from "../src/cd-native.js";
import { bindAppleObservation } from "../src/cd-native-release-bindings.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import type { JsonValue } from "../src/json.js";

const now = Date.parse("2026-12-01T00:00:00Z");
const entry = Buffer.from([80, 75, 3, 4, 0, 255, 127, 248]);
const digest = sha256Digest(entry);
const signingEvidenceDigest = sha256Digest(Buffer.from("signing evidence"));
const target = {
	issuerId: "67fca81f-07f1-4ee6-b8d3-391fabde420b",
	teamId: "APPLETEAM1",
	appId: "123456",
	bundleId: "org.example.checkout",
	platform: "IOS",
	marketingVersion: "2.4.0",
	build: "42",
	audience: "internal",
	internalGroup: "qa",
	credentialRef: "owner://TESTFLIGHT",
} as const;
const existing = { ...target, buildId: "build-42" };
const upload = {
	...target,
	mode: "upload" as const,
	digest,
	signingEvidenceDigest,
	uploadHosts: ["upload.apple.com"],
};
const provider = { id: existing.buildId, type: "builds" };
const binding = {
	tenant: "north",
	camp: "east/shop",
	issuerId: target.issuerId,
	teamId: target.teamId,
	credentialRef: target.credentialRef,
	appId: target.appId,
};
function response(value: JsonValue, status = 200) {
	return {
		status,
		headers: { "retry-after": "17" },
		body: JSON.stringify(value),
	};
}
function fixture() {
	const state = {
		assigned: true,
		uploaded: false,
		hasBuild: true,
		lostUpload: false,
		lostAssignment: false,
		throttle: false,
		delayUpload: false,
		processingState: "VALID",
		expired: false,
		compliance: false as boolean | null,
		internal: true,
		ambiguous: false,
		foreignPage: false,
		wrongDigest: false,
		platform: "IOS",
		bundleId: target.bundleId as string,
		buildId: provider.id as string,
		version: target.marketingVersion as string,
		transferUrl: "https://upload.apple.com/part",
		invalidSigner: false,
		transfers: 0,
		assignments: 0,
		uploads: 0,
		calls: 0,
		claims: [] as string[],
		isolated: true,
	};
	const transport: HttpTransport = async (call) => {
		state.calls++;
		const url = new URL(call.url);
		const path = url.pathname;
		const next = new URL(call.url);
		next.searchParams.set("cursor", "next");
		const paged = url.searchParams.get("cursor") === "next";
		if (url.hostname === "upload.apple.com") {
			state.transfers++;
			state.isolated &&=
				!call.headers.authorization &&
				Buffer.from(call.body ?? "", "latin1").equals(entry);
			return response({});
		}
		state.isolated &&=
			url.hostname === "api.appstoreconnect.apple.com" &&
			call.headers.authorization === "Bearer test";
		if (path === "/v1/apps/123456")
			return response({
				data: {
					type: "apps",
					id: target.appId,
					attributes: { bundleId: state.bundleId },
				},
			});
		if (path === "/v1/betaGroups/qa")
			return response({
				data: {
					id: "qa",
					attributes: { isInternalGroup: state.internal },
					relationships: { app: { data: { id: target.appId } } },
				},
			});
		if (path === "/v1/betaGroups/qa/relationships/builds") {
			if (call.method === "POST") {
				state.assignments++;
				state.assigned = true;
				if (state.lostAssignment) throw new Error("assignment response lost");
				return response(null, 204);
			}
			if (!paged)
				return response({
					data: [{ type: "builds", id: "previous" }],
					links: {
						next: state.foreignPage
							? "https://foreign.invalid/path"
							: next.href,
					},
				});
			return response({ data: state.assigned ? [provider] : [] });
		}
		if (path === "/v1/builds") {
			if (!state.hasBuild && !state.uploaded) return response({ data: [] });
			if (!paged)
				return response({
					data: state.ambiguous ? [provider] : [],
					links: { next: next.href },
				});
			return response({ data: [{ ...provider, id: state.buildId }] });
		}
		if (path === `/v1/builds/${provider.id}`)
			return response({
				data: {
					...provider,
					attributes: {
						version: "42",
						processingState: state.processingState,
						expired: state.expired,
						expirationDate: "2027-01-01T00:00:00Z",
						usesNonExemptEncryption: state.compliance,
					},
					relationships: {
						app: { data: { id: target.appId, type: "apps" } },
						preReleaseVersion: {
							data: { type: "preReleaseVersions", id: "release" },
						},
					},
				},
				included: [
					{
						type: "preReleaseVersions",
						id: "release",
						attributes: { version: state.version, platform: state.platform },
					},
				],
			});
		if (path === "/v1/apps/123456/buildUploads") {
			if (state.throttle) return response({}, 429);
			return response({
				data:
					state.uploaded && !state.delayUpload
						? [
								{
									id: "upload",
									attributes: {
										cfBundleVersion: target.build,
										cfBundleShortVersionString: target.marketingVersion,
										platform: "IOS",
										state: { state: "COMPLETE" },
									},
									relationships: {
										assetFile: { data: { id: "file" } },
										build: { data: { id: provider.id } },
									},
								},
							]
						: [],
			});
		}
		if (path === "/v1/buildUploads") {
			state.uploads++;
			state.isolated &&= state.claims.includes("upload");
			return response({ data: { type: "buildUploads", id: "upload" } });
		}
		if (path === "/v1/buildUploadFiles")
			return response({
				data: {
					type: "buildUploadFiles",
					id: "file",
					attributes: {
						uploadOperations: [
							{
								method: "PUT",
								url: state.transferUrl,
								offset: 0,
								length: entry.length,
								requestHeaders: [],
							},
						],
					},
				},
			});
		if (path === "/v1/buildUploadFiles/file") {
			if (call.method === "PATCH") {
				state.uploaded = true;
				if (state.lostUpload) throw new Error("upload reply lost");
			}
			return response({
				data: {
					id: "file",
					attributes: {
						fileSize: entry.length,
						sourceFileChecksums: {
							file: {
								algorithm: "SHA_256",
								hash: state.wrongDigest ? "wrong" : digest.slice(7),
							},
						},
					},
				},
			});
		}
		throw new Error("unexpected transport operation");
	};
	const base = {
		tenant: binding.tenant,
		camp: binding.camp,
		identity: binding,
		environment: "candidate",
		signal: new AbortController().signal,
		write: false,
		now: () => now,
		http: declareLatin1Transport(transport),
		credentials: { resolve: async () => ({ token: "test" }) },
		verifyIpa: async () => ({
			level: "producer-verified" as const,
			digest,
			evidenceDigest: sha256Digest(Buffer.from("proof")),
			expiresAt: now + 1000,
			signing: {
				teamId: state.invalidSigner ? "WRONGTEAM1" : target.teamId,
				platform: target.platform,
				bundleId: target.bundleId,
				marketingVersion: target.marketingVersion,
				build: target.build,
				digest,
				evidenceDigest: signingEvidenceDigest,
				expiresAt: now + 1000,
			},
		}),
		perform: async () => {
			throw new Error("read-only");
		},
	} satisfies AppleBuildHost;
	return { base, state };
}
type TestHost = AppleBuildHost & { mutationJournal: ResourceMutationJournal };
async function withJournal(
	run: (
		state: ReturnType<typeof fixture>["state"],
		restart: () => TestHost,
	) => Promise<void>,
) {
	const { base, state } = fixture();
	state.assigned = false;
	state.hasBuild = false;
	const root = await mkdtemp(join(tmpdir(), "apple-build-"));
	const store = createRuntimeLocalEventStore({
		dataDir: root,
		clock: createManualClock("2026-12-01T00:00:00Z"),
	});
	function restart(): TestHost {
		const journal = createDurableHostingMutationJournal({
			store,
			tenantId: binding.tenant,
			actor: { kind: "service", id: "cd" },
			fenceToken: 1n,
		});
		return {
			...base,
			mutationJournal: journal,
			write: true,
			async perform(operation, provider) {
				const { idempotencyKey: mutationId, requestDigest } = operation;
				const claim = await journal.claim({ mutationId, requestDigest });
				if (
					claim.status === "uncertain" &&
					(await provider.observe()).status !== "accepted"
				)
					return { ok: true, value: { status: "uncertain" } };
				if (claim.status === "claimed") {
					state.claims.push(operation.action);
					try {
						await provider.send();
					} catch {
						await journal.uncertain(mutationId, requestDigest);
						return { ok: true, value: { status: "uncertain" } };
					}
				}
				await journal.acknowledge(mutationId, requestDigest);
				return { ok: true, value: { status: "accepted" } };
			},
		};
	}
	try {
		await run(state, restart);
	} finally {
		await store.close();
		await rm(root, { force: true, recursive: true });
	}
}

it("adopts a processed immutable build by default and reads all internal membership pages without writes", async () => {
	const { base, state } = fixture();
	expect(await reconcileAppleBuild(existing, base)).toEqual({
		state: "available",
		providerRevision: provider.id,
	});
	expect([state.uploads, state.transfers, state.assignments]).toEqual([
		0, 0, 0,
	]);
	expect(state.isolated).toBe(true);
});
it("keeps the signed IPA digest independent from Apple's processed revision and observes assignment separately", async () => {
	await withJournal(async (state, restart) => {
		state.processingState = "PROCESSING";
		const poll = () => reconcileAppleBuild(upload, restart(), entry);
		expect(await poll()).toEqual({ state: "pending", reason: "PROCESSING" });
		expect(await poll()).toEqual({
			state: "pending",
			reason: "PROCESSING",
			uploadedDigest: digest,
			providerRevision: provider.id,
		});
		expect(state.assignments).toBe(0);
		state.processingState = "VALID";
		expect(await poll()).toMatchObject({
			state: "pending",
			reason: "ASSIGNING",
		});
		expect(await poll()).toEqual({
			state: "available",
			uploadedDigest: digest,
			providerRevision: provider.id,
		});
		expect([state.uploads, state.transfers, state.assignments]).toEqual([
			1, 1, 1,
		]);
		expect(state.claims).toEqual(["upload", "assign"]);
		expect(state.isolated).toBe(true);
	});
});
it("recovers two separately lost acknowledgements across five polls with a durable restart, throttling and delayed pages", async () => {
	await withJournal(async (state, restart) => {
		state.lostUpload = true;
		state.lostAssignment = true;
		const poll = () => reconcileAppleBuild(upload, restart(), entry);
		const unknown = { state: "uncertain", reason: "UNKNOWN_OUTCOME" };
		expect(await poll()).toEqual(unknown);
		state.throttle = true;
		expect(await poll()).toEqual({
			state: "pending",
			reason: "THROTTLED",
			retryAfterSeconds: 17,
		});
		state.throttle = false;
		state.delayUpload = true;
		expect(await poll()).toEqual(unknown);
		state.delayUpload = false;
		expect(await poll()).toEqual(unknown);
		expect(await poll()).toEqual({
			state: "available",
			providerRevision: provider.id,
			uploadedDigest: digest,
		});
		expect([state.uploads, state.transfers, state.assignments]).toEqual([
			1, 1, 1,
		]);
	});
});
it("blocks foreign, public, expired, invalid, ambiguous or noncompliant builds before assignment", async () => {
	for (const changes of [
		{ bundleId: "org.other" },
		{ version: "1.0" },
		{ platform: "MAC_OS" },
		{ buildId: "different" },
		{ ambiguous: true },
		{ expired: true },
		{ processingState: "INVALID" },
		{ compliance: null },
		{ internal: false },
		{ foreignPage: true },
	]) {
		const { base, state } = fixture();
		Object.assign(state, changes, { assigned: false });
		expect(await reconcileAppleBuild(existing, base)).toMatchObject({
			state: "blocked",
		});
		expect([state.uploads, state.transfers, state.assignments]).toEqual([
			0, 0, 0,
		]);
		expect(state.isolated).toBe(true);
	}
	const { base, state } = fixture();
	expect(
		appleBuildTarget.safeParse({ ...existing, audience: "public" }).success,
	).toBe(false);
	expect(
		await reconcileAppleBuild({ ...existing, teamId: "WRONGTEAM1" }, base),
	).toEqual({ state: "blocked", reason: "WRONG_TARGET" });
	expect(
		await reconcileAppleBuild(existing, { ...base, tenant: "south" }),
	).toEqual({ state: "blocked", reason: "WRONG_TARGET" });
	expect(state.calls).toBe(0);
});
it("refuses invalid signing, changed input, foreign transfer hosts and mismatched provider bytes", async () => {
	await withJournal(async (state, restart) => {
		state.invalidSigner = true;
		expect(await reconcileAppleBuild(upload, restart(), entry)).toEqual({
			state: "blocked",
			reason: "UNTRUSTED_PUBLISHER",
		});
		state.invalidSigner = false;
		expect(
			await reconcileAppleBuild(
				upload,
				restart(),
				Buffer.concat([entry, entry]),
			),
		).toEqual({ state: "blocked", reason: "INTEGRITY_MISMATCH" });
		expect(state.calls).toBe(0);
		state.transferUrl = "https://foreign.invalid/upload";
		expect(await reconcileAppleBuild(upload, restart(), entry)).toMatchObject({
			state: "uncertain",
		});
		expect(state.transfers).toBe(0);
		state.uploaded = true;
		state.wrongDigest = true;
		expect(await reconcileAppleBuild(upload, restart(), entry)).toMatchObject({
			state: "blocked",
		});
		expect(state.assignments).toBe(0);
	});
});

it("requires a fenced operation grant before submitting or assigning and never replaces a build missing signed custody", async () => {
	const { state, base } = fixture();
	state.assigned = false;
	const refused = {
		...base,
		write: true,
		perform: async () => ({ ok: false as const }),
	};
	expect(await reconcileAppleBuild(existing, refused)).toEqual({
		state: "blocked",
		reason: "APPROVAL_REQUIRED",
	});
	expect(await reconcileAppleBuild(upload, refused, entry)).toEqual({
		state: "uncertain",
		reason: "UNKNOWN_OUTCOME",
	});
	state.hasBuild = false;
	expect(await reconcileAppleBuild(upload, refused, entry)).toEqual({
		state: "blocked",
		reason: "APPROVAL_REQUIRED",
	});
	expect([state.uploads, state.transfers, state.assignments]).toEqual([
		0, 0, 0,
	]);
});

it("routes approved internal selections through the native realizer without treating adoption as an IPA transfer", async () => {
	await withJournal(async (state, restart) => {
		state.hasBuild = true;
		const host = restart();
		const delivery = distributionTarget.parse({
			type: "testflight-build",
			selection: existing,
		});
		const spec = {
			kind: "ios" as const,
			platform: "ios" as const,
			version: target.marketingVersion,
			bindle: "checkout",
			schemaVersion: "hobo.application/v1" as const,
			arch: "universal" as const,
			entry: "app.ipa",
			files: ["app.ipa"],
		};
		const release = {
			app: { spec, files: new Map([[spec.entry, entry]]), entry },
			owner: "north",
			freight: digest,
			fence: 1n,
			signal: host.signal,
			write: true,
		};
		await expect(publishNative(delivery, release, host)).rejects.toThrow(
			"authorized matching release",
		);
		const observer = {
			...host,
			appleBuild: {
				...(await bindAppleObservation(host)()),
				tenant: host.tenant,
				now: host.now,
			},
		};
		const read = () =>
			publishNative(delivery, { ...release, write: false }, observer);
		expect(await read()).toBe(false);
		await expect(publishNative(delivery, release, observer)).rejects.toThrow(
			"APPROVAL_REQUIRED",
		);
		expect(state.assignments).toBe(0);
		const authorized = { ...host, appleBuild: host };
		expect(await publishNative(delivery, release, authorized)).toBe(false);
		expect(await publishNative(delivery, release, authorized)).toBe(true);
		expect(await read()).toBe(true);
		expect([state.uploads, state.transfers, state.assignments]).toEqual([
			0, 0, 1,
		]);
	});
});
