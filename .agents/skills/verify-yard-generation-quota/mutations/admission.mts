import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceEvery,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_QUOTA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [
	string,
	readonly (readonly [string, string])[],
	string,
])[] = [
	["durable-authority", [["if (!quota || quota.persistence !== \"durable-sqlite\")", "if (!quota)"], ["quota.persistence === \"durable-sqlite\" &&", "true &&"]], "generation-quota-not-durable"],
	["bound-claim", [["!quotaClaimMatches(reservation.claim) ||", "false ||"]], "generation-quota-claim-mismatch"],
	["stored-ready", [["storedReady?.status !== \"ready\" ||", "false ||"], ["storedReady.readyEvidenceRef !== ready.readyEvidenceRef ||", "false ||"]], "generation-quota-ready-not-stored"],
	["authority-replaced", [["deps.generationQuota === quota &&", "true &&"]], "generation-quota-replaced"],
	["authority-after-claim", [["deps.generationQuota === quota &&", "true &&"]], "generation-quota-removed-after-claim"],
	["policy-denied", [["(gate.effect !== \"allow\" && gate.effect !== \"allow-degraded\") ||", "false ||"]], "generation-quota-policy-denied"],
	["quota-order", [["\t\t\tawait admitHosting(\n\t\t\t\tgenDecision.plan.expectedYardId,", "\t\t\treserveGenerationQuota();\n\t\t\tawait admitHosting(\n\t\t\t\tgenDecision.plan.expectedYardId,"]], "generation-quota-policy-denied"],
	["quota-reservation", [["beforeReserve();", "undefined;"]], "funds Azure generation before provider effects: normal"],
	["provider-boundary", [["if (generationAuthorityCurrent?.() !== true)", "if (false)"], ["authorizePlan: (plan) =>\n\t\t\t\tgenerationAuthorityCurrent?.() === true &&\n\t\t\t\tcontentHashOf(plan) === contentHashOf(genDecision.plan) &&\n\t\t\t\tgenerationAuthorityCurrent?.() === true,", "authorizePlan: (plan) => contentHashOf(plan) === contentHashOf(genDecision.plan),"]], "generation-quota-changed-before-provider"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-quota-admission-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	cases: cases.map(([name, replacements, pattern]) => ({
		name,
		file: "src/yard-placement/deploy.ts",
		test: "test/yard-event-store-folds.test.ts",
		pattern,
		early: true,
		mutate: (original) =>
			replacements.reduce((changed, [before, after]) => {
				if (occurrences(changed, before) !== 1)
					throw new Error(
						`${name}: expected one match for ${pythonRepr(before)}`,
					);
				return replaceOnce(changed, before, after);
			}, original),
	})),
});
