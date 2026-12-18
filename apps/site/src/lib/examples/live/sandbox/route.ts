import { chooseOffer, validBudget } from "../budget.js";
import type { SandboxProvider } from "./providers.js";
export function chooseSandbox(
	providers: readonly SandboxProvider[],
	budgetCents: number,
) {
	if (!providers.length)
		throw new Error("Connect a provider key for this type of sandbox.");
	if (!validBudget(budgetCents))
		throw new Error("Enter a valid sandbox budget.");
	const selected = chooseOffer(
		providers,
		(p) => Math.round(p.estimatedCents * 10000),
		budgetCents,
	);
	if (!selected)
		throw new Error(
			"No eligible sandbox fits this budget. Nothing was started.",
		);
	return selected;
}
