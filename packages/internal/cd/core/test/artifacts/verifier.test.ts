// WP3 artifact verifier: store-backed digest checks and the registry digest at
// each coordinate, per ecosystem, against fixtures shaped like the real APIs.
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	type ArtifactRef,
	ArtifactRefSchema,
	FreightManifestRecordSchema,
	FreightSubject,
} from "../../src/_generated/cd_pb.js";
import {
	ARTIFACT_REASON,
	createArtifactStore,
	createArtifactVerifier,
} from "../../src/artifacts/index.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";

import { createStoreOver } from "../../src/artifacts/store.js";
import type { ArtifactStore } from "../../src/ports.js";
import {
	bytesOf,
	context,
	MemoryEventStore,
	pinned,
	RecordingTelemetry,
	ScriptedTransport,
	T0,
	TENANT,
} from "./fakes.js";

const hex = (algorithm: string, bytes: Uint8Array) =>
	createHash(algorithm).update(bytes).digest("hex");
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

it("verifies a digest from an imported registry and refuses empty results or missing registrations", async () => {
	const source = artifact({
		digest: digestOf(TARBALL),
		coordinate: "pkg:campus/api@1",
		ecosystem: "campus",
	});
	const base = { store: new MemoryEventStore(), tenant: TENANT, now: () => T0 };
	const artifacts = createArtifactStore({ backend: "memory" }, base);
	const deps = { ...base, artifacts, http: new ScriptedTransport().http };
	const verify = async (
		registries: NonNullable<
			Parameters<typeof createArtifactVerifier>[0]["registries"]
		>,
	) =>
		createArtifactVerifier({ ...deps, registries }).verify(
			manifestOf(source),
			context(),
		);
	const registered = await verify(
		new Map([
			[
				"campus",
				async () => ({
					ok: true,
					digests: [
						{
							algorithm: "sha256",
							hex: source.digest.slice(7),
							source: "campus registry",
						},
					],
				}),
			],
		]),
	);
	expect(registered.ok).toBe(true);
	const missing = await verify(new Map());
	expect(!missing.ok && missing.reasons[0]?.code).toBe(
		ARTIFACT_REASON.ecosystemUnsupported,
	);
	const unavailable = await verify(
		new Map([
			[
				"campus",
				async () => {
					throw new Error("private transport details");
				},
			],
		]),
	);
	expect(!unavailable.ok && unavailable.reasons[0]?.code).toBe(
		ARTIFACT_REASON.registryUnavailable,
	);
	expect(JSON.stringify(unavailable)).not.toContain(
		"private transport details",
	);
	const empty = await verify(
		new Map([["campus", async () => ({ ok: true, digests: [] })]]),
	);
	expect(!empty.ok && empty.reasons[0]?.code).toBe(
		ARTIFACT_REASON.registryMalformed,
	);
});

describe("store-backed digest check", () => {
	it("verifies an artifact the store holds and that re-hashes to its digest", async () => {
		const h = harness();
		const ref = await h.artifacts.put(
			TARBALL,
			{
				name: "api.wasm",
				kind: ArtifactKind.WASM_COMPONENT,
				mediaType: "application/wasm",
			},
			context(),
		);
		const outcome = await h.verifier.verify(manifestOf(ref), context());
		expect(outcome.ok).toBe(true);
		if (outcome.ok) expect(outcome.value.artifacts[0]?.digest).toBe(ref.digest);
		expect(h.transport.requests).toEqual([]);
		expect(
			h.telemetry.count("hobo.cd.artifact.verify", {
				ecosystem: "store",
				outcome: "verified",
			}),
		).toBe(1);
	});

	it("fails closed when the store lacks the blob, the blob is corrupt, or sizes disagree", async () => {
		const h = harness();
		const missing = artifact({
			digest: digestOf(OTHER),
			coordinate: `store://memory/${digestOf(OTHER)}`,
			ecosystem: "store",
		});
		expect(await codes(h, missing)).toEqual([ARTIFACT_REASON.missing]);
		const ref = await h.artifacts.put(
			TARBALL,
			{
				name: "api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/gzip",
			},
			context(),
		);
		expect(
			await codes(h, create(ArtifactRefSchema, { ...ref, sizeBytes: 3n })),
		).toEqual([ARTIFACT_REASON.sizeMismatch]);
		expect(
			await codes(
				h,
				create(ArtifactRefSchema, {
					...ref,
					coordinate: `store://memory/${digestOf(OTHER)}`,
				}),
			),
		).toEqual([ARTIFACT_REASON.digestMismatch]);
	});

	it("refuses a non-sha256 digest and a coordinate carrying credentials without any network call", async () => {
		const h = harness();
		expect(
			await codes(
				h,
				artifact({
					digest: "md5:abc",
					coordinate: "pkg:npm/left-pad@1.3.0",
					ecosystem: "npm",
				}),
			),
		).toEqual([ARTIFACT_REASON.digestInvalid]);
		expect(
			await codes(
				h,
				artifact({
					digest: digestOf(TARBALL),
					coordinate: "https://bot:hunter2@files.example.com/app.tgz",
					ecosystem: "http",
				}),
			),
		).toEqual([ARTIFACT_REASON.coordinateInvalid]);
		expect(h.transport.requests).toEqual([]);
	});

	it("accepts a Rail Freight manifest, which carries no artifacts", async () => {
		const h = harness();
		const outcome = await h.verifier.verify(
			create(FreightManifestRecordSchema, {
				...manifestOf(),
				subject: FreightSubject.RAIL,
			}),
			context(),
		);
		expect(outcome.ok).toBe(true);
	});
});

describe("WP3 acceptance rows", () => {
	it("Artifact corrupted at rest: detected; promotion blocked", async () => {
		const backend = createMemoryBackend();
		const telemetry = new RecordingTelemetry();
		const deps = {
			store: new MemoryEventStore(),
			tenant: TENANT,
			now: () => T0,
			telemetry,
		};
		const artifacts = createStoreOver(backend, deps);
		const ref = await artifacts.put(
			TARBALL,
			{
				name: "api",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/gzip",
			},
			context(),
		);
		const stored = backend.blobs.get(pinned(ref.digest));
		if (stored) stored[0] = (stored[0] ?? 0) ^ 0xff;
		const verifier = createArtifactVerifier({
			...deps,
			artifacts,
			http: new ScriptedTransport().http,
		});
		const outcome = await verifier.verify(manifestOf(ref), context());
		expect(outcome.ok).toBe(false);
		if (!outcome.ok)
			expect(
				outcome.reasons.map((reason) => [reason.code, reason.subject]),
			).toEqual([[ARTIFACT_REASON.corrupt, "api"]]);
		expect(telemetry.count("hobo.cd.artifact.corrupt")).toBe(1);
	});
});
