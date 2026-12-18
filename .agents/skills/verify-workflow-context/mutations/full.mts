import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	assertionFailure,
	copyPackage,
	fullSkillMutants,
	head,
	occurrences,
	replaceOccurrence,
	repoPath,
	tail,
} from "../../../../scripts/checks/mutation-harness.mts";

type Edit = readonly [string, string, string, number, number];

const cases: readonly (readonly [string, readonly Edit[]])[] = [
	[
		"recorded-input",
		[
			[
				"src/workflow-value.ts",
				"!Object.hasOwn(data, \"args\") ||\n\t\targs === undefined ||\n\t\t!isStoredJsonValue(args)",
				"false",
				1,
				0
			],
			[
				"src/workflow.ts",
				"!isDeepStrictEqual(startedFact.args, cloneAsJson(args))",
				"false",
				1,
				0
			]
		]
	],
	[
		"recorded-name",
		[
			[
				"src/workflow-value.ts",
				"if (!isNonEmptyPrimitiveString(workflowName))",
				"if (false)",
				1,
				0
			],
			[
				"src/workflow.ts",
				"startedFact.workflowName !== def.name",
				"false",
				1,
				0
			]
		]
	],
	[
		"recorded-seed",
		[
			[
				"src/workflow-value.ts",
				"if (!isNonEmptyPrimitiveString(seed))",
				"if (false)",
				1,
				0
			]
		]
	],
	[
		"callable",
		[
			[
				"src/workflow.ts",
				"Function.prototype.toString.call(run);",
				"void run;",
				1,
				0
			]
		]
	],
	[
		"start-capture",
		[
			[
				"src/workflow.ts",
				"const definition = captureWorkflowDefinition(def);",
				"const definition = def;",
				3,
				0
			]
		]
	],
	[
		"resume-capture",
		[
			[
				"src/workflow.ts",
				"const definition = captureWorkflowDefinition(def);",
				"const definition = def;",
				3,
				1
			]
		]
	],
	[
		"adapter-capture",
		[
			[
				"src/workflow.ts",
				"const definition = captureWorkflowDefinition(def);",
				"const definition = def;",
				3,
				2
			]
		]
	],
	[
		"capabilities-capture",
		[
			[
				"src/workflow.ts",
				"const capabilities = new Set(definition.capabilities);",
				"const capabilities = definition.capabilities;",
				1,
				0
			]
		]
	],
	[
		"tools-capture",
		[
			[
				"src/workflow.ts",
				"const tools = Object.freeze({ ...definition.tools });",
				"const tools = definition.tools;",
				1,
				0
			]
		]
	],
	[
		"run-capture",
		[
			[
				"src/workflow.ts",
				"Function.prototype.call.call(run, definition, ctx, args)",
				"Function.prototype.call.call(definition.run, definition, ctx, args)",
				1,
				0
			]
		]
	],
	[
		"workflow-invocation",
		[
			[
				"src/workflow.ts",
				"Function.prototype.call.call(run, definition, ctx, args)",
				"run.call(definition, ctx, args)",
				1,
				0
			]
		]
	],
	[
		"replay-initial-invocation",
		[
			[
				"src/replay/replayer.ts",
				"Function.prototype.call.call(initialState, workflow, input)",
				"initialState.call(workflow, input)",
				1,
				0
			]
		]
	],
	[
		"replay-execute-invocation",
		[
			[
				"src/replay/replayer.ts",
				"Function.prototype.call.call(\n\t\texecute,\n\t\tworkflow,\n\t\tctx,\n\t\tstate,\n\t\tinput,\n\t)",
				"execute.call(workflow, ctx, state, input)",
				1,
				0
			]
		]
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-workflow-context",
	prefix: "hobo-workflow-context-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, edits]) => {
		const scratch = copyPackage(
			repoPath("packages/internal/runtime/core"),
			path.join(temp, "runtime"),
		);
		for (const [filename, before, after, count, index] of edits) {
			const target = path.join(scratch, filename);
			const original = readFileSync(target, "utf8");
			const found = occurrences(original, before);
			if (found !== count)
				throw new Error(
					`${name}: expected ${count} sites in ${filename}, found ${found}`,
				);
			writeFileSync(target, replaceOccurrence(original, before, after, index));
		}
		return { WORKFLOW_CONTEXT_VERIFY_PACKAGE_ROOT: scratch };
	},
	killed: (output) =>
		assertionFailure(
			output,
			"FAIL  test/authoring/workflow-context-validation.test.ts >",
		),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 12000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
});
