import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	buildToolchainDoctorSection,
	readMiseToolPins,
	readPackageJsonPins,
	type ToolRunner,
	versionSatisfiesPin,
} from "../src/toolchain-doctor.js";

const MISE_TOML = `[tools]
node = "24"
pnpm = "10.33.4"
turbo = "2.11.10"
cue = "0.14.0"

[env]
HOBO_MISE = "1"

[tasks.doctor]
run = "pnpm run doctor"
`;

const PACKAGE_JSON = JSON.stringify({
	packageManager: "pnpm@10.33.4",
	devDependencies: { turbo: "2.11.10", vitest: "^4.1.9" },
});

const created: string[] = [];

afterEach(() => {
	for (const dir of created.splice(0)) rmSync(dir, { recursive: true });
});

function project(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-toolchain-doctor-"));
	created.push(dir);
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(dir, name), content);
	}
	return dir;
}

interface FakeToolRunner {
	readonly run: ToolRunner;
	readonly calls: string[];
}

interface FakeToolOutput {
	readonly status: number | null;
	readonly stdout?: string;
}

function runner(outputs: Record<string, FakeToolOutput>): FakeToolRunner {
	const calls: string[] = [];
	return {
		calls,
		run: (command, args) => {
			const key = [command, ...args].join(" ");
			calls.push(key);
			const output = outputs[key] ?? { status: null };
			return { status: output.status, stdout: output.stdout ?? "", stderr: "" };
		},
	};
}

const HEALTHY = {
	"pnpm --version": { status: 0, stdout: "10.33.4\n" },
	"turbo --version": { status: 0, stdout: "2.11.10\n" },
	"mise doctor": { status: 0, stdout: "No problems found\n" },
	"pnpm doctor": { status: 0, stdout: "" },
};

describe("readMiseToolPins", () => {
	it("reads only the [tools] table", () => {
		expect(readMiseToolPins(MISE_TOML)).toEqual([
			{ tool: "node", version: "24", source: "mise.toml" },
			{ tool: "pnpm", version: "10.33.4", source: "mise.toml" },
			{ tool: "turbo", version: "2.11.10", source: "mise.toml" },
			{ tool: "cue", version: "0.14.0", source: "mise.toml" },
		]);
	});
});

describe("readPackageJsonPins", () => {
	it("reads the packageManager and an exact turbo pin", () => {
		expect(readPackageJsonPins(PACKAGE_JSON)).toEqual([
			{ tool: "pnpm", version: "10.33.4", source: "package.json" },
			{ tool: "turbo", version: "2.11.10", source: "package.json" },
		]);
	});

	it("drops a packageManager integrity suffix", () => {
		expect(
			readPackageJsonPins(
				JSON.stringify({ packageManager: "pnpm@10.33.4+sha512.abc" }),
			),
		).toEqual([{ tool: "pnpm", version: "10.33.4", source: "package.json" }]);
	});
});

describe("versionSatisfiesPin", () => {
	it("accepts an exact version and a version inside a major pin", () => {
		expect(versionSatisfiesPin("10.33.4", "10.33.4")).toBe(true);
		expect(versionSatisfiesPin("24.22.2", "24")).toBe(true);
	});

	it("rejects a different version and a prefix that is not a component", () => {
		expect(versionSatisfiesPin("10.32.0", "10.33.4")).toBe(false);
		expect(versionSatisfiesPin("240.1.0", "24")).toBe(false);
	});
});

describe("buildToolchainDoctorSection", () => {
	it("is not applicable outside a mise project", () => {
		const { run, calls } = runner(HEALTHY);
		const section = buildToolchainDoctorSection({
			projectDir: project({ "package.json": PACKAGE_JSON }),
			run,
		});
		expect(section.report.applicable).toBe(false);
		expect(section.remediation).toEqual([]);
		expect(calls).toEqual([]);
	});

	it("reports matching pins and clean tool doctors without remediation", () => {
		const { run, calls } = runner(HEALTHY);
		const section = buildToolchainDoctorSection({
			projectDir: project({
				"mise.toml": MISE_TOML,
				"package.json": PACKAGE_JSON,
			}),
			run,
			nodeVersion: "24.22.2",
		});
		expect(section.remediation).toEqual([]);
		expect(section.report.versions.every((check) => check.matches)).toBe(true);
		expect(section.report.versions.map((check) => check.tool)).toEqual([
			"node",
			"pnpm",
			"turbo",
			"pnpm",
			"turbo",
		]);
		expect(section.report.doctors.map((doctor) => doctor.command)).toEqual([
			"mise doctor",
			"pnpm doctor",
		]);
		expect(calls.filter((call) => call === "pnpm --version")).toHaveLength(1);
	});

	it("flags a tool version that drifted from its pins", () => {
		const { run } = runner({
			...HEALTHY,
			"turbo --version": { status: 0, stdout: "2.9.0\n" },
		});
		const section = buildToolchainDoctorSection({
			projectDir: project({
				"mise.toml": MISE_TOML,
				"package.json": PACKAGE_JSON,
			}),
			run,
			nodeVersion: "22.1.0",
		});
		expect(section.remediation).toEqual([
			"node 22.1.0 does not match 24 pinned in mise.toml. Run `mise install`.",
			"turbo 2.9.0 does not match 2.11.10 pinned in mise.toml. Run `mise install`.",
			"turbo 2.9.0 does not match 2.11.10 pinned in package.json. Run `mise install`.",
		]);
	});

	it("passes on the problems a tool doctor reports", () => {
		const { run } = runner({
			...HEALTHY,
			"mise doctor": {
				status: 1,
				stdout: "1 problem found:\n\n1. tool node@24 is not installed\n",
			},
		});
		const section = buildToolchainDoctorSection({
			projectDir: project({
				"mise.toml": MISE_TOML,
				"package.json": PACKAGE_JSON,
			}),
			run,
			nodeVersion: "24.22.2",
		});
		expect(section.report.doctors[0]).toEqual({
			tool: "mise",
			command: "mise doctor",
			available: true,
			ok: false,
			findings: ["1. tool node@24 is not installed"],
		});
		expect(section.remediation).toEqual([
			"`mise doctor` reported problems: 1. tool node@24 is not installed.",
		]);
	});

	it("reports missing tools instead of failing", () => {
		const { run } = runner({});
		const section = buildToolchainDoctorSection({
			projectDir: project({ "mise.toml": MISE_TOML }),
			run,
			nodeVersion: "24.22.2",
		});
		expect(section.report.doctors).toEqual([
			{
				tool: "mise",
				command: "mise doctor",
				available: false,
				ok: false,
				findings: [],
			},
		]);
		expect(section.remediation).toEqual([
			"pnpm is not on PATH; mise.toml pins 10.33.4. Run `mise install`.",
			"turbo is not on PATH; mise.toml pins 2.11.10. Run `mise install`.",
			"mise is not on PATH, so `mise doctor` could not run.",
		]);
	});
});
