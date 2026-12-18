import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceEvery,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_POLICY_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [string, string, string, string])[] =
	[
	["approval-plan", "if (policy.requireApproval !== false)", "test/yard-generation-approval.test.ts", "refuses to plan while approval"],
	["approval-malformed", "if (policy.requireApproval !== false)", "test/yard-generation-approval.test.ts", "missing or malformed approval"],
	["approval-funded", "if (policy.requireApproval !== false)", "test/yard-event-store-folds.test.ts", "generation-approval-required"],
	["effect-plan", "if (policy.effect !== \"allow-if-no-match\")", "test/yard-generation-approval.test.ts", "unknown effects and unsupported"],
	["effect-invalid-funded", "if (policy.effect !== \"allow-if-no-match\")", "test/yard-event-store-folds.test.ts", "generation-invalid-effect"],
	["effect-dedicated-funded", "if (policy.effect !== \"allow-if-no-match\")", "test/yard-event-store-folds.test.ts", "generation-dedicated-unsupported"],
	["attestation-plan", "if (policy.requireAttestation !== false)", "test/yard-generation-attestation.test.ts", "refuses generation requiring unavailable attestation"],
	["attestation-malformed", "if (policy.requireAttestation !== false)", "test/yard-generation-attestation.test.ts", "requires an explicit false attestation"],
	["attestation-funded", "if (policy.requireAttestation !== false)", "test/yard-event-store-folds.test.ts", "generation-attestation-required"],
	["locks-plan", "if (\n\t\t!Array.isArray(policy.lockedProperties) ||\n\t\tpolicy.lockedProperties.length > 0\n\t)", "test/yard-generation-attestation.test.ts", "refuses unverified locked properties"],
	["locks-generated", "if (\n\t\t!Array.isArray(policy.lockedProperties) ||\n\t\tpolicy.lockedProperties.length > 0\n\t)", "test/yard-generation-attestation.test.ts", "rejects generated nonempty locked-property lists"],
	["locks-funded", "if (\n\t\t!Array.isArray(policy.lockedProperties) ||\n\t\tpolicy.lockedProperties.length > 0\n\t)", "test/yard-event-store-folds.test.ts", "generation-locked-properties"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-generation-policy-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	cases: cases.map(([name, guard, test, pattern]) => ({
		name,
		file: "src/yard-placement/generation.ts",
		test,
		pattern,
		early: true,
		mutate: (original) => {
			if (occurrences(original, guard) !== 1)
				throw new Error(`${name}: expected one guard`);
			return replaceOnce(original, guard, "if (false)");
		},
	})),
});
