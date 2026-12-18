import { spawnSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface ToolDoctor {
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly problems: (output: string, status: number | null) => string[];
}

export interface ToolDoctorOutcome {
	readonly name: string;
	readonly problems: readonly string[];
}

export type ToolDoctorRunner = (
	command: string,
	args: readonly string[],
) => { readonly status: number | null; readonly output: string };

function nonEmptyLines(output: string): string[] {
	return output
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

export const TOOL_DOCTORS: readonly ToolDoctor[] = [
	{
		name: "pnpm doctor",
		command: "pnpm",
		args: ["doctor"],
		problems: (output, status) =>
			status === 0 ? [] : nonEmptyLines(output).slice(0, 20),
	},
	{
		name: "biome migrate",
		command: "pnpm",
		args: ["exec", "biome", "migrate", "--colors=off"],
		problems: (output, status) => {
			if (status !== 0) return nonEmptyLines(output).slice(0, 20);
			return nonEmptyLines(output)
				.filter((line) =>
					/ migrate ━|Configuration file can be updated/u.test(line),
				)
				.map((line) => line.replace(/\s*━+$/u, ""));
		},
	},
	{
		name: "cue fmt",
		command: "sh",
		args: ["-c", "git ls-files -z '*.cue' | xargs -0 cue fmt --check"],
		problems: (output, status) =>
			status === 0
				? []
				: nonEmptyLines(output)
						.slice(0, 20)
						.map((line) => `${line} needs cue fmt`),
	},
];

export const runToolDoctor: ToolDoctorRunner = (command, args) => {
	const result = spawnSync(command, [...args], {
		encoding: "utf8",
		env: { ...process.env, NO_COLOR: "1" },
		timeout: 120_000,
	});
	return {
		status: result.error ? null : result.status,
		output: `${result.stdout ?? ""}\n${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`,
	};
};

export function runToolDoctors(
	doctors: readonly ToolDoctor[],
	run: ToolDoctorRunner,
): ToolDoctorOutcome[] {
	return doctors.map((doctor) => {
		const result = run(doctor.command, doctor.args);
		if (result.status === null) {
			return {
				name: doctor.name,
				problems: [
					`${[doctor.command, ...doctor.args].join(" ")} could not run`,
					...nonEmptyLines(result.output),
				],
			};
		}
		return {
			name: doctor.name,
			problems: doctor.problems(result.output, result.status),
		};
	});
}

function main(): number {
	const outcomes = runToolDoctors(TOOL_DOCTORS, runToolDoctor);
	for (const outcome of outcomes) {
		if (outcome.problems.length === 0) {
			console.log(`ok    ${outcome.name}`);
			continue;
		}
		console.error(`fail  ${outcome.name}`);
		for (const problem of outcome.problems) console.error(`      ${problem}`);
	}
	return outcomes.some((outcome) => outcome.problems.length > 0) ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exit(main());
