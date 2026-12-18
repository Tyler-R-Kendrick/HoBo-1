import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { authorizeObservedPools } from "../src/pool-authorization.js";

const law = "paid runner capacity requires a claim for that runner";
const histories = [
	{ offer: "free", claim: "absent", eligible: true },
	{ offer: "paid", claim: "absent", eligible: false },
	{ offer: "paid", claim: "matching", eligible: true },
	{ offer: "paid", claim: "other", eligible: false },
	{ offer: "paid", claim: "failed", eligible: false },
	{ offer: "unclassified", claim: "absent", eligible: false },
	{ offer: "mislabelled-paid", claim: "absent", eligible: false },
] as const;

oracleProperty({
	id: "ci-pool-funding-admission",
	owns: ["src/pool-authorization.ts#authorizeObservedPools"],
	law: {
		statement:
			"A pool can retain paid or unknown-price capacity only when a funding authority confirms a claim for that pool's exact runner. Missing, unrelated, or failed authorization contributes no capacity; verified free capacity remains available.",
		authority:
			"PR routing requires an independently verified capacity and Broker claim; scripts/ci/route-runner.mts, PrBatchCapacityVerifier",
		limits:
			"One observed pool and one independently supplied claim; queue health and claim issuance have separate checks.",
	},
	histories,
	label: (h) => `${h.offer}: ${h.claim}`,
	model: (h) => ({
		slots: h.eligible ? 2 : 0,
		health: h.eligible ? "healthy" : "down",
	}),
	async driver(h, observe) {
		const pool = {
			id: "pool",
			label: "runner-a",
			tier: h.offer === "free" ? "fleet" : "agent37",
			health: "healthy",
			freeSlots: 2,
			reason: "observed",
			priceClass:
				h.offer === "unclassified"
					? undefined
					: h.offer === "free" || h.offer === "mislabelled-paid"
						? ("free" as const)
						: ("prepaid" as const),
		};
		const authorize =
			h.claim === "absent"
				? undefined
				: async (runner: string) => {
						if (h.claim === "failed") throw new Error("authority unavailable");
						return (
							runner === (h.claim === "matching" ? "runner-a" : "runner-b")
						);
					};
		try {
			const [result] = await authorizeObservedPools([pool], authorize);
			observe("admission", {
				slots: result?.freeSlots,
				health: result?.health,
			});
		} catch {
			observe("admission", { outcome: "error" });
		}
	},
	check(_h, trace, expected) {
		return differs("admission", law, trace[0]?.value, expected) ?? pass;
	},
});
