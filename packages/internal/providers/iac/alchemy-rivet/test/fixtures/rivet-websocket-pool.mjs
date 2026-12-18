import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle, sessionReplay } from "@hobo/bindles";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	createRivetWebSocketDurableObject,
	createRivetWebSocketKvDurableObject,
} from "../../src/rivet-websocket-durable-object.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { bootstrap } = await import(
	pathToFileURL(join(root, "lib/internal/Bootstrap.js")).href
);
let next = 0;
const componentDirectory = process.env.HOBO_TEST_WEBSOCKET_COMPONENT;
if (!componentDirectory) throw new Error("WebSocket component is required");
const { instantiate } = await import(
	pathToFileURL(join(componentDirectory, "guest.js")).href
);
globalThis.__ALCHEMY_RUNTIME__ = true;
const composed = process.env.HOBO_TEST_WEBSOCKET_COMPOSED === "yes";
const definition = bindle("chat", (b) => {
	const websocket = b
		.websocket()
		.allow("accept", "connect", "send", "subscribe", "broadcast", "close")
		.with(sessionReplay({ enabled: false }));
	if (!composed) return { websocket };
	const store = b.kv().allow("get", "set");
	return { websocket: websocket.dependsOn(store), store };
});
const factory = (imports) =>
	instantiate(
		async (name) =>
			WebAssembly.compile(await readFile(join(componentDirectory, name))),
		imports,
	);
const digest = `sha256:${createHash("sha256")
	.update(await readFile(join(dirname(componentDirectory), "guest.wasm")))
	.digest("hex")}`;
const WebSocketObject = composed
	? createRivetWebSocketKvDurableObject({
			id: "websocket",
			main: import.meta.url,
			definition,
			applicationName: "websocket",
			resourceName: "store",
			pool: Layer.succeed(PoolHost, {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			}),
			storageOptions: {
				namespace: "chat:store",
				maxInFlight: 4,
				timeoutMs: 5000,
			},
			scopeLimits: { maxInFlight: 4, timeoutMs: 5000, verify: () => true },
			socketLimits: {
				connections: 4,
				topicsPerConnection: 2,
				frameBytes: 100,
				inFlight: 4,
				sendTimeoutMs: 2000,
			},
			callbackLimits: { inFlight: 4, timeoutMs: 5000 },
			outbound: {
				verify: (endpoint) =>
					endpoint === process.env.HOBO_TEST_OUTBOUND_ENDPOINT,
				pendingFrames: 4,
			},
			component: {
				digest,
				imports: ["hobo:websocket/sockets@0.1.0", "hobo:keyvalue/store@0.1.0"],
				instantiate: factory,
			},
			verify: (candidate) =>
				candidate.digest === digest && candidate.instantiate === factory,
			nextConnection: () => ({
				id: `connection-${++next}`,
				metadata: { path: "/" },
			}),
			observe: ({ event, outcome }) => {
				if (event !== "admission" && outcome.tag !== "handled")
					throw new Error(`component ${event}: ${outcome.tag}`);
			},
		})
	: createRivetWebSocketDurableObject({
			id: "websocket",
			main: import.meta.url,
			pool: Layer.effect(
				PoolHost,
				Effect.sync(() => {
					process.stdout.write("native-websocket-pool-built\n");
					return {
						deployExternal: () => Effect.void,
						deployDockerfile: () => Effect.void,
						deployCrate: () => Effect.void,
					};
				}),
			),
			definition,
			applicationName: "websocket",
			limits: {
				connections: 4,
				topicsPerConnection: 2,
				frameBytes: 100,
				inFlight: 4,
				sendTimeoutMs: 2000,
			},
			callbackLimits: { inFlight: 4, timeoutMs: 2000 },
			outbound: {
				verify: (endpoint) =>
					endpoint === process.env.HOBO_TEST_OUTBOUND_ENDPOINT,
				pendingFrames: 4,
			},
			component: {
				digest,
				imports: ["hobo:websocket/sockets@0.1.0"],
				instantiate: factory,
			},
			verify: (candidate) =>
				candidate.digest === digest && candidate.instantiate === factory,
			nextConnection: () => ({
				id: `connection-${++next}`,
				metadata: { path: "/" },
			}),
			observe: ({ event, outcome }) => {
				if (event !== "admission" && outcome.tag !== "handled")
					throw new Error(`component ${event}: ${outcome.tag}`);
			},
		});
await bootstrap([WebSocketObject]);
