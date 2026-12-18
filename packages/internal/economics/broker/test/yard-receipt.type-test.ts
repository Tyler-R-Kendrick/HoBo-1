import type {
	BudgetReservation,
	HostingQuote,
	LocalHostingProof,
	YardPlacementReceipt,
} from "../src/index.js";

declare const receipt: YardPlacementReceipt;
if (receipt.fundingSource === "budget") {
	const quote: HostingQuote = receipt.hostingQuote;
	const reservation: BudgetReservation = receipt.budgetReservation;
	const evaluated: "evaluated" = receipt.budgetEvaluation;
	const local: undefined = receipt.localHostingProof;
	void [quote, reservation, evaluated, local];
} else {
	const proof: LocalHostingProof = receipt.localHostingProof;
	const notEvaluated: "not-evaluated" = receipt.budgetEvaluation;
	const catalog: "catalog" = receipt.costRouting;
	const reservation: undefined = receipt.budgetReservation;
	void [proof, notEvaluated, catalog, reservation];
}
