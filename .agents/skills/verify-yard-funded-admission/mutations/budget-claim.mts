import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	countedReplace,
	replacePattern,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_YARD_FUNDED_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const replace = (text: string, before: string, after: string) =>
	countedReplace(text, before, after);

const noBoundary = (text: string) =>
	replace(
		replace(text, "budgetClaimCurrent() &&", "true &&"),
		"budgetClaimCurrent();",
		"true;",
	);

const noPersistedClaim = (text: string) =>
	replace(
		replace(
			text,
			"!budgetClaimMatches(financial.authority.lookup(reservationId)) ||",
			"false ||",
		),
		"budgetClaimMatches(\n\t\t\t\t\t\t\tbudgetLookup.call(budgetAuthority, reservationId),\n\t\t\t\t\t\t) &&",
		"true &&",
	);

function noExecution(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/\(!requireExecution \|\|\s*reservation\.executionDigest ===\s*budgetClaimBinding\.executionDigest\)/,
		"true",
		1,
	);
	if (found !== 1) throw new Error("execution binding guard not found");
	return changed;
}

const noUncertainExecution = (text: string) =>
	replace(
		text,
		'(reservation.executionDigest === binding.executionDigest ||\n\t\t\t\t\t(!budgetExecutionClaimed && reservation.executionDigest === ""))',
		"true",
	);

const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
	["claim-attempt", (text) => replace(text, "budgetExecutionClaimAttempted = true;", "budgetExecutionClaimAttempted = false;"), "generation-budget-claim-commits-then-fails"],
	["claim-report", (text) => replace(text, "budgetExecutionClaimAttempted && !budgetExecutionClaimed", "false"), "generation-budget-claim-fails"],
	["uncertain-return", (text) => replace(text, "matches(marked) &&", "true &&"), "generation-budget-claim-uncertain-wrong-binding"],
	["uncertain-stored", (text) => replace(text, "matches(stored) &&", "true &&"), "generation-budget-claim-uncertain-not-stored"],
	["claim-return", (text) => replace(text, "!budgetClaimMatches(claimed) ||", "false ||"), "generation-budget-fence-wrong-binding"],
	["claim-persisted", noPersistedClaim, "generation-budget-fence-not-stored"],
	["claim-boundary", noBoundary, "generation-budget-fence-changed-before-provider"],
	["claim-quote", (text) => replace(text, "reservation.quoteId === budgetClaimBinding.quoteId &&", "true &&"), "generation-budget-fence-wrong-quote"],
	["claim-quote-digest", (text) => replace(text, "reservation.quoteDigest === budgetClaimBinding.quoteDigest &&", "true &&"), "generation-budget-fence-wrong-digest"],
	["claim-amount", (text) => replace(text, "reservation.reservedMicros === budgetClaimBinding.reservedMicros &&", "true &&"), "generation-budget-fence-wrong-amount"],
	["claim-identity", (text) => replace(text, "budgetIdentityKey(reservation.identity) ===\n\t\t\t\t\t\t\tbudgetClaimBinding.identityKey &&", "true &&"), "generation-budget-fence-wrong-identity"],
	["claim-execution", noExecution, "generation-budget-fence-wrong-execution"],
	["hold-return", (text) => replace(text, "!budgetClaimMatches(budgetReservation, false) ||", "false ||"), "generation-budget-reserve-wrong-binding"],
	["hold-stored", (text) => replace(text, "!budgetClaimMatches(previous, false)", "false"), "generation-budget-hold-wrong-binding"],
	["uncertain-quote-digest", (text) => replace(text, "reservation.quoteDigest === binding.quoteDigest &&", "true &&"), "generation-budget-claim-uncertain-returned-quote-digest"],
	["uncertain-snapshot", (text) => replace(text, "reservation.quoteId === binding.quoteId &&", "reservation.quoteId === budgetReservation?.quoteId &&"), "generation-budget-claim-uncertain-mutable-hold"],
	["uncertain-execution-domain", noUncertainExecution, "generation-budget-claim-uncertain-both-wrong-execution"],
	["uncertain-execution-agreement", (text) => replace(text, "marked.executionDigest === stored?.executionDigest &&", "true &&"), "generation-budget-claim-uncertain-stored-expected-execution"],
	["uncertain-known-claim", (text) => replace(text, "!budgetExecutionClaimed && reservation.executionDigest === \"\"", "reservation.executionDigest === \"\""), "wrong-generated-yard-uncertainty-both-missing-execution"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-yard-budget-claim-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	tailLength: 4000,
	controlFailure: (name, output) => `${name} control failed:\n${output}`,
	missingFailure: (name, output) =>
		`${name} expected assertion missing:\n${output}`,
	cases: cases.map(([name, mutate, pattern]) => ({
		name,
		file: "src/yard-placement/deploy.ts",
		test: "test/yard-event-store-folds.test.ts",
		pattern,
		mutate,
	})),
});
