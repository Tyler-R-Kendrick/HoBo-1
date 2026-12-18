import { PlatformDeclaration } from "@alchemy.run/rivet/DurableObject";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle, sessionReplay } from "@hobo/bindles";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vitest";
import { createRivetWebSocketBindleMapper } from "../src/rivet-websocket-bindle-mapper.js";
import {
	createRivetWebSocketKvDurableObject,
	inspectRivetWebSocketDurableObject,
} from "../src/rivet-websocket-durable-object.js";
import { startRivetWebSocketKvActivation } from "../src/rivet-websocket-kv-activation.js";

function options(extra = false) {
	const definition = bindle("chat", (b) => {
		const store = b.kv().allow("get", "set");
		const bucket = b.bucket().allow("read");
		const websocket = b
			.websocket()
			.allow("accept")
			.with(sessionReplay({ enabled: false }));
		return extra
			? { websocket: websocket.dependsOn(store, bucket), store, bucket }
			: { websocket: websocket.dependsOn(store), store };
	});
	return {
		definition,
		graph: {
			bindleName: definition.name,
			applicationName: "websocket",
			resources: definition.resources,
			edges: definition.edges,
		},
		resourceName: "store",
		storage: {
			get: () => Effect.succeed(undefined),
			put: () => Effect.void,
			delete: () => Effect.succeed(false),
		},
		storageOptions: {
			namespace: "chat:store",
			maxInFlight: 2,
			timeoutMs: 1000,
		},
		scopeLimits: { maxInFlight: 2, timeoutMs: 1000, verify: () => true },
		socketLimits: {
			connections: 2,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		callbackLimits: { inFlight: 2, timeoutMs: 1000 },
		component: {
			digest: `sha256:${"a".repeat(64)}`,
			imports: ["hobo:websocket/sockets@0.1.0", "hobo:keyvalue/store@0.1.0"],
			instantiate: async () => ({}),
		},
		verify: () => true,
	};
}

it("rejects a different storage resource and additional application dependencies", async () => {
	await expect(
		startRivetWebSocketKvActivation({ ...options(), resourceName: "other" }),
	).rejects.toThrow("rivet_websocket_kv.unsupported_graph");
	await expect(startRivetWebSocketKvActivation(options(true))).rejects.toThrow(
		"rivet_websocket_kv.unsupported_graph",
	);
});

it("creates a native Alchemy class with both ports and snapshots configuration", () => {
	const input = options();
	const object = createRivetWebSocketKvDurableObject({
		...input,
		id: "websocket",
		main: "/src/chat.ts",
		applicationName: "websocket",
		pool: Layer.succeed(PoolHost, {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		}),
		nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
		observe: () => {},
	});
	expect(object.LogicalId).toBe("websocket");
	expect(
		Object.getOwnPropertyDescriptor(object, PlatformDeclaration)?.value,
	).toBeDefined();
	expect(inspectRivetWebSocketDurableObject(object)).toMatchObject({
		kind: "websocket-kv",
		kv: {
			resourceName: "store",
			namespace: "chat:store",
			allow: ["get", "set"],
		},
	});
	expect(() =>
		createRivetWebSocketBindleMapper({
			object,
			definition: input.definition,
			runtimeProgram: {
				fingerprint: `sha256:${"d".repeat(64)}`,
				verify: () => true,
			},
			sourceFence: {
				sourceDigest: `sha256:${"a".repeat(64)}`,
				environmentDigest: `sha256:${"b".repeat(64)}`,
				proofRef: "host:source",
				verify: () => true,
			},
			resourceTypes: ["Rivet.DurableObject"],
			verifyBinding: () => true,
		}),
	).toThrow("RIVET_SOURCE_INVALID");
});

it("rejects accessor-backed activation settings without invoking them", () => {
	const input = options();
	const getter = vi.fn(() => 2);
	Object.defineProperty(input.scopeLimits, "maxInFlight", {
		enumerable: true,
		get: getter,
	});
	expect(() =>
		createRivetWebSocketKvDurableObject({
			...input,
			id: "websocket",
			main: "/src/chat.ts",
			applicationName: "websocket",
			pool: Layer.succeed(PoolHost, {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			}),
			nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
			observe: () => {},
		}),
	).toThrow("rivet_websocket_kv.invalid_options");
	expect(getter).not.toHaveBeenCalled();
});

it("rejects invalid callback limits before invoking the component", async () => {
	const input = options();
	const instantiate = vi.fn(input.component.instantiate);
	await expect(
		startRivetWebSocketKvActivation({
			...input,
			callbackLimits: { inFlight: 0, timeoutMs: 1000 },
			component: { ...input.component, instantiate },
		}),
	).rejects.toThrow("Invalid WebSocket callback limits");
	expect(instantiate).not.toHaveBeenCalled();
});

it("rejects outbound connection grants before invoking the component", async () => {
	const input = options();
	const websocket = input.graph.resources.websocket;
	if (!websocket) throw new Error("missing WebSocket declaration");
	const instantiate = vi.fn(input.component.instantiate);
	const graph = {
		...input.graph,
		resources: {
			...input.graph.resources,
			websocket: { ...websocket, declaredAllow: ["accept", "connect"] },
		},
	};
	await expect(
		startRivetWebSocketKvActivation({
			...input,
			graph,
			component: { ...input.component, instantiate },
		}),
	).rejects.toThrow("rivet_websocket_kv.unsupported_connect");
	expect(instantiate).not.toHaveBeenCalled();
});
