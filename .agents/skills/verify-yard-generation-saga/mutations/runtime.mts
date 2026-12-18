import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_SAGA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [string, string, string, string, string])[] =
	[
	["coalescing", "const pending = inFlight.get(key);", "const pending = undefined;", "test/yard-generation-saga-identity.test.ts", "shares one pending provision"],
	["identity", "if (existing && existing.planDigest !== planDigest)", "if (false)", "test/yard-generation-saga-identity.test.ts", "refuses a different plan reusing"],
	["plan-snapshot", "const plan = structuredClone(inputPlan);", "const plan = inputPlan;", "test/yard-generation-saga-identity.test.ts", "snapshots the plan before awaiting"],
	["method-pin", ": await provision.call(connector, plan);", ": await connector.provision(plan);", "test/yard-generation-saga-identity.test.ts", "pins the provider method"],
	["result-snapshot", "const result = structuredClone(value);", "const result = value;", "test/yard-generation-saga-identity.test.ts", "snapshots a provider result"],
	["resume-inspection", "? await inspect.call(connector, plan.attemptId)", "? await provision.call(connector, plan)", "test/yard-placement-parsing.test.ts", "an in-flight attempt is resumed through inspect"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-generation-saga-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	assertion: true,
	cases: cases.map(([name, guard, replacement, test, pattern]) => ({
		name,
		file: "src/yard-placement/generation.ts",
		test,
		pattern,
		early: true,
		mutate: (original) => {
			if (occurrences(original, guard) !== 1)
				throw new Error(`${name}: expected one guard`);
			return replaceOnce(original, guard, replacement);
		},
	})),
});
