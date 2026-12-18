import { PlatformDeclaration } from "@alchemy.run/rivet/DurableObject";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle, sessionReplay } from "@hobo/bindles";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vitest";
import {
	createRivetWebSocketDurableObject,
	inspectRivetWebSocketDurableObject,
} from "../src/rivet-websocket-durable-object.js";

function options() {
	return {
		id: "chat",
		main: "/workspace/chat.js",
		pool: Layer.succeed(PoolHost, {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		}),
		definition: bindle("chat", (b) => ({
			websocket: b
				.websocket()
				.allow("accept")
				.with(sessionReplay({ enabled: false })),
		})),
		applicationName: "websocket",
		limits: {
			connections: 2,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		callbackLimits: { inFlight: 2, timeoutMs: 1000 },
		component: {
			digest: `sha256:${"a".repeat(64)}`,
			imports: ["hobo:websocket/sockets@0.1.0"],
			instantiate: async () => ({}),
		},
		verify: () => true,
		nextConnection: () => ({ id: "first", metadata: { path: "/" } }),
		observe: () => {},
	};
}

it("constructs a native Alchemy DurableObject declaration", () => {
	const object = createRivetWebSocketDurableObject(options());
	expect(object.LogicalId).toBe("chat");
	expect(
		Object.getOwnPropertyDescriptor(object, PlatformDeclaration)?.value,
	).toBeDefined();
});

it("rejects a handler name that cannot be imported by the native pool", () => {
	expect(() =>
		createRivetWebSocketDurableObject({ ...options(), handler: "bad-name" }),
	).toThrow("rivet_websocket.invalid_handler");
});

it("recognizes only the captured, unchanged native declaration", () => {
	const input = options();
	const object = createRivetWebSocketDurableObject(input);
	expect(inspectRivetWebSocketDurableObject(object)).toMatchObject({
		id: "chat",
		bindleName: "chat",
		applicationName: "websocket",
		digest: input.component.digest,
		pool: input.pool,
	});
	expect(inspectRivetWebSocketDurableObject(() => {})).toBeUndefined();
	Object.defineProperty(object, PlatformDeclaration, { value: {} });
	expect(inspectRivetWebSocketDurableObject(object)).toBeUndefined();
});

it("rejects accessor-backed component metadata without executing it", () => {
	const input = options();
	const getter = vi.fn(() => input.component.digest);
	Object.defineProperty(input.component, "digest", {
		enumerable: true,
		get: getter,
	});
	expect(() => createRivetWebSocketDurableObject(input)).toThrow(
		"rivet_websocket.invalid_component",
	);
	expect(getter).not.toHaveBeenCalled();
});

it("rejects proxy-backed component metadata without reading it", () => {
	const input = options();
	const get = vi.fn(() => {
		throw new Error("must not execute");
	});
	input.component = new Proxy(input.component, { get });
	expect(() => createRivetWebSocketDurableObject(input)).toThrow(
		"rivet_websocket.invalid_component",
	);
	expect(get).not.toHaveBeenCalled();
});

it("rejects unsupported replay, outbound connections, and additional ports", () => {
	const input = options();
	expect(() =>
		createRivetWebSocketDurableObject({
			...input,
			definition: bindle("chat", (b) => ({
				websocket: b.websocket().allow("accept"),
			})),
		}),
	).toThrow("rivet_websocket.unsupported_application");
	expect(() =>
		createRivetWebSocketDurableObject({
			...input,
			definition: bindle("chat", (b) => ({
				websocket: b
					.websocket()
					.allow("connect")
					.with(sessionReplay({ enabled: false })),
			})),
		}),
	).toThrow("rivet_websocket.unsupported_connect");
	expect(() =>
		createRivetWebSocketDurableObject({
			...input,
			definition: bindle("chat", (b) => {
				const store = b.kv();
				return {
					store,
					websocket: b
						.websocket()
						.allow("accept")
						.with(sessionReplay({ enabled: false }))
						.dependsOn(store),
				};
			}),
		}),
	).toThrow("rivet_websocket.unsupported_application");
});

it("rejects an accessor in the replay declaration without executing it", () => {
	const input = options();
	const getter = vi.fn(() => false);
	const config = Object.defineProperty({}, "enabled", {
		enumerable: true,
		get: getter,
	});
	const resource = input.definition.resources.websocket;
	if (!resource) throw new Error("missing WebSocket declaration");
	const websocket = {
		...resource,
		annotations: [{ provider: "hobo", option: "session-replay", config }],
	};
	const definition = {
		...input.definition,
		resources: { ...input.definition.resources, websocket },
	};
	expect(() =>
		createRivetWebSocketDurableObject({ ...input, definition }),
	).toThrow("rivet_websocket.unsupported_application");
	expect(getter).not.toHaveBeenCalled();
});
