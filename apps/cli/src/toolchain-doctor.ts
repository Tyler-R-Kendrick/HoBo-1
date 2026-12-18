import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export interface ToolRunResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

export type ToolRunner = (
	command: string,
	args: readonly string[],
	cwd: string,
) => ToolRunResult;

export type ToolchainPinSource = "mise.toml" | "package.json";

export interface ToolchainPin {
	readonly tool: string;
	readonly version: string;
	readonly source: ToolchainPinSource;
}

export interface ToolchainVersionCheck extends ToolchainPin {
	readonly installed?: string;
	readonly matches: boolean;
}

export interface ToolDoctorResult {
	readonly tool: "mise" | "pnpm";
	readonly command: string;
	readonly available: boolean;
	readonly ok: boolean;
	readonly findings: readonly string[];
}

export interface ToolchainDoctorReport {
	readonly applicable: boolean;
	readonly projectDir: string;
	readonly versions: readonly ToolchainVersionCheck[];
	readonly doctors: readonly ToolDoctorResult[];
}

export interface ToolchainDoctorSection {
	readonly report: ToolchainDoctorReport;
	readonly remediation: readonly string[];
}

export interface ToolchainDoctorOptions {
	readonly projectDir: string;
	readonly run?: ToolRunner;
	readonly nodeVersion?: string;
}

const VERSION_PROBES = {
	pnpm: ["pnpm", "--version"],
	turbo: ["turbo", "--version"],
} as const satisfies Readonly<Record<string, readonly [string, ...string[]]>>;
type ProbedTool = keyof typeof VERSION_PROBES;

const PackageManifest = z.object({
	packageManager: z.string().optional(),
	devDependencies: z.record(z.string(), z.string()).optional(),
});

function isProbedTool(tool: string): tool is ProbedTool {
	return Object.hasOwn(VERSION_PROBES, tool);
}
const DOCTOR_TIMEOUT_MS = 60_000;
const VERSION_PATTERN = /\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?/u;

export const runTool: ToolRunner = (command, args, cwd) => {
	const result = spawnSync(command, [...args], {
		cwd,
		encoding: "utf8",
		timeout: DOCTOR_TIMEOUT_MS,
		env: { ...process.env, NO_COLOR: "1" },
	});
	return {
		status: result.error ? null : result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
};

export function readMiseToolPins(miseToml: string): ToolchainPin[] {
	const pins: ToolchainPin[] = [];
	let inTools = false;
	for (const rawLine of miseToml.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.startsWith("[")) {
			inTools = line === "[tools]";
			continue;
		}
		if (!inTools) continue;
		const match = /^"?([A-Za-z0-9:@/_.-]+)"?\s*=\s*"([^"]+)"/u.exec(line);
		if (match?.[1] && match[2]) {
			pins.push({ tool: match[1], version: match[2], source: "mise.toml" });
		}
	}
	return pins;
}

export function readPackageJsonPins(packageJson: string): ToolchainPin[] {
	const manifest = PackageManifest.safeParse(JSON.parse(packageJson));
	if (!manifest.success) return [];
	const pins: ToolchainPin[] = [];
	const { packageManager, devDependencies } = manifest.data;
	if (packageManager !== undefined) {
		const [tool, version] = packageManager.split("@");
		if (tool && version) {
			pins.push({
				tool,
				version: version.split("+")[0] ?? version,
				source: "package.json",
			});
		}
	}
	const turbo = devDependencies?.turbo;
	if (turbo !== undefined && /^\d/u.test(turbo)) {
		pins.push({ tool: "turbo", version: turbo, source: "package.json" });
	}
	return pins;
}

export function versionSatisfiesPin(installed: string, pinned: string) {
	if (pinned === "latest") return true;
	return installed === pinned || installed.startsWith(`${pinned}.`);
}

function parseVersion(output: string): string | undefined {
	return VERSION_PATTERN.exec(output)?.[0];
}

function readOptional(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function installedVersion(
	tool: string,
	options: Required<ToolchainDoctorOptions>,
): string | undefined {
	if (tool === "node") return options.nodeVersion;
	if (!isProbedTool(tool)) return undefined;
	const [command, ...args] = VERSION_PROBES[tool];
	const result = options.run(command, args, options.projectDir);
	return result.status === 0 ? parseVersion(result.stdout) : undefined;
}

function numberedFindings(output: string): string[] {
	return output
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => /^\d+\.\s/u.test(line));
}

function runMiseDoctor(options: Required<ToolchainDoctorOptions>) {
	const result = options.run("mise", ["doctor"], options.projectDir);
	const output = `${result.stdout}\n${result.stderr}`;
	return {
		tool: "mise",
		command: "mise doctor",
		available: result.status !== null,
		ok: result.status === 0,
		findings: numberedFindings(output),
	} satisfies ToolDoctorResult;
}

function runPnpmDoctor(options: Required<ToolchainDoctorOptions>) {
	const result = options.run("pnpm", ["doctor"], options.projectDir);
	const output = `${result.stdout}\n${result.stderr}`;
	return {
		tool: "pnpm",
		command: "pnpm doctor",
		available: result.status !== null,
		ok: result.status === 0,
		findings: output
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => line.length > 0),
	} satisfies ToolDoctorResult;
}

export function buildToolchainDoctorSection(
	input: ToolchainDoctorOptions,
): ToolchainDoctorSection {
	const options: Required<ToolchainDoctorOptions> = {
		projectDir: input.projectDir,
		run: input.run ?? runTool,
		nodeVersion: input.nodeVersion ?? process.versions.node,
	};
	const miseToml = readOptional(join(options.projectDir, "mise.toml"));
	const packageJson = readOptional(join(options.projectDir, "package.json"));
	if (miseToml === undefined) {
		return {
			report: {
				applicable: false,
				projectDir: options.projectDir,
				versions: [],
				doctors: [],
			},
			remediation: [],
		};
	}

	const pins = [
		...readMiseToolPins(miseToml),
		...(packageJson === undefined ? [] : readPackageJsonPins(packageJson)),
	].filter((pin) => pin.tool === "node" || isProbedTool(pin.tool));
	const installed = new Map<string, string | undefined>();
	const versions = pins.map((pin): ToolchainVersionCheck => {
		if (!installed.has(pin.tool)) {
			installed.set(pin.tool, installedVersion(pin.tool, options));
		}
		const version = installed.get(pin.tool);
		if (version === undefined) return { ...pin, matches: false };
		return {
			...pin,
			installed: version,
			matches: versionSatisfiesPin(version, pin.version),
		};
	});

	const doctors: ToolDoctorResult[] = [runMiseDoctor(options)];
	if (packageJson !== undefined) doctors.push(runPnpmDoctor(options));

	const remediation: string[] = [];
	for (const check of versions) {
		if (check.matches) continue;
		remediation.push(
			check.installed === undefined
				? `${check.tool} is not on PATH; ${check.source} pins ${check.version}. Run \`mise install\`.`
				: `${check.tool} ${check.installed} does not match ${check.version} pinned in ${check.source}. Run \`mise install\`.`,
		);
	}
	for (const doctor of doctors) {
		if (!doctor.available) {
			remediation.push(
				`${doctor.tool} is not on PATH, so \`${doctor.command}\` could not run.`,
			);
		} else if (!doctor.ok) {
			remediation.push(
				`\`${doctor.command}\` reported problems: ${doctor.findings.join("; ") || "see its output"}.`,
			);
		}
	}

	return {
		report: {
			applicable: true,
			projectDir: options.projectDir,
			versions,
			doctors,
		},
		remediation,
	};
}
