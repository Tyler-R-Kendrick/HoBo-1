import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	assertionFailure,
	copyPackage,
	fullSkillMutants,
	occurrences,
	replaceOnce,
	repoPath,
} from "../../../../scripts/checks/mutation-harness.mts";

type Edit = readonly [string, string, string, number?, number?];

const cases: readonly (readonly [string, readonly Edit[]])[] = [
	[
		"report-wire-check",
		[
			[
				"src/replay/proto.ts",
				"\tcheckReplayWire(captured, \"report\");",
				""
			]
		]
	],
	[
		"divergence-wire-check",
		[
			[
				"src/replay/proto.ts",
				"\tcheckReplayWire(captured, \"divergence\");",
				""
			]
		]
	],
	[
		"oversized-varint",
		[
			[
				"src/replay/wire.ts",
				"if (index === 9 && byte > 1)",
				"if (false)"
			]
		]
	],
	[
		"numeric-limits",
		[
			[
				"src/replay/proto.ts",
				"if (seq > BigInt(Number.MAX_SAFE_INTEGER))",
				"if (false)"
			],
			[
				"src/replay/parse.ts",
				"if (!Number.isSafeInteger(value))",
				"if (false)"
			]
		]
	],
	[
		"empty-proto-json",
		[
			[
				"src/replay/proto.ts",
				"return reportFromMessage(fromJson(ReplayReportSchema, captured));",
				"return parseReplayReport(captured);"
			]
		]
	],
	[
		"json-report-capture",
		[
			[
				"src/replay/proto.ts",
				"const captured = captureProtoJson(raw);",
				"const captured = raw;",
				2,
				1
			]
		]
	],
	[
		"json-divergence-capture",
		[
			[
				"src/replay/proto.ts",
				"const captured = captureProtoJson(raw);",
				"const captured = raw;",
				2,
				-1
			]
		]
	],
	[
		"binary-capture",
		[
			[
				"src/replay/proto.ts",
				"const captured = new Uint8Array(bytes);",
				"const captured = bytes;",
				2,
				1
			]
		]
	],
	[
		"json-depth",
		[
			[
				"src/replay/proto-json.ts",
				"if (depth > 100)",
				"if (false)"
			]
		]
	],
	[
		"drop-positions",
		[
			[
				"src/replay/proto.ts",
				"\t\tseqVector,",
				"\t\tseqVector: [],"
			]
		]
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-protobuf",
	prefix: "hobo-replay-proto-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, edits]) => {
		const scratch = copyPackage(
			repoPath("packages/internal/runtime/core"),
			path.join(temp, "runtime"),
		);
		for (const [filename, before, after, expected = 1, count = 1] of edits) {
			const target = path.join(scratch, filename);
			const original = readFileSync(target, "utf8");
			const found = occurrences(original, before);
			if (found !== expected)
				throw new Error(
					`${name}: expected ${expected} sites in ${filename}, found ${found}`,
				);
			if (count === -1) {
				const at = original.lastIndexOf(before);
				writeFileSync(
					target,
					original.slice(0, at) + replaceOnce(original.slice(at), before, after),
				);
			} else {
				let changed = original;
				let from = 0;
				for (let done = 0; done < count; done += 1) {
					const at = changed.indexOf(before, from);
					if (at < 0) break;
					changed = changed.slice(0, at) + after + changed.slice(at + before.length);
					from = at + after.length;
				}
				writeFileSync(target, changed);
			}
		}
		return { REPLAY_PROTO_VERIFY_PACKAGE_ROOT: scratch };
	},
	killed: (output) =>
		assertionFailure(output, "FAIL  test/replay/protobuf-adapter.test.ts >"),
	timeoutMs: 600_000,
});
