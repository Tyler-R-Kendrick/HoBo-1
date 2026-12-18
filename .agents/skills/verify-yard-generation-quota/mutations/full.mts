import { fileURLToPath } from "node:url";
import {
	countedReplace,
	loggedSkillMutants,
	pythonRepr,
	replacePattern,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

type Mutate = (text: string) => string;

const repo =
	process.env.BROKER_GENERATION_QUOTA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const repl =
	(before: string, after: string, count = 1): Mutate =>
	(text) =>
		countedReplace(
			text,
			before,
			after,
			count,
			(found) => `expected ${count} of ${pythonRepr(before)}, got ${found}`,
		);

const combine =
	(...mutations: Mutate[]): Mutate =>
	(text) =>
		mutations.reduce((changed, mutate) => mutate(changed), text);

const regex =
	(pattern: RegExp): Mutate =>
	(text) => {
		const [changed, found] = replacePattern(text, pattern, "false ||", 1);
		if (found !== 1) throw new Error(`pattern not found: ${pattern.source}`);
		return changed;
	};

function removeOldWriter(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/CREATE TRIGGER IF NOT EXISTS generation_quota_guard_update BEFORE UPDATE ON generation_quota_claims WHEN NOT EXISTS\(SELECT 1 FROM generation_quota_write_permit WHERE id=1\) BEGIN SELECT RAISE\(ABORT, 'quota execution fencing required'\); END; /,
		"",
		1,
	);
	if (found !== 1) throw new Error("old writer trigger not found");
	return changed;
}

const q = "src/yard-placement/generation-quota.ts";
const d = "src/yard-placement/deploy.ts";
const cases: readonly (readonly [string, string, Mutate, string])[] = [
	["concurrency", q, repl("if (concurrent >= request.maxConcurrentGenerations)", "if (false)"), "yard-generation-quota.test.ts"],
	["tenant", q, repl("if (tenant >= request.maxYardsPerTenant)", "if (false)"), "yard-generation-quota.test.ts"],
	["ready", q, repl("const verifyReady = options.verifyReady;", "const verifyReady = () => true;"), "yard-generation-quota.test.ts"],
	["durable", d, combine(repl("if (!quota || quota.persistence !== \"durable-sqlite\")", "if (!quota)"), repl("quota.persistence === \"durable-sqlite\" &&", "true &&")), "yard-event-store-folds.test.ts"],
	["claim", d, repl("!quotaClaimMatches(reservation.claim) ||", "false ||"), "yard-event-store-folds.test.ts"],
	["stored-ready", d, combine(repl("storedReady?.status !== \"ready\" ||", "false ||"), repl("storedReady.readyEvidenceRef !== ready.readyEvidenceRef ||", "false ||")), "yard-event-store-folds.test.ts"],
	["order", d, repl("\t\t\tawait admitHosting(\n\t\t\t\tgenDecision.plan.expectedYardId,", "\t\t\treserveGenerationQuota();\n\t\t\tawait admitHosting(\n\t\t\t\tgenDecision.plan.expectedYardId,"), "yard-event-store-folds.test.ts"],
	["provider-boundary", d, combine(repl("if (generationAuthorityCurrent?.() !== true)", "if (false)"), repl("authorizePlan: (plan) =>\n\t\t\t\tgenerationAuthorityCurrent?.() === true &&\n\t\t\t\tcontentHashOf(plan) === contentHashOf(genDecision.plan) &&\n\t\t\t\tgenerationAuthorityCurrent?.() === true,", "authorizePlan: (plan) => contentHashOf(plan) === contentHashOf(genDecision.plan),")), "yard-event-store-folds.test.ts"],
	["cancel-fence", q, repl("if (claim.executionClaimed || claim.status !== \"pending\")", "if (claim.status !== \"pending\")"), "yard-generation-quota-release.test.ts"],
	["tombstone", q, repl("if (cancelled)\n", "if (false && cancelled)\n"), "yard-generation-quota-release.test.ts"],
	["unique-claim", q, repl("return Object.freeze({ kind: \"existing\" as const, claim });", "return Object.freeze({ kind: \"claimed\" as const, claim });"), "yard-generation-quota-release.test.ts"],
	["legacy-fence", q, repl("INSERT OR IGNORE INTO generation_quota_execution(idempotency_key) SELECT idempotency_key FROM generation_quota_claims", "SELECT 1"), "yard-generation-quota-release.test.ts"],
	["old-writer", q, removeOldWriter, "yard-generation-quota-release.test.ts"],
	["stored-execution", d, repl("(!quotaExecutionClaimed || claim?.executionClaimed === true) &&", "true &&"), "yard-event-store-folds.test.ts"],
	["stored-tombstone", d, regex(new RegExp("quotaLookupCancellation\\.call\\(quota, quotaRequest\\.idempotencyKey\\) !==\\s*quotaRequestDigest \\|\\|")), "yard-event-store-folds.test.ts"],
	["budget-ack", d, repl("if (generationPlanHash) generationBudgetReserveAttempted = true;", "void generationPlanHash;"), "yard-event-store-folds.test.ts"],
	["quota-ack", d, repl("quotaReservationOutcomeUnknown = true;", "quotaReservationOutcomeUnknown = false;"), "yard-event-store-folds.test.ts"],
];

await loggedSkillMutants({
	skill: ".agents/skills/verify-yard-generation-quota",
	repo,
	logPrefix: "hobo-quota-full-mutants-",
	packageSource: "packages/internal/economics/broker",
	scratchName: "broker",
	rootVariable: "BROKER_GENERATION_QUOTA_VERIFY_PACKAGE_ROOT",
	cases: cases.map(([name, target, mutate, expected]) => ({
		name,
		target,
		mutate,
		expected,
	})),
	workers: workerCount("BROKER_GENERATION_QUOTA_MUTATION_WORKERS", 2),
	checking: (name) => `Checking broken: ${name}`,
	missing: (name, log) => `${name}: expected assertion missing; inspect ${log}`,
	restored: { name: "restored" },
	restoredChecking: "Checking restored implementation",
	restoredFailure: (log) => `restored verification failed; inspect ${log}`,
});
