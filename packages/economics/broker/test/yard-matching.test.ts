import { describe, expect, it } from "vitest";
import type { JsonObject } from "../src/json.js";

import { matchYard } from "../src/yard-placement/matching.js";
import type {
	YardInstanceRegistration,
	YardLayout,
	YardPlacementRequest,
} from "../src/yard-placement/types.js";

function layout(overrides: Partial<YardLayout> = {}): YardLayout {
	return {
		regions: [],
		require: [],
		prefer: [],
		residency: [],
		isolation: [],
		network: [],
		componentHosts: [],
		labels: {},
		properties: {},
		camps: [],
		...overrides,
	};
}

function yard(
	overrides: Partial<YardInstanceRegistration> = {},
): YardInstanceRegistration {
	return {
		schemaVersion: "hobo.yard-instance/v1",
		yardId: "y1",
		ownerTenantId: "t1",
		providerId: "local",
		runtimeId: "wasm",
		layout: layout(),
		capabilities: [],
		status: "ready",
		health: { observedAt: "2026-01-01T00:00:00Z", generation: 1, signals: [] },
		capacity: { classes: { small: 4 }, reservations: {} },

		registryCatalogHash: "sha256:cat" as never,

		resolverCatalogHash: "sha256:res" as never,

		conformanceHash: "sha256:conf" as never,
		labels: {},
		registrationSeq: 1,
		...overrides,
	} as YardInstanceRegistration;
}

function request(
	overrides: Partial<YardPlacementRequest> = {},
): YardPlacementRequest {
	return {
		requestId: "req-1",
		selectionMode: "compatible",
		requestedLayout: layout(),

		bindleManifestHash: "sha256:m" as never,

		bindleRequirementsHash: "sha256:r" as never,
		allowGenerationRequested: false,
		...overrides,
	} as YardPlacementRequest;
}

const match = (
	req: YardPlacementRequest,
	yards: YardInstanceRegistration[],
	options: JsonObject = {},
) =>
	matchYard(
		req,

		{ yards, snapshotSeq: 1 } as never,

		{ ownerTenantId: "t1", ...options } as never,
	);

const failuresFor = (
	req: YardPlacementRequest,
	y: YardInstanceRegistration,
	options: JsonObject = {},
) => match(req, [y], options).candidates[0]?.hardFailures ?? [];

describe("the happy path", () => {
	it("selects a ready yard in the same tenant", () => {
		const decision = match(request(), [yard()]);
		expect(decision.outcome).toBe("existing-yard");
		expect(decision.winnerYardId).toBe("y1");
	});

	it("says which yard it chose and why", () => {
		expect(match(request(), [yard()]).rationale).toContain("y1");
	});
});

describe("tenancy and readiness", () => {
	it("rejects a yard owned by another tenant", () => {
		expect(failuresFor(request(), yard({ ownerTenantId: "t2" }))).toContain(
			"owner-tenant-mismatch",
		);
	});

	it.each([
		"registering",
		"attesting",
		"degraded",
		"draining",
		"offline",
	])("rejects a yard whose status is %s", (status) => {
		expect(failuresFor(request(), yard({ status: status as never }))).toContain(
			`status-${status}`,
		);
	});

	it("reports no compatible yard when everything is unready", () => {
		const decision = match(request(), [yard({ status: "draining" })]);
		expect(decision.outcome).toBe("rejected");
	});
});

describe("provider and runtime filters", () => {
	it("rejects a provider mismatch", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ providerId: "aws" }) }),
				yard(),
			),
		).toContain("provider-mismatch");
	});

	it("ignores the provider when the request does not name one", () => {
		expect(failuresFor(request(), yard({ providerId: "aws" }))).toEqual([]);
	});

	it("rejects a runtime mismatch", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ runtimeId: "oci" }) }),
				yard(),
			),
		).toContain("runtime-mismatch");
	});
});

describe("region matching", () => {
	it("accepts a region the yard's layout declares", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ regions: ["eu-west-1"] }) }),
				yard({ layout: layout({ regions: ["eu-west-1"] }) }),
			),
		).toEqual([]);
	});

	it("accepts a region declared as a region: capability", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ regions: ["eu-west-1"] }) }),
				yard({
					layout: layout({ regions: ["us-east-1"] }),
					capabilities: ["region:eu-west-1"],
				}),
			),
		).toEqual([]);
	});

	it("rejects a region the yard does not offer", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ regions: ["eu-west-1"] }) }),
				yard({ layout: layout({ regions: ["us-east-1"] }) }),
			),
		).toContain("region-missing:eu-west-1");
	});

	it("treats a yard declaring no regions as accepting any", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ regions: ["eu-west-1"] }) }),
				yard(),
			),
		).toEqual([]);
	});

	it("reports every missing region, not just the first", () => {
		const failures = failuresFor(
			request({ requestedLayout: layout({ regions: ["a", "b"] }) }),
			yard({ layout: layout({ regions: ["c"] }) }),
		);
		expect(failures).toEqual(
			expect.arrayContaining(["region-missing:a", "region-missing:b"]),
		);
	});
});

describe("capability, isolation and network requirements", () => {
	it("accepts a requirement met by a capability", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ require: ["gpu"] }) }),
				yard({ capabilities: ["gpu"] }),
			),
		).toEqual([]);
	});

	it("accepts a requirement met by the yard's own layout", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ require: ["gpu"] }) }),
				yard({ layout: layout({ require: ["gpu"] }) }),
			),
		).toEqual([]);
	});

	it("rejects an unmet requirement", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ require: ["gpu"] }) }),
				yard(),
			),
		).toContain("capability-missing:gpu");
	});

	it("accepts isolation from either layout or capabilities", () => {
		for (const y of [
			yard({ layout: layout({ isolation: ["vm"] }) }),
			yard({ capabilities: ["vm"] }),
		])
			expect(
				failuresFor(
					request({ requestedLayout: layout({ isolation: ["vm"] }) }),
					y,
				),
			).toEqual([]);
	});

	it("rejects unmet isolation", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ isolation: ["vm"] }) }),
				yard(),
			),
		).toContain("isolation-missing:vm");
	});

	it("accepts network from either layout or capabilities", () => {
		for (const y of [
			yard({ layout: layout({ network: ["private"] }) }),
			yard({ capabilities: ["private"] }),
		])
			expect(
				failuresFor(
					request({ requestedLayout: layout({ network: ["private"] }) }),
					y,
				),
			).toEqual([]);
	});

	it("rejects unmet network", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ network: ["private"] }) }),
				yard(),
			),
		).toContain("network-missing:private");
	});
});

describe("component hosts", () => {
	it("accepts a host the yard's layout declares", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ componentHosts: ["wasmtime"] }) }),
				yard({ layout: layout({ componentHosts: ["wasmtime"] }) }),
			),
		).toEqual([]);
	});

	it("accepts a host declared with the host: prefix", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ componentHosts: ["wasmtime"] }) }),
				yard({ capabilities: ["host:wasmtime"] }),
			),
		).toEqual([]);
	});

	it("rejects an unavailable host", () => {
		expect(
			failuresFor(
				request({ requestedLayout: layout({ componentHosts: ["wasmtime"] }) }),
				yard(),
			),
		).toContain("component-host-missing:wasmtime");
	});
});

describe("bindle runtimes, properties, exact mode, generation, determinism, and empty inventory", () => {
	it("handles bindle runtime soft matching & capability declarations and property checks", () => {
		expect(
			failuresFor(request(), yard(), { bindleRuntimes: ["wasmtime"] }),
		).toEqual([]);
		expect(
			failuresFor(
				request(),
				yard({ layout: layout({ componentHosts: ["jvm"] }) }),
				{ bindleRuntimes: ["wasmtime"] },
			),
		).toContain("bindle-runtime-missing:wasmtime");
		for (const cap of ["runtime:wasmtime", "wasmtime"]) {
			expect(
				failuresFor(
					request(),
					yard({
						layout: layout({ componentHosts: ["jvm"] }),
						capabilities: [cap],
					}),
					{ bindleRuntimes: ["wasmtime"] },
				),
			).toEqual([]);
		}
		expect(
			failuresFor(
				request({ requestedLayout: layout({ properties: { tier: "gold" } }) }),
				yard({ layout: layout({ properties: { tier: "gold" } }) }),
			),
		).toEqual([]);
		expect(
			failuresFor(
				request({ requestedLayout: layout({ properties: { tier: "gold" } }) }),
				yard({ layout: layout({ properties: { tier: "bronze" } }) }),
			),
		).toContain("property-mismatch:tier");
		expect(
			failuresFor(
				request({ requestedLayout: layout({ properties: { tier: "gold" } }) }),
				yard(),
			),
		).toEqual([]);
	});

	it("handles exact mode, generation requests, determinism, immutability, and empty inventory", () => {
		expect(
			match(request({ selectionMode: "exact", requestedYardId: "y2" }), [
				yard(),
				yard({ yardId: "y2" }),
			]).winnerYardId,
		).toBe("y2");
		const missingId = match(request({ selectionMode: "exact" }), [yard()]);
		expect(missingId.outcome).toBe("rejected");
		expect(missingId.rationale).toMatch(/requires requestedYardId/u);
		expect(
			match(request({ selectionMode: "exact", requestedYardId: "missing" }), [
				yard(),
			]).outcome,
		).toBe("rejected");
		expect(
			match(
				request({
					selectionMode: "exact",
					requestedYardId: "missing",
					allowGenerationRequested: true,
				}),
				[yard()],
			).outcome,
		).toBe("generation-required");
		expect(
			failuresFor(
				request({ selectionMode: "exact", requestedYardId: "y2" }),
				yard(),
			),
		).toContain("exact-id-mismatch");

		const gpu = layout({ require: ["gpu"] });
		expect(
			match(
				request({
					selectionMode: "compatible-or-generate",
					allowGenerationRequested: true,
					requestedLayout: gpu,
				}),
				[yard()],
			).outcome,
		).toBe("generation-required");
		expect(
			match(
				request({
					selectionMode: "compatible-or-generate",
					requestedLayout: gpu,
				}),
				[yard()],
			).outcome,
		).toBe("rejected");
		expect(
			match(request({ allowGenerationRequested: true, requestedLayout: gpu }), [
				yard(),
			]).outcome,
		).toBe("rejected");
		expect(
			match(
				request({
					selectionMode: "compatible-or-generate",
					allowGenerationRequested: true,
				}),
				[yard()],
			).outcome,
		).toBe("existing-yard");

		const a = yard({ yardId: "a", registrationSeq: 9 });
		const b = yard({ yardId: "b", registrationSeq: 1 });
		expect(match(request(), [a, b]).winnerYardId).toBe(
			match(request(), [b, a]).winnerYardId,
		);
		const specific = yard({
			yardId: "specific",
			capabilities: ["gpu"],
			layout: gpu,
		});
		const gpuReq = request({ requestedLayout: gpu });
		expect(
			match(gpuReq, [yard({ yardId: "generic" }), specific]).winnerYardId,
		).toBe("specific");
		expect(
			match(gpuReq, [specific, yard({ yardId: "generic" })]).winnerYardId,
		).toBe("specific");
		expect(match(request(), [yard()])).toEqual(match(request(), [yard()]));
		const decision = match(request(), [yard(), yard({ yardId: "y2" })]);
		expect(decision.candidates).toHaveLength(2);
		expect(Object.isFrozen(decision.candidates[0])).toBe(true);
		expect(match(request(), []).outcome).toBe("rejected");
		expect(
			match(
				request({
					selectionMode: "compatible-or-generate",
					allowGenerationRequested: true,
				}),
				[],
			).outcome,
		).toBe("generation-required");
	});
});
