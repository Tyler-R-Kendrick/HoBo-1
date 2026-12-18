import { createHash } from "node:crypto";
import {
	ArtifactKind,
	type ArtifactStore,
	CD_EVENTS,
	CD_STREAMS,
	type Digest,
} from "@hobo/cd-core";
import { ARTIFACT_REASON, ArtifactStoreError } from "@hobo/cd-core/artifacts";
import {
	bytesOf,
	context,
	type MemoryEventStore,
	pinned,
	type RecordingTelemetry,
	T0,
} from "@hobo/cd-core/testing/artifacts";
import { describe, expect, it } from "vitest";
export const META = {
	name: "api.wasm",
	kind: ArtifactKind.WASM_COMPONENT,
	mediaType: "application/wasm",
} as const;

export type Harness = {
	store: ArtifactStore;
	events: MemoryEventStore;
	telemetry: RecordingTelemetry;
	corrupt(digest: Digest): void;
};

export async function collect(store: ArtifactStore): Promise<Digest[]> {
	const out: Digest[] = [];
	for await (const digest of store.list(new AbortController().signal))
		out.push(digest);
	return out;
}

export async function rejection(
	promise: Promise<unknown>,
	ErrorType: typeof ArtifactStoreError = ArtifactStoreError,
): Promise<ArtifactStoreError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof ErrorType) return error;
		throw error;
	}
	throw new Error("expected an ArtifactStoreError");
}

export function artifactStoreTests(
	backend: string,
	harness: () => Harness,
	ErrorType: typeof ArtifactStoreError = ArtifactStoreError,
) {
	const checkRejection = (promise: Promise<unknown>) =>
		rejection(promise, ErrorType);
	describe(`artifact store (${backend} backend)`, () => {
		it("addresses bytes by their sha256 digest and returns them intact", async () => {
			const h = harness();
			const bytes = bytesOf("component bytes v1");
			const ref = await h.store.put(bytes, META, context());
			expect(ref.digest).toBe(
				`sha256:${createHash("sha256").update(bytes).digest("hex")}`,
			);
			expect(ref.coordinate).toBe(`store://${backend}/${ref.digest}`);
			expect(ref.ecosystem).toBe("store");
			expect(ref.sizeBytes).toBe(BigInt(bytes.byteLength));
			expect(ref.kind).toBe(ArtifactKind.WASM_COMPONENT);
			const digest = pinned(ref.digest);
			expect(await h.store.get(digest)).toEqual(bytes);
			expect(await h.store.has(digest)).toBe(true);
			expect(await collect(h.store)).toEqual([digest]);
			expect(h.store.backend).toBe(backend);
		});

		it("journals artifact.Stored once per digest however often it is put", async () => {
			const h = harness();
			const first = await h.store.put(bytesOf("same"), META, context());
			await h.store.put(bytesOf("same"), META, context());
			const events = h.events.events(CD_STREAMS.artifact(first.digest));
			expect(events.map((event) => event.type)).toEqual([
				CD_EVENTS.ArtifactStored,
			]);
			expect(events[0]?.data).toMatchObject({
				artifact: { digest: first.digest, ecosystem: "store" },
				backend,
				storedAt: new Date(T0).toISOString(),
			});
			expect(h.telemetry.count("hobo.cd.artifact.stored", { backend })).toBe(1);
		});

		it("Corruption is detected on read", async () => {
			const h = harness();
			const ref = await h.store.put(bytesOf("pristine"), META, context());
			const digest = pinned(ref.digest);
			h.corrupt(digest);
			const error = await checkRejection(h.store.get(digest));
			expect(error.code).toBe(ARTIFACT_REASON.corrupt);
			expect(error.subject).toBe(digest);
			expect(error.remediation).not.toBe("");
			expect(h.telemetry.count("hobo.cd.artifact.corrupt", { backend })).toBe(
				1,
			);
		});

		it("repairs a corrupt blob when the true bytes are put again", async () => {
			const h = harness();
			const bytes = bytesOf("repairable");
			const ref = await h.store.put(bytes, META, context());
			h.corrupt(pinned(ref.digest));
			await h.store.put(bytes, META, context());
			expect(await h.store.get(pinned(ref.digest))).toEqual(bytes);
		});

		it("deletes with a recorded reason, once", async () => {
			const h = harness();
			const ref = await h.store.put(bytesOf("short-lived"), META, context());
			const digest = pinned(ref.digest);
			await h.store.delete(
				digest,
				"retention: unreferenced past blob grace",
				context(),
			);
			await h.store.delete(
				digest,
				"retention: unreferenced past blob grace",
				context(),
			);
			expect(await h.store.has(digest)).toBe(false);
			expect(await h.store.get(digest)).toBeUndefined();
			expect(await collect(h.store)).toEqual([]);
			const types = h.events
				.events(CD_STREAMS.artifact(digest))
				.map((event) => event.type);
			expect(types).toEqual([
				CD_EVENTS.ArtifactStored,
				CD_EVENTS.ArtifactDeleted,
			]);
			expect(
				h.events.events(CD_STREAMS.artifact(digest))[1]?.data,
			).toMatchObject({
				digest,
				backend,
				reason: "retention: unreferenced past blob grace",
			});
			expect(h.telemetry.count("hobo.cd.artifact.deleted")).toBe(1);
			await h.store.put(bytesOf("short-lived"), META, context());
			expect(
				h.events.events(CD_STREAMS.artifact(digest)).map((event) => event.type),
			).toEqual([
				CD_EVENTS.ArtifactStored,
				CD_EVENTS.ArtifactDeleted,
				CD_EVENTS.ArtifactStored,
			]);
		});

		it("refuses a delete without a reason and an unparsed digest", async () => {
			const h = harness();
			const ref = await h.store.put(bytesOf("x"), META, context());
			expect(
				(
					await checkRejection(
						h.store.delete(pinned(ref.digest), " ", context()),
					)
				).code,
			).toBe(ARTIFACT_REASON.configInvalid);
			const unparsed: Digest = "sha256:XYZ";
			expect((await checkRejection(h.store.get(unparsed))).code).toBe(
				ARTIFACT_REASON.digestInvalid,
			);
		});

		it("refuses an artifact without a declared kind", async () => {
			const h = harness();
			const error = await checkRejection(
				h.store.put(
					bytesOf("x"),
					{ ...META, kind: ArtifactKind.UNSPECIFIED },
					context(),
				),
			);
			expect(error.code).toBe(ARTIFACT_REASON.configInvalid);
		});
	});
}
