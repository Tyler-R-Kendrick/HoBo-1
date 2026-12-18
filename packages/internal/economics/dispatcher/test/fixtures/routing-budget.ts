import { scopedBudgetSignalUpdate } from "../../../broker/src/budget-signal-admission.js";
import { foldBudgetSignals } from "../../../broker/src/budget-signals.js";
export function routingBudget(tenantId: string) {
	const identity = {
		tenantId,
		budgetId: "hosting",
		periodId: "manual-1",
		policyRevision: "r1",
	};

	const accounting = ["usage", "credit", "usage"].map((kind) =>
		kind === "usage"
			? { type: "meter.UsageRecorded", data: { ...identity, costUsd: 100 } }
			: { type: "budget.CreditApplied", data: { ...identity, amountUsd: 100 } },
	);
	const signals = foldBudgetSignals(accounting, {
		budgetUsd: 100,
		thresholds: [0.8],
		identity,
	}).signals;
	return {
		identity,
		admitSignal: scopedBudgetSignalUpdate,
		transition(cycle = 1) {
			const fact = signals.find((event) => event.data.cycle === cycle);
			if (!fact) throw new Error("missing routing budget transition");
			return { kind: "budget" as const, fact };
		},
	};
}
