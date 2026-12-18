import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { test } from "vitest";

import {
	checkArchitectureGuardrails,
	implementationPackageRoots,
} from "../scripts/checks/architecture-guardrails.mjs";

async function write(root, file, content = "") {
	await mkdir(path.dirname(path.join(root, file)), { recursive: true });
	await writeFile(path.join(root, file), content);
}

const rawInputWithEventStoreSource = [
	"export function load(input: unknown) {",
	"\treturn input;",
	"}",
	"export const demoEventStore: unknown[] = [];",
	"",
].join("\n");

const architectureEvidenceSource = [
	"export type DemoName = string & { readonly brand: unique symbol };",
	"export type DemoEvent = { readonly name: DemoName };",
	"export function parseDemoName(input: unknown): DemoName {",
	'\tif (typeof input !== "string" || input.length === 0) throw new TypeError();',
	"\treturn input as DemoName;",
	"}",
	"export const demoEventStore: DemoEvent[] = [];",
	"export const demoProjection = (events: readonly DemoEvent[]) => events.length;",
	"",
].join("\n");

const oldArchitectureProse = [
	"# Demo Architecture",
	"",
	"Parse, don't validate: constructors return derived parsed types after protobuf and CUE constraints pass.",
	"The CQRS actor consumes commands, emits events, and appends to the event store.",
	"A materialized view exposes rx-style projection streams with cached snapshots.",
	"Historical snapshots persist in the read store.",
].join("\n");

async function writeCompliantDraftModels(root) {
	await write(
		root,
		"packages/family/demo-contract/contracts/pacts/demo-boundary.pact.json",
		JSON.stringify({
			consumer: { name: "demo-consumer" },
			provider: { name: "demo-provider" },
			interactions: [],
		}),
	);
	await write(
		root,
		"packages/family/demo-contract/data-models/demo.proto",
		'syntax = "proto3";\nmessage Demo {}\n',
	);
	await write(
		root,
		"packages/family/demo-contract/data-models/demo.cue",
		"Demo: {}\n",
	);
}

async function withFixture(callback) {
	const root = await mkdtemp(
		path.join(tmpdir(), "hobo-architecture-guardrails-"),
	);

	try {
		return await callback(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("only private tool manifests without implementation skip architecture checks", async () => {
	await withFixture(async (root) => {
		const manifest = "tools/demo/package.json";
		const source = "tools/demo/src/entry.ts";
		const tool = {
			name: "@hobo/demo",
			license: "MIT",
			private: true,
			devDependencies: { demo: "1.0.0" },
		};
		await write(root, manifest, JSON.stringify(tool));
		assert.deepEqual(
			(await checkArchitectureGuardrails({ root, files: [manifest] })).problems,
			[],
		);
		await write(
			root,
			manifest,
			JSON.stringify({ ...tool, scripts: { build: "node entry.mjs" } }),
		);
		assert.ok(
			(
				await checkArchitectureGuardrails({ root, files: [manifest] })
			).problems.some((problem) => problem.code === "missing-pact-contract"),
		);
		await write(root, manifest, JSON.stringify(tool));
		await write(root, source, rawInputWithEventStoreSource);
		assert.ok(
			(
				await checkArchitectureGuardrails({ root, files: [manifest, source] })
			).problems.some((problem) => problem.code === "missing-pact-contract"),
		);
	});
});

test("architecture follow-up cannot be avoided by adding runtime behavior to a tool manifest", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(
				{ scripts: { build: "node entry.mjs" } },
				{ exports: "./dist/index.js" },
				{ bin: "./dist/index.js" },
				{ dependencies: { runtime: "1.0.0" } },
				{ private: false },
			),
			async (mutation) => {
				await withFixture(async (root) => {
					const manifest = "tools/demo/package.json";
					await write(
						root,
						manifest,
						JSON.stringify({
							name: "@hobo/demo",
							license: "MIT",
							private: true,
							devDependencies: { demo: "1.0.0" },
							...mutation,
						}),
					);
					const result = await checkArchitectureGuardrails({
						root,
						files: [manifest],
					});
					assert.ok(
						result.problems.some(
							(problem) => problem.code === "missing-pact-contract",
						),
					);
				});
			},
		),
		{ numRuns: 15, seed: 3794 },
	);
});

test("architecture guard rejects implementation packages without contract and state proofs", async () => {
	await withFixture(async (root) => {
		await write(
			root,
			"packages/family/demo-contract/src/demo.ts",
			rawInputWithEventStoreSource,
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/src/demo.ts"],
		});

		assert.deepEqual(
			result.problems.map((problem) => problem.code),
			[
				"missing-pact-contract",
				"missing-protobuf-definition",
				"missing-cue-constraints",
				"missing-parse-derived-type",
				"missing-event-architecture",
				"missing-data-models-folder",
				"missing-contracts-pact",
			],
		);
	});
});

test("architecture guard accepts packages with PACT, protobuf, CUE, parsed types, and event architecture evidence", async () => {
	await withFixture(async (root) => {
		await write(
			root,
			"packages/family/demo-contract/src/demo.mjs",
			"export const ok = true;\n",
		);
		await write(
			root,
			"packages/family/demo-contract/contracts/pacts/demo-boundary.pact.json",
			JSON.stringify({
				consumer: { name: "demo-consumer" },
				provider: { name: "demo-provider" },
				interactions: [],
			}),
		);
		await write(
			root,
			"packages/family/demo-contract/data-models/demo.proto",
			'syntax = "proto3";\nmessage Demo {}\n',
		);
		await write(
			root,
			"packages/family/demo-contract/data-models/demo.cue",
			"Demo: {}\n",
		);
		await write(
			root,
			"packages/family/demo-contract/src/demo-store.ts",
			architectureEvidenceSource,
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/src/demo.mjs"],
		});

		assert.deepEqual(result.problems, []);
	});
});

test("architecture guard requires CUE constraints for every protobuf type", async () => {
	await withFixture(async (root) => {
		await write(
			root,
			"packages/family/demo-contract/src/demo.mjs",
			"export const ok = true;\n",
		);
		await write(
			root,
			"packages/family/demo-contract/contracts/pacts/demo-boundary.pact.json",
			JSON.stringify({
				consumer: { name: "demo-consumer" },
				provider: { name: "demo-provider" },
				interactions: [],
			}),
		);
		await write(
			root,
			"packages/family/demo-contract/data-models/demo.proto",
			'syntax = "proto3";\nmessage Demo {}\nenum DemoState { DEMO_STATE_UNSPECIFIED = 0; }\n',
		);
		await write(
			root,
			"packages/family/demo-contract/data-models/demo.cue",
			"Demo: {}\n",
		);
		await write(
			root,
			"packages/family/demo-contract/src/demo-store.ts",
			architectureEvidenceSource,
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/src/demo.mjs"],
		});

		assert.deepEqual(
			result.problems.map((problem) => problem.code),
			["missing-cue-constraints"],
		);
	});
});

test("architecture guard does not accept Markdown prose, comments, or string literals as evidence", async () => {
	await withFixture(async (root) => {
		await writeCompliantDraftModels(root);
		await write(
			root,
			"packages/family/demo-contract/src/demo.ts",
			[
				rawInputWithEventStoreSource,
				'export const note = "parseDemo decodes into a projection";',
				"/* parseDemo returns a branded type read by a projection snapshot */",
				"",
			].join("\n"),
		);
		await write(
			root,
			"packages/family/demo-contract/architecture.md",
			oldArchitectureProse,
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/src/demo.ts"],
		});

		assert.deepEqual(
			result.problems.map((problem) => problem.code),
			["missing-parse-derived-type", "missing-event-architecture"],
		);
	});
});

test("architecture guard only asks for parsers and read sides where code takes raw input or keeps an event store", async () => {
	await withFixture(async (root) => {
		await writeCompliantDraftModels(root);
		await write(
			root,
			"packages/family/demo-contract/src/demo.ts",
			"export const total = (values: readonly number[]) => values.length;\n",
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/src/demo.ts"],
		});

		assert.deepEqual(result.problems, []);
	});
});

test("architecture guard skips baselined gaps and rejects baseline entries that now pass", async () => {
	await withFixture(async (root) => {
		await writeCompliantDraftModels(root);
		await write(
			root,
			"packages/family/demo-contract/src/demo.ts",
			"export const load = (input: unknown) => input;\n",
		);
		await write(
			root,
			"scripts/checks/architecture-guardrails-baseline.json",
			JSON.stringify({
				"missing-parse-derived-type": ["packages/family/demo-contract"],
				"missing-event-architecture": ["packages/family/demo-contract"],
			}),
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/src/demo.ts"],
		});

		assert.deepEqual(
			result.problems.map((problem) => [problem.code, problem.message]),
			[
				[
					"stale-guardrail-baseline",
					"missing-event-architecture now passes; remove packages/family/demo-contract from scripts/checks/architecture-guardrails-baseline.json.",
				],
			],
		);
	});
});

const demoSourcePath = "packages/family/demo-contract/src/demo.ts";

async function problemCodesFor(source, extraFiles = {}) {
	return withFixture(async (root) => {
		await writeCompliantDraftModels(root);
		await write(root, demoSourcePath, source);
		for (const [file, content] of Object.entries(extraFiles)) {
			await write(root, file, content);
		}
		const result = await checkArchitectureGuardrails({
			root,
			files: [demoSourcePath],
		});
		return result.problems.map((problem) => problem.code);
	});
}

const unparsedJson =
	"export const load = (text: string) => JSON.parse(text) as Payload;";

test.each([
	["parseInt", "export const count = parseInt('1', 10);"],
	[
		"decodeURIComponent",
		"export const path = (x: string) => decodeURIComponent(x);",
	],
	[
		"TextDecoder",
		"const decoder = new TextDecoder();\nexport const text = (bytes: Uint8Array) => decoder.decode(bytes);",
	],
	["Date.parse", "export const when = (x: string) => Date.parse(x);"],
	[
		"Number.parseFloat",
		"export const amount = (x: string) => Number.parseFloat(x);",
	],
	["URL.parse", "export const url = (x: string) => URL.parse(x);"],
	["zod parse", "export const demo = (x: string) => DemoSchema.parse(x);"],
	[
		"parsed variable",
		"export const read = (x: string) => {\n\tconst parsed = JSON.parse(x);\n\treturn parsed as Payload;\n};",
	],
])(
	"architecture guard rejects raw input whose only parser evidence is a %s call",
	async (_name, call) => {
		assert.deepEqual(
			await problemCodesFor(
				[
					"type Payload = { readonly id: string };",
					unparsedJson,
					call,
					"",
				].join("\n"),
			),
			["missing-parse-derived-type"],
		);
	},
);

test.each([
	[
		"parse function",
		"export function parseDemo(input: unknown): Payload {\n\treturn input as Payload;\n}",
	],
	[
		"decode const",
		"export const decodeDemo = (input: unknown): Payload => input as Payload;",
	],
	[
		"static parse method",
		"export class DemoCodec {\n\tstatic parse(input: unknown): Payload {\n\t\treturn input as Payload;\n\t}\n}",
	],
	[
		"parse method",
		"export const codec = {\n\tparseDemo(input: unknown): Payload {\n\t\treturn input as Payload;\n\t},\n};",
	],
	[
		"branded type",
		'export type DemoId = string & { readonly __brand: "DemoId" };',
	],
	["Brand type", 'export type DemoId = string & Brand<"DemoId">;'],
	["zod inferred type", "export type DemoInput = z.infer<typeof DemoSchema>;"],
	[
		"Effect Schema type",
		"export type DemoInput = Schema.Type<typeof DemoSchema>;",
	],
])(
	"architecture guard accepts raw input parsed through a locally declared %s",
	async (_name, declaration) => {
		assert.deepEqual(
			await problemCodesFor(
				[
					"type Payload = { readonly id: string };",
					unparsedJson,
					declaration,
					"",
				].join("\n"),
			),
			[],
		);
	},
);

test("architecture guard scans code after a regex literal that contains a backtick", async () => {
	assert.deepEqual(
		await problemCodesFor(
			[
				"const backtick = /`/;",
				"export const hasBacktick = (text: string) => backtick.test(text);",
				unparsedJson,
				'const done = `${hasBacktick("`")}`;',
				"",
			].join("\n"),
		),
		["missing-parse-derived-type"],
	);
});

test("architecture guard does not accept event store words without declared event types and read sides", async () => {
	assert.deepEqual(
		await problemCodesFor(
			[
				"export const eventStore = { events: [] as string[] };",
				"export const snapshot = 1;",
				"",
			].join("\n"),
		),
		["missing-event-architecture"],
	);
	assert.deepEqual(
		await problemCodesFor(
			[
				"export type DemoEvent = { readonly id: string };",
				"export const eventStore: DemoEvent[] = [];",
				"export const snapshot = 1;",
				"",
			].join("\n"),
		),
		["missing-event-architecture"],
	);
	assert.deepEqual(
		await problemCodesFor(
			[
				"export type DemoEvent = { readonly id: string };",
				"export const eventStore: DemoEvent[] = [];",
				"export const foldDemoEvents = (events: readonly DemoEvent[]) => events.length;",
				"",
			].join("\n"),
		),
		[],
	);
});

const otherProof = "packages/family/other-contract";

test("architecture guard reports baseline roots that no longer exist on unrelated changes", async () => {
	assert.deepEqual(
		await problemCodesFor("export const ok = true;\n", {
			"scripts/checks/architecture-guardrails-baseline.json": JSON.stringify({
				"missing-parse-derived-type": [otherProof],
			}),
			[`${otherProof}/README.md`]: "# Other\n",
		}),
		["missing-baseline-root"],
	);
});

test("architecture guard reports stale baseline entries on unrelated changes", async () => {
	assert.deepEqual(
		await problemCodesFor("export const ok = true;\n", {
			"scripts/checks/architecture-guardrails-baseline.json": JSON.stringify({
				"missing-parse-derived-type": [otherProof],
				"missing-event-architecture": [otherProof],
			}),
			[`${otherProof}/src/other.ts`]:
				"export const load = (input: unknown) => input;\n",
		}),
		["stale-guardrail-baseline"],
	);
});

test.each([
	["unreadable JSON", "{"],
	["non-object", "[]"],
	["unknown check code", JSON.stringify({ "missing-tests": [] })],
	["non-string root", JSON.stringify({ "missing-parse-derived-type": [1] })],
])(
	"architecture guard fails closed on a baseline with %s",
	async (_name, baseline) => {
		assert.deepEqual(
			await problemCodesFor("export const ok = true;\n", {
				"scripts/checks/architecture-guardrails-baseline.json": baseline,
			}),
			["invalid-guardrail-baseline"],
		);
	},
);

test("architecture guard ignores docs-only package edits", async () => {
	await withFixture(async (root) => {
		await write(root, "packages/family/demo-contract/README.md", "# Demo\n");

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo-contract/README.md"],
		});

		assert.deepEqual(result.problems, []);
	});
});

test("implementationPackageRoots maps production package paths", () => {
	assert.deepEqual(
		implementationPackageRoots([
			"packages/internal/core/kernel/src/index.ts",
			"packages/internal/runtime/local/src/index.ts",
			"packages/packs/README.md",
			"apps/cli/src/index.ts",
			"tools/fuzz/src/index.ts",
			"examples/hello-bindle/src/main.ts",
			"docs/design/index.md",
		]),
		[
			"packages/internal/core/kernel",
			"packages/internal/runtime/local",
			"apps/cli",
			"tools/fuzz",
		],
	);
});

test("implementationPackageRoots ignores barebones examples", () => {
	assert.deepEqual(
		implementationPackageRoots([
			"examples/hello-bindle/src/api.ts",
			"examples/hello-bindle/src/bindle.ts",
		]),
		[],
	);
});

test("architecture guard rejects production packages with misplaced data models and contracts", async () => {
	await withFixture(async (root) => {
		await write(
			root,
			"packages/family/demo/src/demo.ts",
			"export const demo = true;\n",
		);
		await write(
			root,
			"packages/family/demo/proto/demo.proto",
			'syntax = "proto3";\nmessage Demo {}\n',
		);
		await write(root, "packages/family/demo/proto/demo.cue", "Demo: {}\n");
		await write(
			root,
			"packages/family/demo/pacts/demo.pact.json",
			JSON.stringify({
				consumer: { name: "demo-consumer" },
				provider: { name: "demo-provider" },
				interactions: [],
			}),
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo/src/demo.ts"],
		});

		const codes = result.problems.map((problem) => problem.code);
		assert.ok(codes.includes("missing-data-models-folder"));
		assert.ok(codes.includes("misplaced-data-model"));
		assert.ok(codes.includes("missing-contracts-pact"));
	});
});

test("architecture guard accepts compliant production packages", async () => {
	await withFixture(async (root) => {
		await write(
			root,
			"packages/family/demo/src/demo.ts",
			"export const demo = true;\n",
		);
		await write(
			root,
			"packages/family/demo/data-models/demo.proto",
			'syntax = "proto3";\nmessage Demo {}\n',
		);
		await write(
			root,
			"packages/family/demo/data-models/demo.cue",
			"Demo: {}\n",
		);
		await write(
			root,
			"packages/family/demo/contracts/pacts/demo-boundary.pact.json",
			JSON.stringify({
				consumer: { name: "c" },
				provider: { name: "p" },
				interactions: [],
			}),
		);
		await write(
			root,
			"packages/family/demo/src/demo-store.ts",
			architectureEvidenceSource,
		);

		const result = await checkArchitectureGuardrails({
			root,
			files: ["packages/family/demo/src/demo.ts"],
		});

		assert.deepEqual(result.problems, []);
	});
});

test("architecture guard rejects nested npm/yarn/pnpm lockfiles anywhere in the tree", async () => {
	await withFixture(async (root) => {
		const result = await checkArchitectureGuardrails({
			root,
			files: [
				"packages/family/demo-contract/package-lock.json",
				"packages/internal/core/kernel/yarn.lock",
				"packages/family/demo-contract/pnpm-lock.yaml",
				"pnpm-lock.yaml",
			],
		});

		assert.deepEqual(
			result.problems
				.filter((problem) => problem.code === "single-lockfile")
				.map((problem) => problem.packageRoot),
			[
				"packages/family/demo-contract/package-lock.json",
				"packages/internal/core/kernel/yarn.lock",
				"packages/family/demo-contract/pnpm-lock.yaml",
			],
		);
	});
});
