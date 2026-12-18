import { expect, it } from "vitest";
import {
	createRivetBucketRecordBinding,
	isRivetBucketRecordBinding,
} from "../src/rivet-bucket-record.js";
import { createRivetAsyncKvActor } from "../src/rivet-kv-runtime.js";

const digest = `sha256:${"d".repeat(64)}`;
function fixture() {
	let allowed = true;
	let dispatched = 0;
	const storage = createRivetAsyncKvActor({
		actorName: "storage",
		semanticDigest: digest,
		verifyIngress: () => true,
		authorize: () => true,
	});
	const transport = {
		actorName: "storage",
		actorId: "actor-1",
		actorKey: ["tenant-a"],
		semanticDigest: digest,
		fetch: async () => {
			dispatched++;
			return new Response(null, { status: 503 });
		},
		verifyTransport: () => true,
	};
	const graph = {
		bindleName: "shop",
		applicationName: "web",
		resources: {
			web: {
				name: "web",
				kind: "web",
				declaredAllow: [],
				dependsOn: ["bucket"],
			},
			assets: {
				name: "assets",
				kind: "bucket",
				declaredAllow: ["read"],
				dependsOn: [],
			},
		},
		edges: [{ from: "web", to: "assets" }],
	};
	const options = {
		actorName: "web",
		resourceName: "assets",
		graph,
		storage,
		transport,
		maxInFlight: 2,
		timeoutMs: 1000,
		verifyScope: () => allowed,
		verifyBucket: () => allowed,
	};
	return {
		storage,
		transport,
		graph,
		options,
		dispatched: () => dispatched,
		revoke: () => {
			allowed = false;
		},
	};
}

it("captures the exact actor, named grant and revocable scope", async () => {
	const f = fixture();
	const binding = createRivetBucketRecordBinding(f.options);
	expect(binding.grant).toEqual({ resourceName: "assets", allow: ["read"] });
	expect(isRivetBucketRecordBinding(binding)).toBe(true);
	expect(isRivetBucketRecordBinding({ ...binding })).toBe(false);
	expect(await binding.store.delete("key")).toEqual({
		status: "denied",
		code: "forbidden",
	});
	expect(f.dispatched()).toBe(0);
	f.revoke();
	expect(isRivetBucketRecordBinding(binding)).toBe(false);
	expect((await binding.store.read("key")).status).toBe("denied");
	expect(f.dispatched()).toBe(0);
});

it("rejects forged actors, mismatched transport identity and malformed graph", () => {
	const f = fixture();
	expect(() =>
		createRivetBucketRecordBinding({ ...f.options, storage: { ...f.storage } }),
	).toThrow();
	expect(() =>
		createRivetBucketRecordBinding({
			...f.options,
			transport: { ...f.transport, actorName: "other" },
		}),
	).toThrow();
	expect(() =>
		createRivetBucketRecordBinding({
			...f.options,
			graph: { ...f.graph, edges: [] },
		}),
	).toThrow();
	expect(() =>
		createRivetBucketRecordBinding({ ...f.options, verifyScope: () => false }),
	).toThrow("RIVET_SOURCE_UNVERIFIED");
});

it("rejects transport accessors without executing them", () => {
	const f = fixture();
	let called = false;
	const transport = { ...f.transport };
	Object.defineProperty(transport, "actorKey", {
		enumerable: true,
		get() {
			called = true;
			return ["tenant-a"];
		},
	});
	expect(() =>
		createRivetBucketRecordBinding({ ...f.options, transport }),
	).toThrow();
	expect(called).toBe(false);
});
