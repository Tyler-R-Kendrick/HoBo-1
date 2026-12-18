import { expect, it } from "vitest";
import {
	createRivetKvRecordBinding,
	isRivetKvRecordBinding,
} from "../src/rivet-kv-record.js";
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
			web: { name: "web", kind: "web", declaredAllow: [], dependsOn: ["kv"] },
			settings: {
				name: "settings",
				kind: "kv",
				declaredAllow: ["get"],
				dependsOn: [],
			},
		},
		edges: [{ from: "web", to: "settings" }],
	};
	const options = {
		actorName: "web",
		resourceName: "settings",
		graph,
		storage,
		transport,
		maxInFlight: 2,
		timeoutMs: 1000,
		verifyScope: () => allowed,
		verifyKv: () => allowed,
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
	const binding = createRivetKvRecordBinding(f.options);
	expect(binding.grant).toEqual({ resourceName: "settings", allow: ["get"] });
	expect(isRivetKvRecordBinding(binding)).toBe(true);
	expect(isRivetKvRecordBinding({ ...binding })).toBe(false);
	expect(await binding.store.delete("key")).toEqual({
		status: "denied",
		code: "forbidden",
	});
	expect(f.dispatched()).toBe(0);
	f.revoke();
	expect(isRivetKvRecordBinding(binding)).toBe(false);
	expect((await binding.store.get("key")).status).toBe("denied");
	expect(f.dispatched()).toBe(0);
});

it("rejects forged actors, mismatched transport identity and malformed graph", () => {
	const f = fixture();
	expect(() =>
		createRivetKvRecordBinding({ ...f.options, storage: { ...f.storage } }),
	).toThrow();
	expect(() =>
		createRivetKvRecordBinding({
			...f.options,
			transport: { ...f.transport, actorName: "other" },
		}),
	).toThrow();
	expect(() =>
		createRivetKvRecordBinding({
			...f.options,
			graph: { ...f.graph, edges: [] },
		}),
	).toThrow();
	expect(() =>
		createRivetKvRecordBinding({ ...f.options, verifyScope: () => false }),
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
		createRivetKvRecordBinding({ ...f.options, transport }),
	).toThrow();
	expect(called).toBe(false);
});
