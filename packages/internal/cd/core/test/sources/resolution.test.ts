import { channel } from "node:diagnostics_channel";
import { clone, create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	ArtifactRefSchema,
	DiscoveredArtifactRecordSchema,
	ReasonRecordSchema,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";
import { createStoreOver } from "../../src/artifacts/store.js";
import type { SubscriptionDriver } from "../../src/ports.js";
import {
	resolveSourceArtifact,
	type SourceResolutionPort,
} from "../../src/sources/resolution.js";
import { context, digestOf, MemoryEventStore, T0, TENANT } from "./support.js";

const bytes = Uint8Array.of(0, 128, 255, 211, 89, 12);
const digest = digestOf(bytes);
const evidence = digestOf("signed receipt");
const origin = "https://cdn.example.org";

function fixture() {
	const ctx = context(() => T0);
	const backend = createMemoryBackend();
	const artifacts = createStoreOver(backend, {
		store: new MemoryEventStore(),
		tenant: TENANT,
		now: ctx.now,
	});
	const ref = create(ArtifactRefSchema, {
		name: "bundle",
		kind: ArtifactKind.STATIC_ASSETS,
		digest,
		coordinate: `${origin}/v1/site.zip`,
		sizeBytes: BigInt(bytes.length),
		mediaType: "application/zip",
		ecosystem: "http",
	});
	const subscription = create(SubscriptionRecordSchema, {
		name: "web",
		kind: SubscriptionKind.HTTP_INDEX,
		locator: `${origin}/index`,
	});
	const artifact = create(DiscoveredArtifactRecordSchema, {
		source: "published",
		subscription: subscription.name,
		artifact: ref,
		version: "1",
	});
	const controller = new AbortController();
	const input = {
		source: artifact.source,
		subscription,
		artifact,
		signal: controller.signal,
	};
	const state = {
		reads: 0,
		lookups: 0,
		evidence: 0,
		allowed: true,
		closed: false,
	};
	const bindings = {
		tenant: TENANT,
		artifacts,
		authorize: async () => state.allowed,
		allowsOrigin: (value: string) => value === origin,
	};
	const port: SourceResolutionPort = {
		async lookup() {
			state.lookups++;
			return { ok: true, value: clone(ArtifactRefSchema, ref) };
		},
		async evidence() {
			state.evidence++;
			return { ok: true, value: [evidence] };
		},
		async stream() {
			state.reads++;
			const body = new ReadableStream<Uint8Array>({
				start(control) {
					for (const start of [0, 2, 4])
						control.enqueue(bytes.slice(start, start + 2));
					control.close();
				},
			});
			return { ok: true, value: { origin, body } };
		},
	};
	const legacy: SubscriptionDriver = {
		kind: subscription.kind,
		async discover() {
			return { ok: true, value: { artifacts: [artifact], cursor: "one" } };
		},
	};
	const driver = { ...legacy, resolution: port };
	const resolve = () => resolveSourceArtifact(driver, input, ctx, bindings);
	return {
		legacy,
		driver,
		ctx,
		bindings,
		ref,
		backend,
		artifacts,
		port,
		state,
		controller,
		input,
		resolve,
	};
}

describe("pinned source resolution", () => {
	it("materializes three binary chunks once and rechecks the immutable lookup and evidence for warm reads", async () => {
		const f = fixture();
		let subprocesses = 0;
		const starts = channel("child_process");
		const onStart = () => {
			subprocesses++;
		};
		starts.subscribe(onStart);
		try {
			const first = await f.resolve();
			expect(first).toMatchObject({
				ok: true,
				value: {
					artifact: {
						digest,
						sizeBytes: 6n,
						mediaType: "application/zip",
						coordinate: `store://memory/${digest}`,
					},
					evidence: [evidence],
				},
			});
			expect(await f.artifacts.get(digest)).toEqual(bytes);
			expect(await f.resolve()).toEqual(first);
			expect(f.state).toMatchObject({ reads: 1, lookups: 2, evidence: 2 });
			expect(subprocesses).toBe(0);
		} finally {
			starts.unsubscribe(onStart);
		}
	});
	it("keeps discovery-only drivers usable and reports unsupported resolution", async () => {
		const f = fixture();
		expect(await f.legacy.discover(f.input, f.ctx)).toMatchObject({
			ok: true,
			value: { cursor: "one" },
		});
		expect(
			await resolveSourceArtifact(f.legacy, f.input, f.ctx, f.bindings),
		).toMatchObject({ ok: false, reasons: [{ code: "SOURCE_UNSUPPORTED" }] });
	});
	it("rejects foreign scope and revoked access before lookup, even when bytes are already present", async () => {
		const f = fixture();
		f.backend.blobs.set(digest, bytes);
		for (const current of [
			{ ...f.ctx, tenant: "other" },
			{ ...f.ctx, tenant: "" },
		]) {
			expect(
				await resolveSourceArtifact(f.driver, f.input, current, f.bindings),
			).toMatchObject({ ok: false, reasons: [{ code: "SOURCE_DENIED" }] });
		}
		f.state.allowed = false;
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "SOURCE_DENIED" }],
		});
		expect(f.state.lookups).toBe(0);
	});
	it("detects a changed lookup or corrupted store without fallback", async () => {
		const f = fixture();
		f.backend.blobs.set(digest, bytes.slice(1));
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "INTEGRITY_MISMATCH" }],
		});
		f.backend.blobs.clear();
		f.port.lookup = async () => ({
			ok: true,
			value: create(ArtifactRefSchema, { ...f.ref, digest: evidence }),
		});
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "INTEGRITY_MISMATCH" }],
		});
		expect(f.state.reads).toBe(0);
	});
	it("never stores a short, long or changed stream", async () => {
		for (const payload of [
			bytes.slice(1),
			new Uint8Array(8),
			new Uint8Array(6),
		]) {
			const f = fixture();
			f.port.stream = async () => ({
				ok: true,
				value: {
					origin,
					body: new ReadableStream({
						start(c) {
							c.enqueue(payload);
							c.close();
						},
					}),
				},
			});
			expect(await f.resolve()).toMatchObject({
				ok: false,
				reasons: [{ code: "INTEGRITY_MISMATCH" }],
			});
			expect(f.backend.blobs.size).toBe(0);
		}
	});
	it("closes a rejected redirect and never reflects a URL or provider diagnostic into a refusal", async () => {
		const f = fixture();
		const secret = "fixture-private-marker";
		f.port.stream = async () => ({
			ok: true,
			value: {
				origin: `https://elsewhere.example.org/?auth=${secret}`,
				body: new ReadableStream({
					cancel() {
						f.state.closed = true;
					},
				}),
			},
		});
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "SOURCE_DENIED" }],
		});
		expect(f.state.closed).toBe(true);
		f.port.stream = async () => ({
			ok: false,
			reasons: [
				create(ReasonRecordSchema, {
					code: "source-rate-limited",
					message: secret,
					subject: "retry-after-ms:30000",
				}),
			],
		});
		const limited = await f.resolve();
		expect(limited).toMatchObject({
			ok: false,
			reasons: [{ code: "SOURCE_PENDING", subject: "retry-after-ms:30000" }],
		});
		expect(JSON.stringify(limited)).not.toContain(secret);
		f.port.stream = async () => {
			throw new Error(secret);
		};
		expect(JSON.stringify(await f.resolve())).not.toContain(secret);
		expect(f.backend.blobs.size).toBe(0);
	});
	it("cancels an open reader and rechecks permission before publication", async () => {
		for (const cause of ["cancel", "revoke"]) {
			const f = fixture();
			f.port.stream = async () => ({
				ok: true,
				value: {
					origin,
					body: new ReadableStream<Uint8Array>({
						pull(controller) {
							controller.enqueue(bytes);
							if (cause === "cancel") f.controller.abort();
							else {
								f.state.allowed = false;
								controller.close();
							}
						},
						cancel() {
							f.state.closed = true;
						},
					}),
				},
			});
			expect(await f.resolve()).toMatchObject({
				ok: false,
				reasons: [
					{ code: cause === "cancel" ? "SOURCE_CANCELLED" : "SOURCE_DENIED" },
				],
			});
			if (cause === "cancel") expect(f.state.closed).toBe(true);
			expect(f.backend.blobs.size).toBe(0);
		}
	});

	it("refuses a substituted subscription, unscoped URL or over-limit request before contacting a driver", async () => {
		const f = fixture();
		f.input.artifact.subscription = "other";
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "SOURCE_DENIED" }],
		});
		f.input.artifact.subscription = "web";
		const expected = f.input.artifact.artifact;
		if (!expected) throw new Error("expected artifact");
		for (const bad of [
			"https://user@cdn.example.org/b",
			"https://cdn.example.org/b?signature=private",
			"http://cdn.example.org/b",
		]) {
			expected.coordinate = bad;
			expect(await f.resolve()).toMatchObject({
				ok: false,
				reasons: [{ code: "INTEGRITY_MISMATCH" }],
			});
		}
		expected.coordinate = `${origin}/v1/site.zip`;
		expected.sizeBytes = 536870913n;
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "LIMIT_EXCEEDED" }],
		});
		expect(f.state.lookups).toBe(0);
	});
	it("rejects a changed caller-owned subject at lookup and a backend that corrupts a new write", async () => {
		const f = fixture();
		f.port.lookup = async () => {
			f.ref.sizeBytes = 3n;
			return { ok: true, value: f.ref };
		};
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "INTEGRITY_MISMATCH" }],
		});
		expect(f.state.reads).toBe(0);
		const corrupt = fixture();
		corrupt.backend.write = async (key) => {
			corrupt.backend.blobs.set(key, bytes.slice(1));
			return "created";
		};
		expect(await corrupt.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "INTEGRITY_MISMATCH" }],
		});
	});
	it("does not call the source after a context cancellation or a scope revocation on a cache miss", async () => {
		const f = fixture();
		expect(
			await resolveSourceArtifact(
				f.driver,
				f.input,
				{ ...f.ctx, signal: AbortSignal.abort() },
				f.bindings,
			),
		).toMatchObject({ ok: false, reasons: [{ code: "SOURCE_CANCELLED" }] });
		expect(f.state.lookups).toBe(0);
		f.backend.read = async () => {
			f.state.allowed = false;
			return undefined;
		};
		expect(await f.resolve()).toMatchObject({
			ok: false,
			reasons: [{ code: "SOURCE_DENIED" }],
		});
		expect(f.state.reads).toBe(0);
	});
});
