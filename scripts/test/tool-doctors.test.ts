import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	runToolDoctors,
	TOOL_DOCTORS,
	type ToolDoctorRunner,
} from "../checks/tool-doctors.mts";

function runnerFor(
	outputs: Record<string, { status: number | null; output: string }>,
): ToolDoctorRunner {
	return (command, args) =>
		outputs[[command, ...args].join(" ")] ?? { status: null, output: "" };
}

const CLEAN = {
	"pnpm doctor": { status: 0, output: "" },
	"pnpm exec biome migrate --colors=off": {
		status: 0,
		output:
			"configuration ━━━\n\n  i Migration results:\n  - /repo/biome.json: no migration needed.\n",
	},
	"sh -c git ls-files -z '*.cue' | xargs -0 cue fmt --check": {
		status: 0,
		output: "",
	},
};

describe("tool doctors", () => {
	it("passes when every doctor is clean", () => {
		assert.deepEqual(runToolDoctors(TOOL_DOCTORS, runnerFor(CLEAN)), [
			{ name: "pnpm doctor", problems: [] },
			{ name: "biome migrate", problems: [] },
			{ name: "cue fmt", problems: [] },
		]);
	});

	it("reports a Biome configuration that needs migrating although biome exits 0", () => {
		const outcomes = runToolDoctors(
			TOOL_DOCTORS,
			runnerFor({
				...CLEAN,
				"pnpm exec biome migrate --colors=off": {
					status: 0,
					output:
						"/repo/biome.json migrate ━━━━━━━━\n\n  i Configuration file can be updated.\n",
				},
			}),
		);
		assert.deepEqual(outcomes[1], {
			name: "biome migrate",
			problems: [
				"/repo/biome.json migrate",
				"i Configuration file can be updated.",
			],
		});
	});

	it("reports what pnpm doctor printed when it fails", () => {
		const outcomes = runToolDoctors(
			TOOL_DOCTORS,
			runnerFor({
				...CLEAN,
				"pnpm doctor": {
					status: 1,
					output: "\nWARN  global bin dir is not in PATH\n",
				},
			}),
		);
		assert.deepEqual(outcomes[0], {
			name: "pnpm doctor",
			problems: ["WARN  global bin dir is not in PATH"],
		});
	});

	it("names each CUE file that cue fmt would change", () => {
		const outcomes = runToolDoctors(
			TOOL_DOCTORS,
			runnerFor({
				...CLEAN,
				"sh -c git ls-files -z '*.cue' | xargs -0 cue fmt --check": {
					status: 1,
					output: "schemas/a.cue\nschemas/b.cue\n",
				},
			}),
		);
		assert.deepEqual(outcomes[2], {
			name: "cue fmt",
			problems: ["schemas/a.cue needs cue fmt", "schemas/b.cue needs cue fmt"],
		});
	});

	it("fails a doctor that could not start", () => {
		const outcomes = runToolDoctors(TOOL_DOCTORS, runnerFor({}));
		assert.deepEqual(outcomes[0], {
			name: "pnpm doctor",
			problems: ["pnpm doctor could not run"],
		});
	});
});
