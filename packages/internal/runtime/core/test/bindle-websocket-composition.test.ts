import { afterEach, expect, it, vi } from "vitest";
import {
	aliasAsyncComponentHost,
	isAsyncComponentHostRevoked,
	registerAsyncComponentHost,
	revokeAsyncComponentHost,
} from "../src/bindle-async-component.js";
import { instantiateBindleAsync } from "../src/bindle-storage-component.js";
import { bindStartedWebSocketApplication } from "../src/bindle-websocket-application.js";
import { createWebSocketWitHost } from "../src/websocket-wit-host.js";

afterEach(() => vi.unstubAllGlobals());
it("binds a verified composed component only to the host that started it", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const options = {
		scope: "room",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 64,
			inFlight: 1,
			sendTimeoutMs: 100,
		},
		allow: ["accept"] as const,
	};
	const host = createWebSocketWitHost(options);
	const other = createWebSocketWitHost({ ...options, scope: "other" });
	const kv = {
		get: async () => ({ tag: "ok", val: undefined }) as const,
		set: async () => ({ tag: "ok" }) as const,
		delete: async () => ({ tag: "ok" }) as const,
	};
	registerAsyncComponentHost(kv, {
		available: () => true,
		occupied: () => false,
		fail: () => {},
		starting: false,
		unresolved: false,
		deadline: 0,
	});
	const handler = {
		onOpen: async () => ({ tag: "handled" }) as const,
		onMessage: async () => ({ tag: "handled" }) as const,
		onClose: async () => ({ tag: "handled" }) as const,
	};
	const hosts = { websocket: host.wit, kv };
	const component = {
		digest: `sha256:${"a".repeat(64)}`,
		imports: ["hobo:websocket/sockets@0.1.0", "hobo:keyvalue/store@0.1.0"],
		instantiate: () => ({ handler }),
	};
	const start = () =>
		instantiateBindleAsync(hosts, { component, verify: () => true });
	const first = await start();
	const second = await start();
	const limits = { inFlight: 1, timeoutMs: 100 };
	expect(bindStartedWebSocketApplication(host, first, limits)).toEqual({
		status: "unverified-start",
	});
	expect(bindStartedWebSocketApplication(other, second, limits)).toEqual({
		status: "unverified-start",
	});
	expect(
		bindStartedWebSocketApplication(
			host,
			{ status: "started", value: { handler } },
			limits,
		),
	).toEqual({ status: "unverified-start" });
	expect(bindStartedWebSocketApplication(host, second, limits).status).toBe(
		"started",
	);
	expect(await start()).toEqual({ status: "busy" });
	expect(
		await instantiateBindleAsync(
			{ kv },
			{
				component: { ...component, imports: ["hobo:keyvalue/store@0.1.0"] },
				verify: () => true,
			},
		),
	).toEqual({ status: "busy" });
});

it.each(["unknown-callback", "invalid-handler", "revoked-port"] as const)(
	"retires every composed host after %s",
	async (failure) => {
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		const socket = createWebSocketWitHost({
			scope: "room",
			limits: {
				connections: 1,
				topicsPerConnection: 1,
				frameBytes: 64,
				inFlight: 1,
				sendTimeoutMs: 100,
			},
			allow: ["accept"],
		});
		const kv = {
			get: async () => ({ tag: "ok", val: undefined }) as const,
			set: async () => ({ tag: "ok" }) as const,
			delete: async () => ({ tag: "ok" }) as const,
		};
		let available = true;
		registerAsyncComponentHost(kv, {
			available: () => available,
			occupied: () => false,
			fail: () => {
				available = false;
			},
			starting: false,
			unresolved: false,
			deadline: 0,
		});
		const handler = {
			onOpen: async () => ({ tag: "handled" }) as const,
			onMessage: async () => ({ tag: "unknown" }) as const,
			onClose: async () => ({ tag: "handled" }) as const,
		};
		const start = await instantiateBindleAsync(
			{ websocket: socket.wit, kv },
			{
				component: {
					digest: `sha256:${"a".repeat(64)}`,
					imports: [
						"hobo:websocket/sockets@0.1.0",
						"hobo:keyvalue/store@0.1.0",
					],
					instantiate: () => (failure === "invalid-handler" ? {} : { handler }),
				},
				verify: () => true,
			},
		);
		const bound = bindStartedWebSocketApplication(socket, start, {
			inFlight: 1,
			timeoutMs: 100,
		});
		if (failure === "invalid-handler")
			expect(bound.status).toBe("invalid-handler");
		else if (failure === "revoked-port") {
			if (bound.status !== "started") throw new Error("handler did not bind");
			revokeAsyncComponentHost(kv);
			expect(available).toBe(false);
			expect(socket.isAvailable()).toBe(false);
		} else {
			if (bound.status !== "started") throw new Error("handler did not bind");
			const attached = socket.attach("peer", { send: async () => "accepted" });
			if (attached.kind !== "attached") throw new Error("attach failed");
			const peer = socket.connectionRef(attached.connection);
			if (!peer) throw new Error("peer missing");
			expect(
				await bound.callbacks.onMessage(peer, { tag: "text", val: "hello" }),
			).toEqual({ tag: "unknown" });
		}
		expect(available).toBe(false);
		expect(isAsyncComponentHostRevoked(kv)).toBe(true);
		expect(socket.isAvailable()).toBe(false);
	},
);

it.each(["restart", "revoke"] as const)(
	"refuses a composed result when its key-value host changes: %s",
	async (change) => {
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		const host = createWebSocketWitHost({
			scope: "room",
			limits: {
				connections: 1,
				topicsPerConnection: 1,
				frameBytes: 64,
				inFlight: 1,
				sendTimeoutMs: 100,
			},
			allow: ["accept"],
		});
		const kv = {
			get: async () => ({ tag: "ok", val: undefined }) as const,
			set: async () => ({ tag: "ok" }) as const,
			delete: async () => ({ tag: "ok" }) as const,
		};
		registerAsyncComponentHost(kv, {
			available: () => true,
			occupied: () => false,
			fail: () => {},
			starting: false,
			unresolved: false,
			deadline: 0,
		});
		const handler = {
			onOpen: async () => ({ tag: "handled" }) as const,
			onMessage: async () => ({ tag: "handled" }) as const,
			onClose: async () => ({ tag: "handled" }) as const,
		};
		const digest = `sha256:${"a".repeat(64)}`;
		const first = await instantiateBindleAsync(
			{ websocket: host.wit, kv },
			{
				component: {
					digest,
					imports: [
						"hobo:websocket/sockets@0.1.0",
						"hobo:keyvalue/store@0.1.0",
					],
					instantiate: () => ({ handler }),
				},
				verify: () => true,
			},
		);
		if (change === "restart") {
			const second = await instantiateBindleAsync(
				{ kv },
				{
					component: {
						digest,
						imports: ["hobo:keyvalue/store@0.1.0"],
						instantiate: () => ({}),
					},
					verify: () => true,
				},
			);
			expect(second.status).toBe("started");
		} else revokeAsyncComponentHost(kv);
		expect(
			bindStartedWebSocketApplication(host, first, {
				inFlight: 1,
				timeoutMs: 100,
			}),
		).toEqual({ status: "unverified-start" });
	},
);

it("invalidates an earlier start when another alias of its lifecycle starts", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const host = createWebSocketWitHost({
		scope: "room",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 64,
			inFlight: 1,
			sendTimeoutMs: 100,
		},
		allow: ["accept"],
	});
	const alias = { ...host.wit };
	aliasAsyncComponentHost(host.wit, alias);
	const handler = {
		onOpen: async () => ({ tag: "handled" }) as const,
		onMessage: async () => ({ tag: "handled" }) as const,
		onClose: async () => ({ tag: "handled" }) as const,
	};
	const component = {
		digest: `sha256:${"a".repeat(64)}`,
		imports: ["hobo:websocket/sockets@0.1.0"],
		instantiate: () => ({ handler }),
	};
	const first = await instantiateBindleAsync(
		{ websocket: host.wit },
		{ component, verify: () => true },
	);
	const second = await instantiateBindleAsync(
		{ websocket: alias },
		{ component, verify: () => true },
	);
	const limits = { inFlight: 1, timeoutMs: 100 };
	expect(bindStartedWebSocketApplication(host, first, limits)).toEqual({
		status: "unverified-start",
	});
	expect(bindStartedWebSocketApplication(host, second, limits)).toEqual({
		status: "unverified-start",
	});
});
