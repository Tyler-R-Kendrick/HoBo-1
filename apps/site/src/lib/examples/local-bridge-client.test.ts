import { describe, expect, it, vi } from "vitest";

import {
	applyLocalBridgeUrlOverride,
	LOCAL_BRIDGE_DEFAULT_URL,
	probeLocalBridge,
	provisionStationViaLocalBridge,
	resolveLocalBridgeBase,
} from "./local-bridge-client.js";

describe("local bridge client", () => {
	it("defaults to loopback bridge URL", () => {
		expect(resolveLocalBridgeBase(undefined)).toBe(LOCAL_BRIDGE_DEFAULT_URL);
		expect(resolveLocalBridgeBase("")).toBe(LOCAL_BRIDGE_DEFAULT_URL);
		expect(resolveLocalBridgeBase("http://127.0.0.1:8787/")).toBe(
			"http://127.0.0.1:8787",
		);
	});

	it("applies bridge URL overrides for agent regressions", () => {
		expect(applyLocalBridgeUrlOverride("http://127.0.0.1:18787/")).toBe(
			"http://127.0.0.1:18787",
		);
		expect(resolveLocalBridgeBase()).toBe("http://127.0.0.1:18787");
		applyLocalBridgeUrlOverride(LOCAL_BRIDGE_DEFAULT_URL);
	});

	it("rejects a local station provisioned for another yard", async () => {
		const station = {
			stationId: "current",
			targetId: "webernetes",
			yardId: "yard:webernetes",
			homeStationId: "home",
		};
		vi.stubGlobal("fetch", async () =>
			Response.json({
				...station,
				yardId: "yard:lakebed",
				endpointUrl: "http://127.0.0.1:8787/stations/current",
			}),
		);
		try {
			await expect(provisionStationViaLocalBridge(station)).rejects.toThrow(
				"mismatched station details",
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("probes health and returns remediation when unreachable", async () => {
		const fetchMock = vi.fn(async () => {
			throw new Error("offline");
		});
		vi.stubGlobal("fetch", fetchMock);
		const health = await probeLocalBridge("http://127.0.0.1:9");
		expect(health.ok).toBe(false);
		expect(health.remediation).toMatch(
			/static site alone|Stations do not need/i,
		);
		expect(health.remediation).not.toMatch(/Docker required/i);
		vi.unstubAllGlobals();
	});
});
