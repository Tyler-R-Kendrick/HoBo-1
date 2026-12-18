import { randomUUID } from "node:crypto";
import type { CutoverHealthGate } from "../../src/traffic-routing/cutover.js";

export function observation(
	input: Parameters<CutoverHealthGate>[0],
	healthy: boolean,
	observedAt = new Date().toISOString(),
) {
	return {
		healthy,
		observedAt,
		observationId: randomUUID(),
		backendId: input.backendId,
		planId: input.plan.planId,
	};
}
