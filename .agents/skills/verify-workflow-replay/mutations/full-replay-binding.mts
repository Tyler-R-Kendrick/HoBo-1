import { symlinkSync } from "node:fs";
import path from "node:path";
import {
	assertionFailure,
	fullSkillMutants,
	head,
	mutatePackage,
	occurrences,
	replaceOnce,
	replaceUnique,
	repoPath,
	tail,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"input-snapshot",
		"const input = captureWorkflowInput(args);",
		"const input = args;"
	],
	[
		"input-match",
		"!isDeepStrictEqual(startedFact.args, input)",
		"false"
	],
	[
		"name-match",
		"startedFact.workflowName !== workflowName",
		"false"
	],
	[
		"name-snapshot",
		"startedFact.workflowName !== workflowName",
		"startedFact.workflowName !== workflow.name"
	],
	[
		"seed-match",
		"suppliedSeed !== undefined && suppliedSeed !== startedFact.seed",
		"false"
	],
	[
		"initial-callback",
		"Function.prototype.call.call(initialState, workflow, input)",
		"workflow.initialState(input)"
	],
	[
		"execute-callback",
		"Function.prototype.call.call(\n\t\texecute,\n\t\tworkflow,\n\t\tctx,\n\t\tstate,\n\t\tinput,\n\t)",
		"workflow.execute(ctx, state, input)"
	],
	[
		"seed-snapshot",
		"const suppliedSeed = options.seed;",
		"let suppliedSeed = options.seed;"
	]
];

const seedRead =
	"const events = captureJournalStream(\n\t\tawait store.readStream(streamId),\n\t\tstreamId,\n\t);";

await fullSkillMutants({
	skill: ".agents/skills/verify-workflow-replay",
	prefix: "hobo-replay-binding-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => {
		const scratch = mutatePackage(
			temp,
			"packages/internal/runtime/core",
			"runtime",
			"src/replay/replayer.ts",
			(original) => {
				symlinkSync(
					repoPath("packages/internal/runtime/local"),
					path.join(temp, "local"),
					"dir",
				);
				const changed = replaceUnique(original, name, before, after);
				if (name !== "seed-snapshot") return changed;
				if (occurrences(changed, seedRead) !== 1)
					throw new Error("seed-snapshot: expected one read site");
				return replaceOnce(
					changed,
					seedRead,
					`${seedRead}\n\tsuppliedSeed = options.seed;`,
				);
			},
		);
		return {
			WORKFLOW_VERIFY_PACKAGE_ROOT: scratch,
			WORKFLOW_VERIFY_SOURCE: path.join(scratch, "src/workflow.ts"),
		};
	},
	killed: (output) =>
		assertionFailure(output, "FAIL  test/replay/replay-binding.test.ts >"),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 12000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
	workers: workerCount("WORKFLOW_REPLAY_BINDING_MUTATION_WORKERS", 2),
	drain: true,
});
