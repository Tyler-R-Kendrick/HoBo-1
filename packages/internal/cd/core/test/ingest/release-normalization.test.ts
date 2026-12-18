import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	SelectionStrategy,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { sha256Digest } from "../../src/artifacts/digest.js";
import { createArtifactStore } from "../../src/artifacts/store.js";
import { parseRelease } from "../../src/freight/release.js";
import {
	canonicalFileIndex,
	fileIndexDigest,
	normalizeApplicationRelease,
	verifyApplicationContent,
} from "../../src/ingest/release-normalization.js";
import {
	CI_RESULT_EVENT,
	createCiDriver,
} from "../../src/sources/drivers/hobo-ci.js";
import { createHttpIndexDriver } from "../../src/sources/drivers/http-index.js";
import {
	bytesOf,
	context,
	json,
	MemoryEventStore,
	pinned,
	ScriptedTransport,
	StaticCredentials,
	T0,
	TENANT,
} from "../../src/testing/artifacts.js";

const hello = bytesOf("hello\n");
const digest =
	"sha256:5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03";
const declarationHash =
	"sha256:539344f1525fd66d229ef53c91964a6499d65612f62af3423ad65f9d9191ab35";
const entry = "index.html";
const raw = { kind: "raw", bytes: hello } as const;
function candidate(content = digest, path = entry, type = "static") {
	const release = parseRelease(
		JSON.stringify({
			v: 1,
			app: "checkout",
			version: "2.4.0",
			members: [
				{
					key: "web",
					type,
					os: "portable",
					arch: "universal",
					entry: path,
					content,
				},
			],
		}),
	);
	if (!release.ok) throw new Error("release fixture");
	return { release: release.value, memberKey: "web", declarationHash };
}

function harness() {
	const artifacts = createArtifactStore(
		{ backend: "memory" },
		{ store: new MemoryEventStore(), tenant: TENANT, now: () => T0 },
	);
	return { tenant: TENANT, artifacts };
}

async function sourceOutputs() {
	const signal = new AbortController().signal;
	const ci = createCiDriver({
		async *readCiEvents() {
			yield {
				cursor: "1",
				type: CI_RESULT_EVENT,
				data: {
					pipelineId: "site",
					result: {
						status: "passed",
						id: "2.4.0",
						artifacts: [{ path: entry, sha256: digest }],
					},
				},
			};
		},
		readCiArtifact: async () => hello,
	});
	const locator = "https://repo.example.org/index.json";
	const mirror = "https://mirror.example.org/index.html";
	const transport = new ScriptedTransport().on(
		"GET",
		locator,
		json(200, [{ url: mirror, version: "2.4.0", digest }]),
	);
	const http = createHttpIndexDriver({
		http: transport.http,
		credentials: new StaticCredentials({ token: "fixture" }),
	});
	const outputs = [{ location: "manual", digest }];
	for (const driver of [ci, http]) {
		const subscription = create(SubscriptionRecordSchema, {
			kind: driver.kind,
			selection: SelectionStrategy.SEMVER,
			name: "web",
			locator: driver === ci ? "site" : locator,
			credentialRef: driver === ci ? "" : "owner://MIRROR",
		});
		const result = await driver.discover(
			{ source: "web", subscription, signal },
			context(),
		);
		const item = result.ok ? result.value.artifacts[0] : undefined;
		if (!item?.artifact || item.version !== "2.4.0")
			throw new Error("missing published version");
		outputs.push({
			location: item.artifact.coordinate,
			digest: item.artifact.digest,
		});
	}
	expect(new Set(outputs.map((x) => x.location)).size).toBe(3);
	return outputs;
}

describe("application release normalization", () => {
	it("matches the canonical v1 declaration and release vector across independent manual, CI and HTTP stores", async () => {
		const identities = new Set<string>();
		for (const [indexOfSource, output] of (await sourceOutputs()).entries()) {
			const deps = harness();
			const input = {
				...candidate(output.digest),
				payload: raw,
				location: output.location,
				pollMs: indexOfSource * 30000,
			};
			const result = await normalizeApplicationRelease(input, deps, context());
			if (!result.ok) throw new Error(result.reasons[0]?.message);
			const { manifest, freightId, releaseId } = result.value;
			identities.add(freightId);
			expect(
				await verifyApplicationContent(
					input.release,
					"web",
					manifest,
					context(),
					deps,
				),
			).toBe(true);
			expect(releaseId).toBe(
				"sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824",
			);
			expect(manifest.declarationHash).toBe(declarationHash);
			expect(manifest.artifacts).toHaveLength(3);
			const index = manifest.artifacts.find(
				(a) => a.name === "application.index",
			);
			if (!index) throw new Error("missing index");
			expect(await deps.artifacts.get(pinned(index.digest))).toEqual(
				bytesOf(
					'{"schemaVersion":"hobo.application/v1","bindle":"checkout","version":"2.4.0","kind":"static","platform":"portable","arch":"universal","entry":"index.html","files":["index.html"]}',
				),
			);
			expect(await deps.artifacts.get(pinned(digest))).toEqual(hello);
		}
		expect(identities.size).toBe(1);
	});
	it("binds a member version to its retained index independently of the release version", async () => {
		const deps = harness();
		const input = { ...candidate(), payload: raw };
		const member = input.release.members[0];
		if (!member) throw new Error("missing member");
		member.version = "1.7.0";
		const result = await normalizeApplicationRelease(input, deps, context());
		if (!result.ok) throw new Error(result.reasons[0]?.message);
		const { manifest } = result.value;
		const index = manifest.artifacts.find(
			(ref) => ref.name === "application.index",
		);
		if (!index) throw new Error("missing index");
		const bytes = await deps.artifacts.get(pinned(index.digest));
		expect(new TextDecoder().decode(bytes)).toContain('"version":"1.7.0"');
		expect(await deps.artifacts.get(pinned(digest))).toEqual(hello);
		const verify = () =>
			verifyApplicationContent(input.release, "web", manifest, context(), deps);
		expect(await verify()).toBe(true);
		member.version = "1.8.0";
		expect(await verify()).toBe(false);
	});
	it.each(["application.declaration", "application.index"])(
		"rejects missing or substituted %s bytes after normalization",
		async (name) => {
			const deps = harness();
			const input = { ...candidate(), payload: raw };
			const result = await normalizeApplicationRelease(input, deps, context());
			if (!result.ok) throw new Error("normalization failed");
			const { manifest } = result.value;
			const ref = manifest.artifacts.find((item) => item.name === name);
			if (!ref) throw new Error("missing metadata");
			const verify = () =>
				verifyApplicationContent(
					input.release,
					"web",
					manifest,
					context(),
					deps,
				);
			expect(await verify()).toBe(true);
			const key = pinned(ref.digest);
			const bytes = await deps.artifacts.get(key);
			if (!bytes) throw new Error("missing bytes");
			const changed = bytes.slice();
			changed.fill(0);
			expect(
				await verifyApplicationContent(
					input.release,
					"web",
					manifest,
					context(),
					{
						artifacts: {
							get: async (id) =>
								id === key ? changed : deps.artifacts.get(id),
						},
					},
				),
			).toBe(false);
			await deps.artifacts.delete(key, "test metadata loss", context());
			expect(await deps.artifacts.get(pinned(digest))).toEqual(hello);
			expect(await verify()).toBe(false);
		},
	);
	it("sorts the loose index, distinguishes the original archive and retains its original bytes", async () => {
		const files = new Map([
			[entry, hello],
			["style.css", Uint8Array.of(0, 255, 1)],
		]);
		const treeDigest =
			"sha256:6cd0be657fa74c48ee99be72a9954c32a6f4634123714861fe9a6c928fb0db7a";
		expect(fileIndexDigest(files)).toBe(treeDigest);
		const index = canonicalFileIndex(
			[...files].reverse().map(([path, bytes]) => ({
				path,
				size: bytes.byteLength,
				sha256: sha256Digest(bytes),
			})),
		);
		expect(sha256Digest(index)).toBe(treeDigest);
		expect(new TextDecoder().decode(index)).toMatch(
			/^hobo\.file-index\.v1\n\[\{"path":"index\.html"/u,
		);
		const deps = harness();
		const directory = await normalizeApplicationRelease(
			{ ...candidate(treeDigest), payload: { kind: "directory", files } },
			deps,
			context(),
		);
		const reversed = await normalizeApplicationRelease(
			{
				...candidate(treeDigest),
				payload: { kind: "directory", files: new Map([...files].reverse()) },
			},
			deps,
			context(),
		);
		const bytes = bytesOf("verified archive input");
		const archiveDigest = sha256Digest(bytes);
		const archive = await normalizeApplicationRelease(
			{ ...candidate(archiveDigest), payload: { kind: "archive", bytes } },
			{ ...deps, readArchive: async () => ({ ok: true, value: files }) },
			context(),
		);
		if (!directory.ok || !reversed.ok || !archive.ok)
			throw new Error("normalization failed");
		expect(reversed.value).toEqual(directory.value);
		expect(archive.value.treeDigest).toBe(treeDigest);
		const verify = (digest: string, extracted = files, version = "2.4.0") =>
			verifyApplicationContent(
				{ ...candidate(digest).release, version },
				"web",
				archive.value.manifest,
				context(),
				{
					...deps,
					readArchive: async (_, input) => {
						if (input !== archiveDigest) throw new Error("invalid archive");
						return { ok: true, value: extracted };
					},
				},
			);
		expect(await verify(treeDigest)).toBe(true);
		expect(await verify(archiveDigest)).toBe(true);
		expect(await verify(archiveDigest, new Map([[entry, hello]]))).toBe(false);
		expect(await verify(archiveDigest, files, "3.0.0")).toBe(false);
		expect(await verify(sha256Digest(hello))).toBe(false);
		expect(
			await verifyApplicationContent(
				candidate(archiveDigest).release,
				"web",
				archive.value.manifest,
				context(),
				deps,
			),
		).toBe(false);
		expect(archive.value.archiveDigest).toBe(archiveDigest);
		expect(archive.value.releaseId).not.toBe(directory.value.releaseId);
		expect(await deps.artifacts.get(archiveDigest)).toEqual(bytes);
	});
	it("binds the entry and the exact bytes", async () => {
		const ids = new Set<string>();
		const releases = new Set<string>();
		for (const [path, bytes] of [
			["service", hello],
			["server", hello],
			["server", bytesOf("other")],
		] as const) {
			const result = await normalizeApplicationRelease(
				{
					...candidate(sha256Digest(bytes), path, "service"),
					payload: { kind: "raw", bytes },
				},
				harness(),
				context(),
			);
			if (!result.ok) throw new Error("service normalization failed");
			ids.add(result.value.freightId);
			releases.add(result.value.releaseId);
		}
		expect(ids.size).toBe(3);
		expect(releases.size).toBe(3);
	});
	it("rejects unbound or incomplete inputs before writing any artifacts", async () => {
		const deps = harness();
		const files = new Map([["other.html", hello]]);
		const source = { ...candidate(), payload: raw };
		for (const input of [
			{ ...source, memberKey: "absent" },
			{ ...source, declarationHash: digest },
			{ ...source, payload: { kind: "archive", bytes: hello } },
			{ ...source, payload: { kind: "raw", bytes: bytesOf("tampered") } },
			{
				...candidate(fileIndexDigest(files)),
				payload: { kind: "directory", files },
			},
		] as const)
			expect(
				(await normalizeApplicationRelease(input, deps, context())).ok,
			).toBe(false);
		expect(
			(
				await normalizeApplicationRelease(source, deps, {
					...context(),
					tenant: "other",
				})
			).ok,
		).toBe(false);
		expect(await deps.artifacts.has(pinned(declarationHash))).toBe(false);
	});

	it("refuses a corrupt store readback and unsafe application membership", async () => {
		const deps = harness();
		const corrupted = await normalizeApplicationRelease(
			{ ...candidate(), payload: raw },
			{
				...deps,
				artifacts: { ...deps.artifacts, get: async () => bytesOf("corrupt") },
			},
			context(),
		);
		expect(!corrupted.ok && corrupted.reasons[0]?.code).toBe(
			"freight-artifacts-unverified",
		);
		for (const other of [
			"INDEX.HTML",
			"index.html/child",
			"../escape",
			"secret.key",
		]) {
			const files = new Map([
				[entry, hello],
				[other, hello],
			]);
			const result = await normalizeApplicationRelease(
				{
					...candidate(fileIndexDigest(files)),
					payload: { kind: "directory", files },
				},
				deps,
				context(),
			);
			expect(!result.ok && result.reasons[0]?.code).toBe("release-invalid");
		}
	});
});
