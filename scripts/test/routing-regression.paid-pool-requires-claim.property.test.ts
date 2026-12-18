import assert from "node:assert/strict";
import { it } from "node:test";
import { authorizeObservedPools } from "../../packages/internal/ci/core/src/pool-authorization.ts";

it("#3492: paid pools need a claim bound to the selected runner", async () => {
	const pool = {
		id: "agent",
		label: "agent",
		tier: "agent37",
		priceClass: "prepaid" as const,
		health: "healthy" as const,
		freeSlots: 2,
		reason: "available",
	};
	for (const claim of [
		undefined,
		async () => false,
		async () => {
			throw new Error("unavailable");
		},
	]) {
		const [result] = await authorizeObservedPools([pool], claim);
		assert.equal(result?.freeSlots, 0);
		assert.equal(result?.health, "down");
	}
	const [funded] = await authorizeObservedPools(
		[pool],
		async (label) => label === "agent",
	);
	assert.equal(funded?.freeSlots, 2);
});
