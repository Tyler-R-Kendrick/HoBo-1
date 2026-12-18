import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	countedReplace,
	occurrences,
	pythonRepr,
	replaceOnce,
	replacePattern,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_QUOTA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const replace = (text: string, before: string, after: string) =>
	countedReplace(text, before, after);

function last(text: string, before: string, after: string, count = 2): string {
	const found = occurrences(text, before);
	if (found !== count)
		throw new Error(
			`expected ${count} instances of ${pythonRepr(before)}, got ${found}`,
		);
	const at = text.lastIndexOf(before);
	return text.slice(0, at) + replaceOnce(text.slice(at), before, after);
}

function regex(text: string, pattern: string, replacement: string): string {
	const [changed, found] = replacePattern(
		text,
		new RegExp(pattern),
		replacement,
		1,
	);
	if (found !== 1) throw new Error(`pattern not found: ${pattern}`);
	return changed;
}

const scope = (text: string) =>
	regex(
		text,
		String.raw`meta &&\s*\(meta\.scope_id !== options\.scopeId \|\|\s*\(meta\.baseline_hash !== legacyBaselineHash &&\s*meta\.baseline_hash !== baselineHash\)\)`,
		"false",
	);
const oldUpdateGuard = (text: string) =>
	regex(
		text,
		String.raw`CREATE TRIGGER IF NOT EXISTS generation_quota_guard_update BEFORE UPDATE ON generation_quota_claims WHEN NOT EXISTS\(SELECT 1 FROM generation_quota_write_permit WHERE id=1\) BEGIN SELECT RAISE\(ABORT, \'quota execution fencing required\'\); END; `,
		"",
	);
const noTombstoneEvidence = (text: string) =>
	regex(
		text,
		String.raw`quotaLookupCancellation\.call\(quota, quotaRequest\.idempotencyKey\) !==\s*quotaRequestDigest \|\|`,
		"false ||",
	);
const noCancelChecks = (text: string) =>
	regex(
		noTombstoneEvidence(text),
		String.raw`quotaLookup\.call\(quota, quotaRequest\.idempotencyKey\) !==\s*undefined \|\|`,
		"false ||",
	);

const cases: readonly (readonly [
	string,
	string,
	(text: string) => string,
	string,
	string,
])[] = [
	["cancel-fence", "src/yard-placement/generation-quota.ts", (text) => replace(text, "if (claim.executionClaimed || claim.status !== \"pending\")", "if (claim.status !== \"pending\")"), "yard-generation-quota-release.test.ts", "retains a claimed slot"],
	["tombstone", "src/yard-placement/generation-quota.ts", (text) => replace(text, "if (cancelled)\n", "if (false && cancelled)\n"), "yard-generation-quota-release.test.ts", "releases only an unclaimed reservation"],
	["unique-claim", "src/yard-placement/generation-quota.ts", (text) => replace(text, "return Object.freeze({ kind: \"existing\" as const, claim });", "return Object.freeze({ kind: \"claimed\" as const, claim });"), "yard-generation-quota-release.test.ts", "retains a claimed slot"],
	["cancel-identity", "src/yard-placement/generation-quota.ts", (text) => last(text, "if (!claim || !matchesRequest(claim, request))", "if (!claim)"), "yard-generation-quota-release.test.ts", "releases only an unclaimed reservation"],
	["scope", "src/yard-placement/generation-quota.ts", scope, "yard-generation-quota-release.test.ts", "pre-upgrade pending reservation"],
	["legacy-fence", "src/yard-placement/generation-quota.ts", (text) => replace(text, "INSERT OR IGNORE INTO generation_quota_execution(idempotency_key) SELECT idempotency_key FROM generation_quota_claims", "SELECT 1"), "yard-generation-quota-release.test.ts", "pre-upgrade pending reservation"],
	["old-writer", "src/yard-placement/generation-quota.ts", oldUpdateGuard, "yard-generation-quota-release.test.ts", "pre-upgrade pending reservation"],
	["stored-execution", "src/yard-placement/deploy.ts", (text) => replace(text, "(!quotaExecutionClaimed || claim?.executionClaimed === true) &&", "true &&"), "yard-event-store-folds.test.ts", "generation-quota-fence-not-stored"],
	["stored-tombstone", "src/yard-placement/deploy.ts", noTombstoneEvidence, "yard-event-store-folds.test.ts", "generation-quota-cancel-evidence-unavailable"],
	["cancel-evidence", "src/yard-placement/deploy.ts", noCancelChecks, "yard-event-store-folds.test.ts", "generation-quota-cancel-not-stored"],
	["automatic-cancel", "src/yard-placement/deploy.ts", (text) => replace(text, "quotaCancelUnclaimed.call(quota, quotaRequest)", "(() => { throw new Error(\"cancel disabled\"); })()"), "yard-event-store-folds.test.ts", "generation-budget-fails-after-quota"],
	["budget-ack", "src/yard-placement/deploy.ts", (text) => replace(text, "if (generationPlanHash) generationBudgetReserveAttempted = true;", "void generationPlanHash;"), "yard-event-store-folds.test.ts", "generation-budget-commits-then-fails"],
	["quota-ack", "src/yard-placement/deploy.ts", (text) => replace(text, "quotaReservationOutcomeUnknown = true;", "quotaReservationOutcomeUnknown = false;"), "yard-event-store-folds.test.ts", "generation-quota-reserve-commits-then-fails"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-quota-release-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	tailLength: 4000,
	controlFailure: (name, output) => `${name} control failed:\n${output}`,
	missingFailure: (name, output) =>
		`${name} expected assertion missing:\n${output}`,
	cases: cases.map(([name, file, mutate, test, pattern]) => ({
		name,
		file,
		test: `test/${test}`,
		pattern,
		mutate,
	})),
});
