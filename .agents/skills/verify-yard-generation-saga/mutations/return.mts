import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	countedReplace,
	occurrences,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_SAGA_VERIFY_REPO ||
	fileURLToPath(new URL("../../../..", import.meta.url));

const replace = (text: string, before: string, after: string) =>
	countedReplace(text, before, after);

function delivery(text: string, first: boolean): string {
	const check = "if (!authorized(authorize, deliveryPlan, planDigest))";
	if (occurrences(text, check) !== 2)
		throw new Error("expected both delivery checks");
	if (first) return replaceOnce(text, check, "if (false)");
	const at = text.lastIndexOf(check);
	return text.slice(0, at) + replaceOnce(text.slice(at), check, "if (false)");
}

const retained = (text: string) =>
	replace(
		text,
		"attempts.set(key, {\n\t\t\t\t\tplanDigest,\n\t\t\t\t\tplan: recordedPlan,\n\t\t\t\t\tresult: normalized,\n\t\t\t\t});",
		"void normalized;",
	);

const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
	["result-check", (text) => delivery(text, false), "does not return an in-flight result"],
	["error-check", (text) => delivery(text, true), "does not return a provider error"],
	["pending-check", (text) => replace(text, "if (pending) return await awaitAuthorized(pending);", "if (pending) return await pending;"), "does not return an in-flight result"],
	["owner-check", (text) => replace(text, "return await awaitAuthorized(operation);", "return await operation;"), "does not return an in-flight result"],
	["delivery-snapshot", (text) => replace(text, "const deliveryPlan = structuredClone(plan);", "const deliveryPlan = plan;"), "inspection plan separate from the provider"],
	["success-retained", retained, "does not return an in-flight result"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-saga-return-mutants-",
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
		file: "src/yard-placement/generation.ts",
		test: "test/yard-generation-saga-authorization.test.ts",
		pattern,
		mutate,
	})),
});
