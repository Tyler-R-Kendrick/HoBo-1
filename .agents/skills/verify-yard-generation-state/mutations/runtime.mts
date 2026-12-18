import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceEvery,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_GENERATION_STATE_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [string, string, string, string, string, string])[] =
	[
	["quote", "src/yard-placement/deploy.ts", "request.yard.requestedYardId !== input.yardId", "false", "test/yard-generation-identity.test.ts", "refuses to quote a different Yard"],
	["plan", "src/yard-placement/deploy.ts", "request.yard.requestedYardId !== genDecision.plan.expectedYardId", "false", "test/yard-event-store-folds.test.ts", "exact-yard-mismatch-before-generation"],
	["yard", "src/yard-placement/deploy.ts", "genResult.yardId !== genDecision.plan.expectedYardId", "false", "test/yard-event-store-folds.test.ts", "wrong-generated-yard-id"],
	["attempt", "src/yard-placement/deploy.ts", "genResult.attemptId !== genDecision.plan.attemptId", "false", "test/yard-event-store-folds.test.ts", "wrong-generation-attempt-id"],
	["uncertainty", "src/yard-placement/deploy.ts", "const marked = generationAttemptId ? markGenerationUncertain() : true;", "const marked = true;", "test/yard-event-store-folds.test.ts", "wrong-generated-yard-id"],
	["warning", "src/yard-placement/deploy.ts", "`${message}${marked ? \"\" : \"; uncertain status could not be recorded; reconcile the hold\"}`", "`${message}`", "test/yard-event-store-folds.test.ts", "wrong-generated-yard-uncertainty-fails"],
	["readiness", "src/yard-placement/deploy.ts", "!readySignalMatches && genResult.status !== \"ready\"", "false", "test/yard-event-store-folds.test.ts", "generation-not-ready-no-signal"],
	["raw", "src/yard-placement/deploy.ts", "signal.payload.attemptId !== expected.attemptId ||", "false ||", "test/yard-event-store-folds.test.ts", "generation-progress-missing-attempt"],
	["normalized-yard", "src/yard-placement/deploy.ts", "yard.yardId !== expected.yardId ||", "false ||", "test/yard-event-store-folds.test.ts", "generation-normalizer-foreign-yard"],
	["event-ownership", "src/yard-placement/deploy.ts", "if (!allowed.has(type))", "if (false && !allowed.has(type))", "test/yard-event-store-folds.test.ts", "generation-normalizer-forged-placement"],
	["snapshot", "src/yard-placement/deploy.ts", "const data = cloneAsJson(event.data);", "const data = event.data;", "test/yard-event-store-folds.test.ts", "generation-normalizer-mutable-event"],
	["sequence", "src/yard-placement/deploy.ts", "data: Object.freeze(data),\n", "data: Object.freeze(data),\n\t\t\t\t\t\tseq: event.seq,\n", "test/yard-event-store-folds.test.ts", "generation-normalizer-sequence"],
	["batch", "src/yard-placement/deploy.ts", "pending.push(", "append(", "test/yard-event-store-folds.test.ts", "generation-unrelated-ready-signal"],
	["ready-attempt", "src/yard-placement/deploy.ts", "data.attemptId !== expected.attemptId", "false", "test/yard-event-store-folds.test.ts", "generation-normalizer-ready-no-attempt"],
	["ready-status", "src/yard-placement/deploy.ts", "type === YARD_EVENTS.StatusChanged && data.status === \"ready\"", "false", "test/yard-event-store-folds.test.ts", "generation-normalizer-ready-status"],
	["ready-registration", "src/yard-placement/deploy.ts", "yard.status === \"ready\"", "false", "test/yard-event-store-folds.test.ts", "generation-normalizer-ready-registration"],
	["local-attempt", "src/yard-placement/event-store-resolvers.ts", "\t\t\t\t\tyardEvent(YARD_EVENTS.Ready, {\n\t\t\t\t\t\tyardId,\n\t\t\t\t\t\t...(signal.payload.attemptId\n\t\t\t\t\t\t\t? { attemptId: String(signal.payload.attemptId) }\n\t\t\t\t\t\t\t: undefined),\n\t\t\t\t\t}),", "\t\t\t\t\tyardEvent(YARD_EVENTS.Ready, { yardId }),", "test/yard-event-store-folds.test.ts", "retains the generation attempt on a local ready signal"]
];

const selected = process.argv.slice(2);

await controlledVitestMutants({
	repo,
	prefix: "hobo-generation-state-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	cases: cases
		.filter(([name]) => selected.length === 0 || selected.includes(name))
		.map(([name, file, before, after, test, pattern]) => ({
			name,
			file,
			test,
			pattern,
			mutate: (original) => {
				if (occurrences(original, before) !== 1)
					throw new Error(
						`expected exactly one source match: ${pythonRepr(before)}`,
					);
				return replaceEvery(original, before, after);
			},
		})),
});
