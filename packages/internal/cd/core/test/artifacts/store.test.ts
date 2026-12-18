import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createFilesystemBackend,
	NODE_FILESYSTEM_IO,
} from "../../src/artifacts/filesystem.js";
import { createArtifactStore } from "../../src/artifacts/index.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";
import {
	ARTIFACT_REASON,
	ArtifactStoreError,
} from "../../src/artifacts/reasons.js";
import { createStoreOver } from "../../src/artifacts/store.js";
import {
	artifactStoreTests,
	collect,
	rejection as expectRejection,
	type Harness,
	META,
} from "./backend-suite.js";

const rejection = (promise: Promise<unknown>) =>
	expectRejection(promise, ArtifactStoreError);
artifactStoreTests("memory", memoryHarness, ArtifactStoreError);
artifactStoreTests("filesystem", filesystemHarness, ArtifactStoreError);

import {
	bytesOf,
	context,
	MemoryEventStore,
	pinned,
	RecordingTelemetry,
	T0,
	TENANT,
} from "./fakes.js";

function memoryHarness(): Harness {
	const events = new MemoryEventStore();
	const telemetry = new RecordingTelemetry();
	const backend = createMemoryBackend();
	const store = createStoreOver(backend, {
		store: events,
		tenant: TENANT,
		now: () => T0,
		telemetry,
	});
	return {
		store,
		events,
		telemetry,
		corrupt: (digest) => {
			const bytes = backend.blobs.get(digest);
			if (bytes) bytes[0] = (bytes[0] ?? 0) ^ 0xff;
		},
	};
}

function filesystemHarness(): Harness & { root: string } {
	const root = mkdtempSync(join(tmpdir(), "hobo-cd-artifacts-"));
	const events = new MemoryEventStore();
	const telemetry = new RecordingTelemetry();
	const store = createArtifactStore(
		{ backend: "filesystem", root },
		{ store: events, tenant: TENANT, now: () => T0, telemetry },
	);
	return {
		root,
		store,
		events,
		telemetry,
		corrupt: (digest) => {
			const hex = digest.slice(7);
			const file = join(root, "blobs", "sha256", hex.slice(0, 2), hex);
			const bytes = readFileSync(file);
			bytes[0] = (bytes[0] ?? 0) ^ 0xff;
			writeFileSync(file, bytes);
		},
	};
}

describe("filesystem backend", () => {
	it("Partial uploads are never visible: a write that fails before rename leaves nothing behind", async () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-cd-artifacts-"));
		const events = new MemoryEventStore();
		const failing = createFilesystemBackend(root, {
			...NODE_FILESYSTEM_IO,
			rename: async () => {
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			},
		});
		const store = createStoreOver(failing, {
			store: events,
			tenant: TENANT,
			now: () => T0,
		});
		const error = await rejection(
			store.put(bytesOf("never half-written"), META, context()),
		);
		expect(error.code).toBe(ARTIFACT_REASON.backendUnavailable);
		expect(error.message).toContain("ENOSPC");
		const reader = createStoreOver(createFilesystemBackend(root), {
			store: events,
			tenant: TENANT,
			now: () => T0,
		});
		expect(await collect(reader)).toEqual([]);
		expect(readdirSync(join(root, "tmp"))).toEqual([]);
		expect(events.allEvents()).toEqual([]);
	});

	it("never lists or reads a stray partial file left by a crash", async () => {
		const h = filesystemHarness();
		const ref = await h.store.put(bytesOf("whole"), META, context());
		writeFileSync(join(h.root, "tmp", `${"a".repeat(64)}.1.1.partial`), "half");
		expect(await collect(h.store)).toEqual([ref.digest]);
		expect(await h.store.has(pinned(`sha256:${"a".repeat(64)}`))).toBe(false);
	});

	it("lays blobs out content-addressed under blobs/sha256/<hh>/<hex>", async () => {
		const h = filesystemHarness();
		const ref = await h.store.put(bytesOf("layout"), META, context());
		const hex = ref.digest.slice(7);
		expect(
			readFileSync(
				join(h.root, "blobs", "sha256", hex.slice(0, 2), hex),
				"utf8",
			),
		).toBe("layout");
	});
});
