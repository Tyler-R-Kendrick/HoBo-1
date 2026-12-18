import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export const CI_RUNNER_BASE_DOCKERFILE =
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile";
export const CI_RUNNER_CONTRACT = "scripts/lib/ci-runner-contract.mts";
export const CI_RUNNER_BUILD_SCRIPT =
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh";
export const CI_RUNNER_SYSTEM_PACKAGES =
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt";
export const MISE_TOML = "mise.toml";
export const MISE_LOCK = "mise.lock";
export const JOB_TOOLS_ENV = "HOBO_CI_JOB_TOOLS";
export const JOB_SCOPED_MISE_TOOLS: readonly string[] = [
	"betterleaks",
	"syft",
	"z3",
];

export function requestedJobTools(
	env: NodeJS.ProcessEnv = process.env,
): readonly string[] | "all" {
	const requested = env[JOB_TOOLS_ENV];
	if (requested === undefined || requested.trim() === "all") return "all";
	return requested.split(/[\s,]+/u).filter(Boolean);
}

export function jobMiseTools(
	configured: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	const requested = requestedJobTools(env);
	if (requested === "all") return configured;
	const extras = new Set(requested);
	return configured.filter(
		(tool) => !JOB_SCOPED_MISE_TOOLS.includes(tool) || extras.has(tool),
	);
}

export function unknownJobTools(
	env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	const requested = requestedJobTools(env);
	if (requested === "all") return [];
	return requested.filter((tool) => !JOB_SCOPED_MISE_TOOLS.includes(tool));
}
export const CI_RUNNER_IMAGE_VERSION_INPUTS = [
	MISE_LOCK,
	MISE_TOML,
	CI_RUNNER_SYSTEM_PACKAGES,
	CI_RUNNER_BASE_DOCKERFILE,
	CI_RUNNER_CONTRACT,
	CI_RUNNER_BUILD_SCRIPT,
] as const;

/** Digest-pinned debian:bookworm-slim for the CI runner base layer (must match base/Dockerfile FROM). */
export const CI_RUNNER_DEBIAN_BOOKWORM_SLIM =
	"debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";

export const CI_RUNNER_TURBO_AUBE_LOCK_DIR = ".mise/locks/turbo/2.11.10";

const PLAYWRIGHT_BROWSERS_PATH = "/opt/pw-browsers";

export function ciRunnerPlaywrightVersion(root: string): string {
	const manifest = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	) as {
		devDependencies?: { playwright?: string };
	};
	const version = manifest.devDependencies?.playwright;
	if (!version || !/^\d+\.\d+\.\d+$/u.test(version)) {
		throw new Error(
			"The runner image requires an exact Playwright version in package.json",
		);
	}
	return version;
}

const HEADLESS_SHELL_PROBE = "hobo-headless-shell-ok";

export const CI_RUNNER_PREFLIGHT_NODE_ARGS = [
	"--no-warnings",
	"scripts/ci/runner-preflight.mts",
] as const;

/** Version tag derived from toolchain lock + base manifest (reproducible rebuild key). */
export function ciRunnerImageVersion(root: string): string {
	// build.sh skips the build when this version is already on the host, so
	// how it assembles the image has to move the version too.
	const parts = CI_RUNNER_IMAGE_VERSION_INPUTS.map((rel) =>
		readFileSync(join(root, rel)),
	);
	const digest = createHash("sha256")
		.update(Buffer.concat(parts))
		.update(ciRunnerPlaywrightVersion(root))
		.digest("hex");
	return `v${digest.slice(0, 12)}`;
}

export function readBaseDockerfileFrom(root: string): string {
	return readFileSync(join(root, CI_RUNNER_BASE_DOCKERFILE), "utf8");
}

/** Ensures base/Dockerfile pins the canonical debian digest (single source of truth). */
export function assertBaseDockerfileDigestPinned(root: string): void {
	const dockerfile = readBaseDockerfileFrom(root);
	if (!dockerfile.includes(CI_RUNNER_DEBIAN_BOOKWORM_SLIM)) {
		throw new Error(
			`${CI_RUNNER_BASE_DOCKERFILE} must FROM ${CI_RUNNER_DEBIAN_BOOKWORM_SLIM}`,
		);
	}
}

export type DockerHubDigestRef = { repository: string; digest: string };

/** `debian:bookworm-slim@sha256:<hex>` → `{ repository: "library/debian", digest }`. */
export function parseDockerHubDigestRef(imageRef: string): DockerHubDigestRef {
	const match = imageRef.match(
		/^([a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)?)(?::[\w][\w.-]*)?@(sha256:[a-f0-9]{64})$/,
	);
	const name = match?.[1];
	const digest = match?.[2];
	if (name === undefined || digest === undefined)
		throw new Error(`not a digest-pinned Docker Hub ref: ${imageRef}`);
	return {
		repository: name.includes("/") ? name : `library/${name}`,
		digest,
	};
}

// Index and manifest types alike. The Debian `docker.io` CLI in the runner
// image rejects an OCI index whose children are OCI manifests (attestations),
// so `docker manifest inspect` cannot be the check.
const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** Verifies Docker Hub serves the pinned base image digest (anonymous registry API). */
export async function verifyBaseImageDigestResolves(
	imageRef: string = CI_RUNNER_DEBIAN_BOOKWORM_SLIM,
	fetchImpl: typeof fetch = fetch,
): Promise<ContractCheck> {
	const fail = (detail: string): ContractCheck => ({
		ok: false,
		name: "base-image-digest",
		detail: `${imageRef}: ${detail}`,
	});
	const { repository, digest } = parseDockerHubDigestRef(imageRef);
	const tokenResponse = await fetchImpl(
		`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`,
	);
	if (!tokenResponse.ok)
		return fail(`registry token request returned ${tokenResponse.status}`);
	const token = (await tokenResponse.text()).match(
		/"token"\s*:\s*"([^"]+)"/,
	)?.[1];
	if (!token) return fail("registry token response carried no token");
	const manifest = await fetchImpl(
		`https://registry-1.docker.io/v2/${repository}/manifests/${digest}`,
		{
			method: "HEAD",
			headers: { authorization: `Bearer ${token}`, accept: MANIFEST_ACCEPT },
		},
	);
	if (!manifest.ok) return fail(`manifest request returned ${manifest.status}`);
	const served = manifest.headers.get("docker-content-digest");
	if (served !== digest)
		return fail(`registry served ${served ?? "no digest"}, expected ${digest}`);
	return { ok: true, name: "base-image-digest", detail: imageRef };
}

export function assertTurboLockSidecarsPresent(root: string): void {
	const lockText = readFileSync(join(root, MISE_LOCK), "utf8");
	const expectedDigest =
		"sha256:98a66ba91c04476d3edfbbe6d7153fae49b3c4b1d174805797db67030dd35af2";
	if (!lockText.includes(`digest = "${expectedDigest}"`)) {
		throw new Error(
			`${MISE_LOCK} turbo aube digest mismatch; run mise lock and commit ${CI_RUNNER_TURBO_AUBE_LOCK_DIR}`,
		);
	}
	for (const name of ["aube-lock.yaml", "package.json"]) {
		const path = join(root, CI_RUNNER_TURBO_AUBE_LOCK_DIR, name);
		if (!existsSync(path)) {
			throw new Error(`missing committed turbo lock sidecar: ${path}`);
		}
	}
}

export type ContractCheck = { ok: boolean; name: string; detail: string };

export type CommandResult = {
	readonly ok: boolean;
	readonly out: string;
	readonly command?: string;
	readonly failure?: string;
};
export type CommandOptions = { readonly cwd?: string };
export type CommandRunner = (
	cmd: string,
	args: string[],
	options?: CommandOptions,
) => CommandResult;

function commandLine(cmd: string, args: readonly string[]): string {
	return [cmd, ...args]
		.map((arg) =>
			/^[\w./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
		)
		.join(" ");
}

function outputTail(output: string | null): string {
	const lines = (output ?? "").trim().split("\n").filter(Boolean);
	return lines.slice(-3).join(" | ") || "(empty)";
}

function commandFailure(result: CommandResult, fallback: string): string {
	const command = result.command ?? fallback;
	if (result.failure) {
		return result.failure.startsWith(command)
			? result.failure
			: `${command}: ${result.failure}`;
	}
	return `${command}: ${result.out || "failed"}`;
}

export function spawnCommand(
	cmd: string,
	args: string[],
	options: CommandOptions = {},
): CommandResult {
	const r = spawnSync(cmd, args, { encoding: "utf8", cwd: options.cwd });
	const command = commandLine(cmd, args);
	const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
	if (r.error) {
		const error: NodeJS.ErrnoException = r.error;
		const code = error.code ?? "UNKNOWN";
		const reason =
			code === "ENOENT"
				? "spawn error ENOENT (not installed in runner image)"
				: `spawn error ${code}`;
		return {
			ok: false,
			out,
			command,
			failure: `${command}: ${reason}: ${error.message}`,
		};
	}
	if (r.signal) {
		return {
			ok: false,
			out,
			command,
			failure: `${command}: terminated by signal ${r.signal} (no exit status)`,
		};
	}
	if (r.status !== 0) {
		return {
			ok: false,
			out,
			command,
			failure: `${command}: exited ${r.status ?? "with no status"}; stderr tail: ${outputTail(r.stderr)}`,
		};
	}
	return { ok: true, out, command };
}

function miseToolVersionArgs(tool: string): string[] {
	return tool === "cue" ||
		tool === "betterleaks" ||
		tool === "go" ||
		tool === "syft"
		? ["version"]
		: ["--version"];
}

function runMiseToolVersion(
	run: CommandRunner,
	root: string,
	tool: string,
): CommandResult {
	return run("mise", ["exec", "--", tool, ...miseToolVersionArgs(tool)], {
		cwd: root,
	});
}

function exportMiseToolBinDirsToPath(
	root: string,
	tools: readonly string[],
	run: CommandRunner,
	env: NodeJS.ProcessEnv,
	appendFile: (path: string, data: string) => void,
): { ok: true } | { ok: false; detail: string } {
	const binDirs: string[] = [];
	for (const tool of tools) {
		const resolveArgs = ["--cd", root, "which", tool];
		const resolved = run("mise", resolveArgs);
		const executable = resolved.out.split("\n")[0]?.trim() ?? "";
		if (!resolved.ok || !isAbsolute(executable)) {
			const failure = resolved.ok
				? `${commandLine("mise", resolveArgs)}: expected an absolute executable path for ${tool}, got ${executable || "(empty)"}`
				: commandFailure(resolved, commandLine("mise", resolveArgs));
			return { ok: false, detail: `${failure}\n    ${MISE_TOOL_REMEDY}` };
		}
		binDirs.push(dirname(executable));
	}
	const pathDirs = [...new Set(binDirs)];
	if (pathDirs.length === 0) {
		return { ok: true };
	}
	env.PATH = [...pathDirs, ...(env.PATH ? [env.PATH] : [])].join(delimiter);
	if (env.GITHUB_ACTIONS === "true" && env.GITHUB_PATH) {
		appendFile(env.GITHUB_PATH, pathDirs.map((dir) => `${dir}\n`).join(""));
	}
	return { ok: true };
}

export function parseMiseToolNames(miseToml: string): string[] {
	const names: string[] = [];
	let inTools = false;
	for (const line of miseToml.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "[tools]") {
			inTools = true;
			continue;
		}
		if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
			inTools = false;
			continue;
		}
		if (!inTools || trimmed.startsWith("#")) continue;
		const name = trimmed.match(/^([a-zA-Z0-9_-]+)\s*=/)?.[1];
		if (name !== undefined) names.push(name);
	}
	return names;
}

export function lockedMiseToolVersion(
	lock: string,
	tool: string,
): string | undefined {
	const entry = lock.split(`[[tools.${tool}]]`)[1]?.split("\n[")[0];
	return entry?.match(/^version = "([^"]+)"/m)?.[1];
}

const MISE_TOOL_REMEDY = `Remedy: preflight installs missing tools with mise install --locked from the checkout's ${MISE_LOCK}; if the tool still fails, rebuild with bash ${CI_RUNNER_BUILD_SCRIPT}`;

export function probeMiseTool(
	tool: string,
	run: CommandRunner,
	root: string = process.cwd(),
): ContractCheck {
	const whichArgs = ["-c", `command -v ${tool} || true`];
	const which = run("sh", whichArgs);
	const path = which.out.split("\n")[0]?.trim() ?? "";
	if (!path) {
		return {
			ok: false,
			name: `mise-tool:${tool}`,
			detail: `${commandLine("sh", whichArgs)}: ${tool} not on PATH (not installed in runner image)\n    ${MISE_TOOL_REMEDY}`,
		};
	}
	const resolveArgs = ["--cd", root, "which", tool];
	const resolved = run("mise", resolveArgs);
	const executable = resolved.out.split("\n")[0]?.trim() ?? "";
	if (!resolved.ok || !isAbsolute(executable)) {
		const failure = resolved.ok
			? `${commandLine("mise", resolveArgs)}: expected an absolute executable path for ${tool}, got ${executable || "(empty)"}`
			: commandFailure(resolved, commandLine("mise", resolveArgs));
		return {
			ok: false,
			name: `mise-tool:${tool}`,
			detail: `${failure}\n    ${MISE_TOOL_REMEDY}`,
		};
	}
	const ver = run(executable, miseToolVersionArgs(tool));
	return {
		ok: ver.ok,
		name: `mise-tool:${tool}`,
		detail: ver.ok
			? (ver.out.split("\n")[0] ?? `${tool} reported success`)
			: `${commandFailure(ver, commandLine(executable, miseToolVersionArgs(tool)))}\n    ${MISE_TOOL_REMEDY}`,
	};
}

export type MiseToolSyncResult = {
	readonly ok: boolean;
	readonly installed: readonly string[];
	readonly elapsedMs: number;
	readonly detail: string;
};

export const MISE_TOOL_INSTALL_ATTEMPTS = 3;

export function syncMissingMiseTools(
	root: string,
	options: {
		readonly run?: CommandRunner;
		readonly now?: () => number;
		readonly env?: NodeJS.ProcessEnv;
		readonly appendFile?: (path: string, data: string) => void;
	} = {},
): MiseToolSyncResult {
	const run = options.run ?? spawnCommand;
	const now = options.now ?? Date.now;
	const env = options.env ?? process.env;
	const appendFile = options.appendFile ?? appendFileSync;
	const started = now();
	const finish = (
		ok: boolean,
		installed: readonly string[],
		detail: string,
	): MiseToolSyncResult => ({
		ok,
		installed,
		elapsedMs: now() - started,
		detail,
	});
	const trustArgs = ["--cd", root, "trust", "./mise.toml"];
	const trust = run("mise", trustArgs);
	if (!trust.ok) {
		return finish(
			false,
			[],
			`${commandFailure(trust, commandLine("mise", trustArgs))}\n    ${MISE_TOOL_REMEDY}`,
		);
	}
	const listArgs = [
		"--cd",
		root,
		"ls",
		"--current",
		"--missing",
		"--no-header",
	];
	const listing = run("mise", listArgs);
	if (!listing.ok) {
		return finish(
			false,
			[],
			`${commandFailure(listing, commandLine("mise", listArgs))}\n    ${MISE_TOOL_REMEDY}`,
		);
	}
	const configuredTools = jobMiseTools(
		parseMiseToolNames(readFileSync(join(root, MISE_TOML), "utf8")),
		env,
	);
	const configured = new Set(configuredTools);
	const missing = [
		...new Set(
			listing.out.split("\n").flatMap((line) => {
				const [name] = line.trim().split(/\s+/);
				return name && configured.has(name) ? [name] : [];
			}),
		),
	];
	let installCommand = "";
	if (missing.length > 0) {
		const installArgs = ["--cd", root, "install", "--locked", ...missing];
		installCommand = commandLine("mise", installArgs);
		let install = run("mise", installArgs);
		for (
			let attempt = 1;
			!install.ok && attempt < MISE_TOOL_INSTALL_ATTEMPTS;
			attempt++
		) {
			install = run("mise", installArgs);
		}
		if (!install.ok) {
			return finish(
				false,
				[],
				`${commandFailure(install, installCommand)}\n    ${MISE_TOOL_REMEDY}`,
			);
		}
	}
	// Export bin dirs only for tools PATH cannot already see: prepending
	// every tool's real bin dir would shadow shims and system installs on
	// healthy images, and a `mise which` failure for a visible tool would
	// fail preflight fleet-wide for no benefit.
	const invisibleTools = configuredTools.filter((tool) => {
		const which = run("sh", ["-c", `command -v ${tool} || true`]);
		return !(which.out.split("\n")[0]?.trim() ?? "");
	});
	const pathExport = exportMiseToolBinDirsToPath(
		root,
		invisibleTools,
		run,
		env,
		appendFile,
	);
	if (!pathExport.ok) {
		return finish(false, missing, pathExport.detail);
	}
	if (missing.length === 0) {
		return finish(
			true,
			[],
			configuredTools.length ===
				parseMiseToolNames(readFileSync(join(root, MISE_TOML), "utf8")).length
				? "all mise.toml tools are already installed"
				: `all of this job's tools are already installed (${configuredTools.join(", ")})`,
		);
	}
	return finish(
		true,
		missing,
		`installed ${missing.join(", ")} with ${installCommand}`,
	);
}

const SYSTEM_COMMANDS = {
	xz: "xz-utils",
	git: "git",
	curl: "curl",
	ps: "procps",
	docker: "docker.io",
	skopeo: "skopeo",
	tmux: "tmux",
} as const satisfies Record<string, string>;

const PINNED_BINARY_COMMANDS = new Set<string>(["sjq"]);

/** Minimum invocations the repo relies on beyond mise.toml (wasmtime tar extract, etc.). */
export const REQUIRED_COMMANDS = [
	"xz",
	"git",
	"curl",
	"ps",
	"docker",
	"sjq",
] as const;

export const IMAGE_CONTRACT_COMMANDS = ["skopeo", "tmux"] as const;

/**
 * Renders a page rather than asking for `--version`: the dynamic loader resolves
 * linked libraries for either, but only a render reaches the ones Chromium
 * opens at runtime. Live-only, so jobs on an image built before the browser was
 * baked in are not refused; the browser test names the missing path instead.
 */
function checkHeadlessShell(run: CommandRunner): ContractCheck {
	const shellRoot = `${PLAYWRIGHT_BROWSERS_PATH}/chromium_headless_shell-*`;
	const probe = run("sh", [
		"-c",
		`for exe in ${shellRoot}/chrome-headless-shell-linux64/chrome-headless-shell ${shellRoot}/chrome-linux/headless_shell; do if [ -x "$exe" ]; then exec "$exe" --no-sandbox --disable-gpu --dump-dom 'data:text/html,<p>${HEADLESS_SHELL_PROBE}</p>'; fi; done; echo "no headless shell under ${PLAYWRIGHT_BROWSERS_PATH}" >&2; exit 1`,
	]);
	const ok = probe.ok && probe.out.includes(HEADLESS_SHELL_PROBE);
	return {
		ok,
		name: "playwright:chromium-headless-shell",
		detail: ok
			? "headless shell renders"
			: `headless shell did not render (install it via ${CI_RUNNER_BASE_DOCKERFILE}, libraries via ${CI_RUNNER_SYSTEM_PACKAGES}): ${probe.out.split("\n").slice(-3).join(" | ")}`,
	};
}

/** `run` defaults to spawning each probe; tests that only need check names pass a stub. */
export function evaluateCiRunnerContract(
	root: string,
	options: {
		readonly live?: boolean;
		readonly run?: CommandRunner;
		readonly env?: NodeJS.ProcessEnv;
	} = {},
): ContractCheck[] {
	const live = options.live ?? process.env.HOBO_CI_RUNNER_CONTRACT === "live";
	const run = options.run ?? spawnCommand;
	const checks: ContractCheck[] = [];

	if (!existsSync(join(root, MISE_TOML))) {
		checks.push({
			ok: false,
			name: "mise.toml",
			detail: "missing repo-root mise.toml",
		});
		return checks;
	}
	if (!existsSync(join(root, MISE_LOCK))) {
		checks.push({
			ok: false,
			name: "mise.lock",
			detail: "missing repo-root mise.lock",
		});
		return checks;
	}

	const miseToml = readFileSync(join(root, MISE_TOML), "utf8");
	const configuredTools = parseMiseToolNames(miseToml);
	const jobTools = jobMiseTools(configuredTools, options.env ?? process.env);
	for (const tool of jobTools) {
		checks.push(probeMiseTool(tool, run, root));
	}

	const commands = live
		? [...REQUIRED_COMMANDS, ...IMAGE_CONTRACT_COMMANDS]
		: REQUIRED_COMMANDS;
	for (const cmd of commands) {
		const which = run("sh", ["-c", `command -v ${cmd}`]);
		const packageName =
			cmd in SYSTEM_COMMANDS
				? SYSTEM_COMMANDS[cmd as keyof typeof SYSTEM_COMMANDS]
				: undefined;
		checks.push({
			ok: which.ok,
			name: `system:${cmd}`,
			detail: which.ok
				? which.out
				: PINNED_BINARY_COMMANDS.has(cmd)
					? `missing ${cmd} (install via .github/actions/install-sjq or rebuild the runner base image)`
					: `missing ${cmd} (install ${packageName} via ${CI_RUNNER_SYSTEM_PACKAGES})`,
		});
	}

	if (live) checks.push(checkHeadlessShell(run));

	const cue = runMiseToolVersion(run, root, "cue");
	if (cue.ok && !cue.out.includes("0.18.0")) {
		checks.push({
			ok: false,
			name: "cue-version",
			detail: `expected cue 0.18.0, got: ${cue.out}`,
		});
	} else if (cue.ok) {
		checks.push({
			ok: true,
			name: "cue-version",
			detail: cue.out.split("\n")[0] ?? "",
		});
	}

	if (
		process.env.HOBO_CI_RUNNER === "1" ||
		process.env.HOBO_CI_RUNNER_BASE === "1"
	) {
		const runner = run("sh", [
			"-c",
			"test -x /opt/actions-runner/run.sh && echo ok",
		]);
		checks.push({
			ok: runner.ok,
			name: "actions-runner",
			detail: runner.ok
				? "/opt/actions-runner/run.sh"
				: "missing preinstalled Actions runner in base image",
		});
	}

	return checks;
}

export function formatContractFailure(checks: ContractCheck[]): string {
	const failed = checks.filter((c) => !c.ok);
	const lines = failed.map((c) => `  - ${c.name}: ${c.detail}`);
	return [
		"CI runner image contract failed. Jobs must not run without required tools.",
		"Rebuild on the box worker (native arch, no cross-build):",
		`  bash ${CI_RUNNER_BUILD_SCRIPT}`,
		"See packages/internal/ci/core/RUNNER-QUEUE.md",
		...lines,
	].join("\n");
}
