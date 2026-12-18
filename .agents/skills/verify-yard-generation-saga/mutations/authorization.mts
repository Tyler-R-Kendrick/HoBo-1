import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	countedReplace,
	occurrences,
	pythonRepr,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_SAGA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const replace = (text: string, before: string, after: string, count = 1) =>
	countedReplace(
		text,
		before,
		after,
		count,
		(found) =>
			`expected ${count} instances of ${pythonRepr(before)}, found ${found}`,
	);

const defaultAllow = (text: string) =>
	replace(
		replace(
			text,
			"const authorize = options.authorizePlan;",
			"const authorize = options.authorizePlan ?? (() => true);",
			2,
		),
		"options.authorizePlan === authorize",
		"(options.authorizePlan === undefined || options.authorizePlan === authorize)",
		2,
	);

const needle = "if (!authorized(authorize, plan, planDigest))";

function firstCheck(text: string): string {
	if (occurrences(text, needle) !== 2)
		throw new Error("expected two authorization checks");
	return replaceOnce(text, needle, "if (false)");
}

function boundaryCheck(text: string): string {
	if (occurrences(text, needle) !== 2)
		throw new Error("expected two authorization checks");
	const at = text.lastIndexOf(needle);
	return text.slice(0, at) + replaceOnce(text.slice(at), needle, "if (false)");
}

const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
	["missing", defaultAllow, "without an explicit host authorization"],
	["initial", firstCheck, "host decision denied"],
	["cached", firstCheck, "before returning a cached result"],
	["boundary", boundaryCheck, "revoked decision at the provider boundary"],
	["decision-plan", (text) => replace(text, "contentHashOf(decisionPlan) === planDigest &&", ""), "host decision mutates-plan"],
	["decision-identity", (text) => replace(text, "options.authorizePlan === authorize", "true", 2), "host decision replaces-decision"],
	["isolated-snapshot", (text) => replace(text, "const decisionPlan = structuredClone(plan);", "const decisionPlan = plan;"), "retained authorization input"],
	["inspect-decision", (text) => replace(text, "if (\n\t\t\t\t\t!authorize ||\n\t\t\t\t\t!authorized(authorize, attempt.plan, attempt.planDigest)\n\t\t\t\t)", "if (false)"), "through inspection after authorization is revoked"],
	["inspect-plan-snapshot", (text) => replace(text, "const recordedPlan = existing?.plan ?? structuredClone(plan);", "const recordedPlan = existing?.plan ?? plan;"), "inspection plan separate from the provider"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-saga-authorization-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	cases: cases.map(([name, mutate, pattern]) => ({
		name,
		file: "src/yard-placement/generation.ts",
		test: "test/yard-generation-saga-authorization.test.ts",
		pattern,
		mutate,
	})),
});
