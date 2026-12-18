import { fileURLToPath } from "node:url";
import {
	countedReplace,
	loggedSkillMutants,
	occurrences,
	replaceOnce,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_YARD_FUNDED_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const replace = (text: string, before: string, after: string) =>
	countedReplace(text, before, after);

function noBoundary(text: string): string {
	return replace(
		replace(text, "budgetClaimCurrent() &&", "true &&"),
		"budgetClaimCurrent();",
		"true;",
	);
}

function noPersistedClaim(text: string): string {
	return replace(
		replace(
			text,
			"!budgetClaimMatches(financial.authority.lookup(reservationId)) ||",
			"false ||",
		),
		"budgetClaimMatches(\n\t\t\t\t\t\t\tbudgetLookup.call(budgetAuthority, reservationId),\n\t\t\t\t\t\t) &&",
		"true &&",
	);
}

function policyQuote(text: string): string {
	const guard =
		"toJsonString(HostingQuoteSchema, policyQuote) !== expectedQuote ||";
	if (occurrences(text, guard) !== 2)
		throw new Error("policy quote guard count changed");
	return replaceOnce(text, guard, "");
}

function noUncertainExecution(text: string): string {
	return replace(
		text,
		'(reservation.executionDigest === binding.executionDigest ||\n\t\t\t\t\t(!budgetExecutionClaimed && reservation.executionDigest === ""))',
		"true",
	);
}

const folds = "yard-event-store-folds.test.ts";
const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
		["policy-quote", policyQuote, "yard-funded-quote-race.test.ts"],
		[
			"claim-attempt",
			(text) =>
				replace(
					text,
					"budgetExecutionClaimAttempted = true;",
					"budgetExecutionClaimAttempted = false;",
				),
			folds,
		],
		[
			"claim-report",
			(text) =>
				replace(
					text,
					"budgetExecutionClaimAttempted && !budgetExecutionClaimed",
					"false",
				),
			folds,
		],
		[
			"uncertain-return",
			(text) => replace(text, "matches(marked) &&", "true &&"),
			folds,
		],
		[
			"uncertain-stored",
			(text) => replace(text, "matches(stored) &&", "true &&"),
			folds,
		],
		[
			"claim-return",
			(text) => replace(text, "!budgetClaimMatches(claimed) ||", "false ||"),
			folds,
		],
		["claim-persisted", noPersistedClaim, folds],
		["claim-boundary", noBoundary, folds],
		[
			"uncertain-quote-digest",
			(text) =>
				replace(
					text,
					"reservation.quoteDigest === binding.quoteDigest &&",
					"true &&",
				),
			folds,
		],
		[
			"uncertain-snapshot",
			(text) =>
				replace(
					text,
					"reservation.quoteId === binding.quoteId &&",
					"reservation.quoteId === budgetReservation?.quoteId &&",
				),
			folds,
		],
		["uncertain-execution-domain", noUncertainExecution, folds],
		[
			"uncertain-execution-agreement",
			(text) =>
				replace(
					text,
					"marked.executionDigest === stored?.executionDigest &&",
					"true &&",
				),
			folds,
		],
		[
			"uncertain-known-claim",
			(text) =>
				replace(
					text,
					'!budgetExecutionClaimed && reservation.executionDigest === ""',
					'reservation.executionDigest === ""',
				),
			folds,
		],
	];

await loggedSkillMutants({
	skill: ".agents/skills/verify-yard-funded-admission",
	repo,
	logPrefix: "hobo-yard-funded-full-mutants-",
	packageSource: "packages/internal/economics/broker",
	scratchName: "broker",
	rootVariable: "BROKER_YARD_FUNDED_VERIFY_PACKAGE_ROOT",
	cases: cases.map(([name, mutate, expected]) => ({
		name,
		target: "src/yard-placement/deploy.ts",
		mutate,
		expected,
	})),
	workers: workerCount("BROKER_YARD_FUNDED_MUTATION_WORKERS", 2),
	checking: (name) => `Checking: ${name}`,
	missing: (name, log) =>
		`${name}: expected running assertion missing; inspect ${log}`,
	restored: { name: "restored" },
	restoredChecking: "Checking: restored",
	restoredFailure: (log) =>
		`restored: restored verification failed; inspect ${log}`,
});
