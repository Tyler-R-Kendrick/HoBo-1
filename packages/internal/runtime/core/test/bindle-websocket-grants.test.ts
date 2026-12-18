import { describe, expect, it } from "vitest";
import { compileBindleWebSocketGrant } from "../src/bindle-websocket-grants.js";
import {
	createBindleWebSocketWitHost,
	createBindleWebSocketWitHostForDefinition,
} from "../src/websocket-wit-host.js";

function graph(allow: string[] = ["accept", "send", "broadcast", "subscribe"]) {
	return {
		bindleName: "chat",
		applicationName: "room",
		resources: {
			room: {
				kind: "websocket",
				name: "room",
				declaredAllow: allow,
				dependsOn: [],
			},
		},
		edges: [],
	};
}

describe("WebSocket Bindle grants", () => {
	it("captures exactly the application's declared operations", () => {
		const input = graph();
		const grant = compileBindleWebSocketGrant(input);
		input.resources.room.declaredAllow.push("connect");
		expect(grant).toEqual({
			resourceName: "room",
			allow: ["accept", "send", "broadcast", "subscribe"],
		});
		expect(Object.isFrozen(grant.allow)).toBe(true);
		expect(compileBindleWebSocketGrant(graph([])).allow).toEqual([]);
	});
	it("uses the declared operations when constructing a host", async () => {
		const input = graph(["accept"]);
		const host = createBindleWebSocketWitHost(input, {
			scope: "activation",
			limits: {
				connections: 1,
				topicsPerConnection: 1,
				frameBytes: 64,
				inFlight: 1,
				sendTimeoutMs: 100,
			},
		});
		input.resources.room.declaredAllow.push("send");
		expect(host.hasGrant("accept")).toBe(true);
		expect(host.hasGrant("send")).toBe(false);
	});
	it("reads grants from the SDK Bindle definition", () => {
		const source = graph(["accept", "send"]);
		const definition = {
			name: source.bindleName,
			resources: source.resources,
			edges: source.edges,
		};
		const scope = createBindleWebSocketWitHostForDefinition(
			definition,
			"room",
			{
				scope: "activation",
				limits: {
					connections: 1,
					topicsPerConnection: 1,
					frameBytes: 64,
					inFlight: 1,
					sendTimeoutMs: 100,
				},
			},
		);
		expect(scope.hasGrant("accept")).toBe(true);
		expect(scope.hasGrant("broadcast")).toBe(false);
		let invoked = false;
		Object.defineProperty(definition, "resources", {
			get() {
				invoked = true;
				return source.resources;
			},
		});
		expect(() =>
			createBindleWebSocketWitHostForDefinition(definition, "room", {
				scope: "activation",
				limits: {
					connections: 1,
					topicsPerConnection: 1,
					frameBytes: 64,
					inFlight: 1,
					sendTimeoutMs: 100,
				},
			}),
		).toThrow("bindle_websocket.invalid_binding");
		expect(invoked).toBe(false);
	});
	it("preserves every subset of the six SDK operations", () => {
		const operations = [
			"accept",
			"connect",
			"close",
			"send",
			"broadcast",
			"subscribe",
		] as const;
		for (let mask = 0; mask < 1 << operations.length; mask++) {
			const selected = operations.filter((_, bit) => (mask & (1 << bit)) !== 0);
			const host = createBindleWebSocketWitHost(graph([...selected]), {
				scope: `case-${mask}`,
				limits: {
					connections: 1,
					topicsPerConnection: 1,
					frameBytes: 64,
					inFlight: 1,
					sendTimeoutMs: 100,
				},
			});
			for (const [bit, operation] of operations.entries())
				expect(host.hasGrant(operation)).toBe((mask & (1 << bit)) !== 0);
		}
	});
	it("refuses invalid, duplicate, sparse and excessive operation declarations", () => {
		for (const operations of [
			["unknown"],
			["accept", "accept"],
			Array(1),
			Array(257).fill("send"),
		]) {
			expect(() => compileBindleWebSocketGrant(graph(operations))).toThrow(
				"bindle_websocket.invalid_binding",
			);
		}
	});
	it("does not grant a differently named or differently typed application", () => {
		const input = graph();
		input.applicationName = "missing";
		expect(() => compileBindleWebSocketGrant(input)).toThrow(
			"bindle_websocket.invalid_binding",
		);
		input.applicationName = "room";
		input.resources.room.kind = "web";
		expect(() => compileBindleWebSocketGrant(input)).toThrow(
			"bindle_websocket.invalid_binding",
		);
	});
	it("does not evaluate a getter or trust a proxy for its operation list", () => {
		const input = graph();
		let invoked = false;
		Object.defineProperty(input.resources.room, "declaredAllow", {
			enumerable: true,
			get() {
				invoked = true;
				return ["accept"];
			},
		});
		expect(() => compileBindleWebSocketGrant(input)).toThrow(
			"bindle_websocket.invalid_binding",
		);
		expect(invoked).toBe(false);
		const proxied = graph(new Proxy(["accept"], {}));
		expect(() => compileBindleWebSocketGrant(proxied)).toThrow(
			"bindle_websocket.invalid_binding",
		);
	});
});
