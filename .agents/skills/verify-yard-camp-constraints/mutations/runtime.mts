import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceEvery,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_CAMP_CONSTRAINTS_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [
	string,
	string,
	string,
	string,
	number,
	number,
	string,
	string,
])[] = [
	["quote", "src/yard-placement/deploy.ts", "if (hasUnverifiedCampConstraints(request))", "if (false)", 2, 0, "test/yard-camp-constraints.test.ts", "refuses unverified require before quote"],
	["deploy", "src/yard-placement/deploy.ts", "if (hasUnverifiedCampConstraints(request))", "if (false)", 2, 1, "test/yard-camp-constraints.test.ts", "refuses unverified require before quote"],
	["require", "src/yard-placement/camp-constraints.ts", "camp.require.length > 0 ||", "false ||", 1, 0, "test/yard-camp-constraints.test.ts", "refuses unverified require before quote"],
	["runtime", "src/yard-placement/camp-constraints.ts", "camp.runtimeRequirements.length > 0 ||", "false ||", 1, 0, "test/yard-camp-constraints.test.ts", "refuses unverified runtimeRequirements before quote"],
	["labels", "src/yard-placement/camp-constraints.ts", "Object.keys(camp.labels).length > 0", "false", 1, 0, "test/yard-camp-constraints.test.ts", "refuses unverified labels before quote"],
	["nested-input", "src/yard-placement/camp-constraints.ts", "hasUnverifiedYardCamps(request.yard.requestedLayout) ||", "false ||", 1, 0, "test/yard-camp-constraints.test.ts", "refuses unverified yardCamps before quote"],
	["matching", "src/yard-placement/matching.ts", "if (hasUnverifiedYardCamps(request.requestedLayout))", "if (false)", 1, 0, "test/yard-camp-constraints.test.ts", "does not match nested Camp layouts"],
	["subset", "src/yard-placement/matching.ts", "if (hasUnverifiedYardCamps(requested)) return false;", "if (false) return false;", 1, 0, "test/yard-camp-constraints.test.ts", "does not match nested Camp layouts"],
	["planner", "src/yard-placement/generation.ts", "if (hasUnverifiedYardCamps(options.requestedLayout))", "if (false)", 1, 0, "test/yard-camp-constraints.test.ts", "refuses a nested Camp before creating a generation plan"],
	["saga", "src/yard-placement/generation.ts", "if (hasUnverifiedYardCamps(plan.requestedLayout))", "if (false)", 1, 0, "test/yard-camp-constraints.test.ts", "refuses a self-consistent older plan"],
	["retry", "src/yard-placement/generation.ts", "if (hasUnverifiedYardCamps(plan.requestedLayout))", "if (false)", 1, 0, "test/yard-camp-constraints.test.ts", "refuses a nested Camp retry"],
	["funded", "src/yard-placement/deploy.ts", "if (hasUnverifiedCampConstraints(request))", "if (false)", 2, 1, "test/yard-event-store-folds.test.ts", "unverified-camp-before-generation"]
];

function replaceOne(
	text: string,
	before: string,
	after: string,
	count: number,
	index: number,
): string {
	if (occurrences(text, before) !== count)
		throw new Error(
			`expected ${count} source matches for ${pythonRepr(before)}`,
		);
	let start = -1;
	for (let current = 0; current <= index; current += 1)
		start = text.indexOf(before, start + 1);
	return text.slice(0, start) + after + text.slice(start + before.length);
}

await controlledVitestMutants({
	repo,
	prefix: "hobo-camp-constraints-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	cases: cases.map(
		([name, file, before, after, count, index, test, pattern]) => ({
			name,
			file,
			test,
			pattern,
			mutate: (original) => replaceOne(original, before, after, count, index),
		}),
	),
});
