export type Verdict = "allow" | "deny" | "unknown";

export interface Decision {
	readonly verdict: Verdict;
	readonly reasons: readonly string[];
}

export type ObligationOutcome = Decision | Error;

const VERDICT_RANK: Readonly<Record<Verdict, number>> = Object.freeze({
	deny: 0,
	unknown: 1,
	allow: 2,
});

function decisionOf(verdict: Verdict, reasons: Iterable<string>): Decision {
	return Object.freeze({
		verdict,
		reasons: Object.freeze([...new Set(reasons)].sort()),
	});
}

export function allowed(...reasons: readonly string[]): Decision {
	return decisionOf("allow", reasons);
}

export function denied(reason: string, ...more: readonly string[]): Decision {
	return decisionOf("deny", [reason, ...more]);
}

export function undetermined(
	reason: string,
	...more: readonly string[]
): Decision {
	return decisionOf("unknown", [reason, ...more]);
}

export function isAllowed(decision: Decision): boolean {
	return decision.verdict === "allow";
}

export function requireThat(holds: boolean, reason: string): Decision {
	return holds ? allowed() : denied(reason);
}

function asDecision(outcome: ObligationOutcome): Decision {
	return outcome instanceof Error
		? undetermined(`evaluation failed: ${outcome.message}`)
		: outcome;
}

export function evaluateObligation(evaluate: () => Decision): Decision {
	try {
		return evaluate();
	} catch (error) {
		return asDecision(
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export function conjunction(
	outcomes: Iterable<ObligationOutcome>,
	whenEmpty: Decision,
): Decision {
	const decisions = [...outcomes].map(asDecision);
	if (decisions.length === 0) return whenEmpty;
	let verdict: Verdict = "allow";
	for (const decision of decisions) {
		if (VERDICT_RANK[decision.verdict] < VERDICT_RANK[verdict]) {
			verdict = decision.verdict;
		}
	}
	return decisionOf(
		verdict,
		decisions
			.filter((decision) => decision.verdict === verdict)
			.flatMap((decision) => decision.reasons),
	);
}

export interface ReconciliationEntry {
	readonly key: string;
	readonly expected: number;
	readonly observed: number;
	readonly tolerance: number;
}

export function reconcileEntry(entry: ReconciliationEntry): Decision {
	const amounts = [entry.expected, entry.observed, entry.tolerance];
	if (!amounts.every(Number.isFinite) || entry.tolerance < 0) {
		return undetermined(`${entry.key}: amounts are not comparable`);
	}
	const difference = Math.abs(entry.observed - entry.expected);
	return difference <= entry.tolerance
		? allowed()
		: denied(
				`${entry.key}: observed ${entry.observed} differs from expected ${entry.expected} by ${difference}`,
			);
}

export function reconcileEntries(
	entries: Iterable<ReconciliationEntry>,
	whenEmpty: Decision,
): Decision {
	return conjunction([...entries].map(reconcileEntry), whenEmpty);
}
