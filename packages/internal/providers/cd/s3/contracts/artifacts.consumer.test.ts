import { ArtifactKind } from "@hobo/cd-core";
import { createArtifactStore } from "@hobo/cd-core/artifacts";
import {
	context,
	MemoryEventStore,
	pinned,
	StaticCredentials,
	T0,
	TENANT,
} from "@hobo/cd-core/testing/artifacts";
import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	type HttpInteraction,
	pactTransport,
} from "../../../../cd/core/test/artifacts/http-pact.js";
import { createS3Backend } from "../src/backend.js";
import { createS3SourceReader } from "../src/source.js";
import s3Pact from "./artifacts.pact.json" with { type: "json" };

const S3: readonly HttpInteraction[] = s3Pact.interactions;
const BYTES = new TextEncoder().encode("hello artifact");
const META = {
	name: "api.wasm",
	kind: ArtifactKind.WASM_COMPONENT,
	mediaType: "application/wasm",
} as const;

function s3Store(
	http: HttpTransport,
	tuning?: Parameters<typeof createS3Backend>[2],
) {
	const config = {
		backend: "s3-compatible" as const,
		endpoint: "https://objects.example.test",
		bucket: "hobo-artifacts",
		region: "us-east-1",
		credentialRef: "vault://cd/artifacts",
		credentials: new StaticCredentials({
			accessKeyId: "AKIDEXAMPLE",
			secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
		}),
		http,
	};
	const deps = { store: new MemoryEventStore(), tenant: TENANT, now: () => T0 };
	return createArtifactStore(
		{ backend: "provider", driver: createS3Backend(config, deps.now, tuning) },
		deps,
	);
}

describe("artifact store → S3-compatible object store (artifacts.pact.json)", () => {
	it("is a v4 HTTP Pact", () => {
		expect(s3Pact.metadata.pactSpecification.version).toBe("4.0.0");
		expect(
			s3Pact.interactions.every((item) => item.type === "Synchronous/HTTP"),
		).toBe(true);
	});

	it("puts a new blob with a conditional create", async () => {
		const pact = pactTransport(S3, [
			"put a new blob with a conditional create",
		]);
		const ref = await s3Store(pact.http).put(BYTES, META, context());
		expect(pact.failures).toEqual([]);
		expect(pact.used).toEqual(["put a new blob with a conditional create"]);
		expect(ref.digest).toBe(
			`sha256:${s3Pact.interactions[0]?.request.path.split("/").at(-1)}`,
		);
	});

	it("treats 412 as the existing blob and verifies it by reading", async () => {
		const pact = pactTransport(S3, [
			"put a blob that already exists",
			"get a stored blob",
		]);
		await s3Store(pact.http).put(BYTES, META, context());
		expect(pact.failures).toEqual([]);
		expect(pact.used).toEqual([
			"put a blob that already exists",
			"get a stored blob",
		]);
	});

	it("reads, checks, deletes and lists blobs", async () => {
		const digest = pinned(`sha256:${S3[0]?.request.path.split("/").at(-1)}`);
		const stored = pactTransport(S3, ["get a stored blob"]);
		expect(await s3Store(stored.http).get(digest)).toEqual(BYTES);
		const missing = pactTransport(S3, [
			"get a missing blob",
			"check a missing blob",
		]);
		const store = s3Store(missing.http);
		expect(await store.get(digest)).toBeUndefined();
		expect(await store.has(digest)).toBe(false);
		const deleting = pactTransport(S3, ["delete a blob"]);
		await s3Store(deleting.http).delete(digest, "operator cleanup", context());
		const listing = pactTransport(S3, ["list blobs"]);
		const listed: string[] = [];
		for await (const item of s3Store(listing.http).list(
			new AbortController().signal,
		))
			listed.push(item);
		expect(listed).toEqual([digest]);
		for (const pact of [stored, missing, deleting, listing])
			expect(pact.failures).toEqual([]);
	});

	it("uploads multipart and completes conditionally", async () => {
		const steps = [
			"start a multipart upload",
			"upload part 1",
			"upload part 2",
			"complete a multipart upload conditionally",
		];
		const pact = pactTransport(S3, steps);
		await s3Store(pact.http, {
			multipartThresholdBytes: 4,
			partSizeChars: 12,
			maxBlobBytes: 1024,
		}).put(BYTES, META, context());
		expect(pact.failures).toEqual([]);
		expect(pact.used).toEqual(steps);
	});
});

it("pages only the approved prefix and reads an exact external release index version", async () => {
	const steps = [
		"list external release inputs",
		"continue listing external release inputs",
		"read the approved release index version",
	];
	const pact = pactTransport(S3, steps);
	const credentials = new StaticCredentials({
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: "fixture",
	});
	const reader = createS3SourceReader(
		{
			account: "111122223333",
			endpoint: "https://objects.example.test",
			bucket: "publisher-outputs",
			region: "us-east-1",
			prefix: "checkout/",
			credentialRef: "owner://PUBLISHER_READ",
		},
		{
			now: () => T0,
			credentials,
			authorize: async () => true,
			fetch: async (url, init) => {
				const request = new Request(url, init);
				if (request.method !== "GET")
					throw new Error("Unexpected source mutation");
				const response = await pact.http({
					method: request.method,
					url: request.url,
					headers: Object.fromEntries(request.headers),
					timeoutMs: 120000,
					maxResponseBytes: 4096,
				});
				return new Response(response.body, {
					status: response.status,
					headers: response.headers,
				});
			},
		},
	);
	const signal = new AbortController().signal;
	const keys: string[] = [];
	for await (const key of reader.keys(signal)) keys.push(key);
	expect(keys).toEqual(["checkout/app.bin", "checkout/index.json"]);
	const result = await reader.read(
		{ key: "checkout/index.json", versionId: "v+/1" },
		signal,
	);
	expect(new TextDecoder().decode(result.bytes)).toBe('{"version":"2.4.0"}');
	expect(result.mediaType).toBe("application/json");
	expect(credentials.calls).toHaveLength(3);
	expect(pact.failures).toEqual([]);
	expect(pact.used).toEqual(steps);
});
