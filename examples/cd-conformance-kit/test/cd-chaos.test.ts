import { CD_CHAOS_FAULTS, runCdChaos } from "@hobo/testing-conformance";
import { describe, expect, it } from "vitest";
import { type ChaosMutant, refChaosHarness } from "../src/index.js";
import { failed, summary } from "./report.js";

describe("CD chaos lane", () => {
	it("every fault keeps its invariants and recovers (never wedged)", async () => {
		const report = await runCdChaos(refChaosHarness());
		expect(summary(report)).toBe("");
		expect(Object.keys(report.assertions)).toHaveLength(
			CD_CHAOS_FAULTS.length * 2,
		);
	});
	it.each<[ChaosMutant, string]>([
		["reapplies-after-crash", "reconciler-killed-mid-converge:invariants"],
		["lost-checkpoint", "store-failover:invariants"],
		["trusts-flapping-agent", "agent-flapping-conditions:invariants"],
		["failover-storm", "mass-lease-loss:invariants"],
		["purges-early", "mass-lease-loss:invariants"],
		["wedges-after-outage", "source-registry-outage:recovers"],
		["trusts-payload", "source-registry-outage:invariants"],
	])("catches a system that %s (%s)", async (mutant, assertion) => {
		expect(failed(await runCdChaos(refChaosHarness(mutant)))).toContain(
			assertion,
		);
	});
});
