import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { expect } from "vitest";
import {
	assertBaseDockerfileDigestPinned,
	assertTurboLockSidecarsPresent,
	CI_RUNNER_BASE_DOCKERFILE,
	CI_RUNNER_BUILD_SCRIPT,
	CI_RUNNER_PLAYWRIGHT_CHROMIUM,
	CI_RUNNER_PLAYWRIGHT_INSTALL_SCRIPT,
	CI_RUNNER_PREFLIGHT_NODE_ARGS,
	CI_RUNNER_SYSTEM_PACKAGES,
	type CommandRunner,
	ciRunnerImageVersion,
	evaluateCiRunnerContract,
	IMAGE_CONTRACT_COMMANDS,
	JOB_SCOPED_MISE_TOOLS,
	JOB_TOOLS_ENV,
	jobMiseTools,
	lockedMiseToolVersion,
	MISE_LOCK,
	MISE_PYTHON_TOOL,
	MISE_PYTHON_VERSION,
	MISE_TOML,
	parseDockerHubDigestRef,
	parseMiseToolNames,
	playwrightHeadlessShellExecutables,
	probeMiseTool,
	REQUIRED_COMMANDS,
	spawnCommand,
	syncMissingMiseTools,
	unknownJobTools,
	verifyBaseImageDigestResolves,
} from "../lib/ci-runner-contract.mts";

const root = join(import.meta.dirname, "..", "..");
delete process.env[JOB_TOOLS_ENV];

// Check names do not depend on what the host has installed, so these cases
// skip the dozen sequential tool spawns a stalled runner box can stretch past
// the test timeout. The preflight case below still runs the real probes.
const present: CommandRunner = (cmd, args) => ({
	ok: true,
	out:
		cmd === "mise" && args.includes("which")
			? "/usr/bin/stub"
			: "/usr/bin/stub 0.14.0",
});

describe("ci-runner tool command diagnostics", () => {
	const probeWith = (result: ReturnType<typeof spawnCommand>) =>
		probeMiseTool("shellcheck", (cmd, args) =>
			cmd === "sh" || cmd === "mise" ? present(cmd, args) : result,
		);

	it("reports ENOENT, the attempted command, and the remedy", () => {
		const missing = `hobo-shellcheck-not-installed-${process.pid}`;
		const check = probeWith(spawnCommand(missing, ["--version"]));
		expect(check.ok).toBe(false);
		expect(check.name).toBe("mise-tool:shellcheck");
		expect(check.detail).toContain(`${missing} --version`);
		expect(check.detail).toContain("spawn error ENOENT");
		expect(check.detail).toContain("not installed in runner image");
		expect(check.detail).toContain("Remedy: preflight installs missing tools");
		expect(check.detail).toContain("mise install --locked");
	});

	it("reports a terminating signal instead of a null exit", () => {
		const check = probeWith(spawnCommand("sh", ["-c", "kill -TERM $$"]));
		expect(check.ok).toBe(false);
		expect(check.detail).toContain("sh -c 'kill -TERM $$'");
		expect(check.detail).toContain("terminated by signal SIGTERM");
		expect(check.detail).toContain("no exit status");
		expect(check.detail).not.toContain("exit null");
	});

	it("reports a non-zero exit and only the stderr tail", () => {
		const check = probeWith(
			spawnCommand("sh", [
				"-c",
				"printf 'first\\nsecond\\nthird\\nfourth\\n' >&2; exit 7",
			]),
		);
		expect(check.ok).toBe(false);
		expect(check.detail).toContain("exited 7");
		expect(check.detail).toContain("stderr tail: second | third | fourth");
		expect(check.detail).not.toContain("stderr tail: first");
	});

	it("verifies the absolute executable resolved by mise which", () => {
		const calls: { cmd: string; args: string[] }[] = [];
		const executable = "/opt/mise/installs/shellcheck/0.10.0/bin/shellcheck";
		const check = probeMiseTool(
			"shellcheck",
			(cmd, args) => {
				calls.push({ cmd, args });
				if (cmd === "sh") return { ok: true, out: "/usr/bin/shellcheck" };
				if (cmd === "mise") return { ok: true, out: executable };
				return { ok: true, out: "ShellCheck 0.10.0" };
			},
			root,
		);
		expect(check.ok).toBe(true);
		expect(calls).toEqual([
			{ cmd: "sh", args: ["-c", "command -v shellcheck || true"] },
			{ cmd: "mise", args: ["--cd", root, "which", "shellcheck"] },
			{ cmd: executable, args: ["--version"] },
		]);
	});
});

describe("ci-runner mise tool sync", () => {
	const miseWhichExecutable = (tool: string) =>
		`/opt/mise/installs/${tool}/0/bin/${tool}`;

	it("installs missing locked tools and exports their bin dirs to current and GitHub PATH", () => {
		const calls: { cmd: string; args: string[] }[] = [];
		const appended: { path: string; data: string }[] = [];
		const times = [100, 175];
		const executable = miseWhichExecutable("shellcheck");
		const binDir = dirname(executable);
		const env = {
			PATH: "/usr/bin",
			GITHUB_ACTIONS: "true",
			GITHUB_PATH: "/runner/github-path",
		};
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				calls.push({ cmd, args });
				if (cmd === "mise" && args.includes("which")) {
					const tool = args.at(-1)!;
					return { ok: true, out: miseWhichExecutable(tool) };
				}
				return {
					ok: true,
					out: args.includes("ls")
						? "shellcheck 0.10.0 (missing) /checkout/mise.toml 0.10.0\nnot-in-mise-toml 1 (missing)"
						: "",
				};
			},
			now: () => times.shift() ?? 175,
			env,
			appendFile: (path, data) => appended.push({ path, data }),
		});
		expect(result.ok).toBe(true);
		expect(result.installed).toEqual(["shellcheck"]);
		expect(result.elapsedMs).toBe(75);
		expect(result.detail).toContain("installed shellcheck");
		// Exactly one locked install, of the only missing configured tool.
		expect(calls.filter((call) => call.args.includes("install"))).toEqual([
			{
				cmd: "mise",
				args: ["--cd", root, "install", "--locked", "shellcheck"],
			},
		]);
		// The fake shell sees no tool on PATH, so every configured tool is
		// resolved with `mise which`, in mise.toml order, and their bin dirs
		// compose PATH exactly, in that order.
		const configuredTools = parseMiseToolNames(
			readFileSync(join(root, MISE_TOML), "utf8"),
		);
		expect(
			calls
				.filter((call) => call.cmd === "mise" && call.args.includes("which"))
				.map((call) => call.args.at(-1)),
		).toEqual(configuredTools);
		const expectedDirs = configuredTools.map((tool) =>
			dirname(miseWhichExecutable(tool)),
		);
		expect(env.PATH).toBe([...expectedDirs, "/usr/bin"].join(":"));
		expect(appended).toEqual([
			{
				path: "/runner/github-path",
				data: expectedDirs.map((dir) => `${dir}\n`).join(""),
			},
		]);
		expect(env.PATH).toContain(binDir);
	});

	it("installs only the tool whose mise.lock pin is ahead of the runner image (no fail-closed drift)", () => {
		// A PR bumped cue in mise.lock and merged before the fleet image was
		// rebuilt: mise reports the new pin missing; preflight must install just
		// that tool with --locked instead of failing Main workspace plan.
		const calls: { cmd: string; args: string[] }[] = [];
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				calls.push({ cmd, args });
				if (cmd === "mise" && args.includes("ls")) {
					return {
						ok: true,
						out: "cue 0.15.0 (missing) /checkout/mise.toml 0.15.0\n",
					};
				}
				if (cmd === "sh") return { ok: true, out: "/usr/bin/fake" };
				return { ok: true, out: "" };
			},
			env: { PATH: "/usr/bin" },
			appendFile: () => {},
		});
		expect(result.ok).toBe(true);
		expect(result.installed).toEqual(["cue"]);
		expect(calls.filter((call) => call.args.includes("install"))).toEqual([
			{ cmd: "mise", args: ["--cd", root, "install", "--locked", "cue"] },
		]);
	});

	it("retries a locked install that fails on the lockfile URL probe", () => {
		const installs: string[][] = [];
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				if (cmd === "mise" && args.includes("ls")) {
					return { ok: true, out: "nats-server 2.15.3 (missing)\n" };
				}
				if (cmd === "mise" && args.includes("install")) {
					installs.push(args);
					return installs.length < 2
						? { ok: false, out: "", failure: "lockfile entry locks url" }
						: { ok: true, out: "" };
				}
				if (cmd === "sh") return { ok: true, out: "/usr/bin/fake" };
				return { ok: true, out: "" };
			},
			env: { PATH: "/usr/bin" },
			appendFile: () => {},
		});
		expect(result.ok).toBe(true);
		expect(result.installed).toEqual(["nats-server"]);
		expect(installs).toHaveLength(2);
	});

	it("install failures do not duplicate command text from spawnCommand failures", () => {
		const installCommand = `mise --cd ${root} install --locked cue`;
		const failure = `${installCommand}: exited 1; stderr tail: checksum mismatch`;
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				if (cmd === "mise" && args.includes("ls")) {
					return { ok: true, out: "cue 0.15.0 (missing)\n" };
				}
				if (cmd === "mise" && args.includes("install")) {
					return { ok: false, out: "", command: installCommand, failure };
				}
				return { ok: true, out: "" };
			},
			env: { PATH: "/usr/bin" },
			appendFile: () => {},
		});
		expect(result.ok).toBe(false);
		expect(result.detail).toContain(failure);
		expect(result.detail.split(installCommand).length).toBe(2);
	});

	it("exports PATH-invisible configured tools when already installed (syft preflight)", () => {
		const env = {
			PATH: "/usr/bin",
			GITHUB_ACTIONS: "true",
			GITHUB_PATH: "/runner/github-path",
		};
		const appended: string[] = [];
		const syftBin = dirname(miseWhichExecutable("syft"));
		const installCalls: string[][] = [];
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				if (cmd === "mise" && args.includes("install")) {
					installCalls.push(args);
				}
				if (cmd === "mise" && args.includes("which")) {
					const tool = args.at(-1)!;
					return { ok: true, out: miseWhichExecutable(tool) };
				}
				return { ok: true, out: "" };
			},
			env,
			appendFile: (_path, data) => appended.push(data),
		});
		expect(result.ok).toBe(true);
		expect(result.installed).toEqual([]);
		expect(result.detail).toContain("already installed");
		expect(installCalls).toEqual([]);
		expect(env.PATH).toContain(syftBin);
		expect(appended.join("")).toContain(`${syftBin}\n`);
		const check = probeMiseTool(
			"syft",
			(cmd, _args) => {
				if (cmd === "sh") {
					return env.PATH?.includes(syftBin)
						? { ok: true, out: miseWhichExecutable("syft") }
						: { ok: true, out: "" };
				}
				if (cmd === "mise") {
					return { ok: true, out: miseWhichExecutable("syft") };
				}
				return { ok: true, out: "Application: syft" };
			},
			root,
		);
		expect(check.ok).toBe(true);
	});

	it("does not prepend or resolve tools PATH already sees", () => {
		const env = {
			PATH: "/usr/bin",
			GITHUB_ACTIONS: "true",
			GITHUB_PATH: "/runner/github-path",
		};
		const appended: string[] = [];
		const whichCalls: string[] = [];
		const syftBin = dirname(miseWhichExecutable("syft"));
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				if (cmd === "sh") {
					const tool = args[1]?.split(" ")[2] ?? "";
					return {
						ok: true,
						out: tool === "syft" ? "" : `/usr/bin/${tool}`,
					};
				}
				if (cmd === "mise" && args.includes("which")) {
					const tool = args.at(-1)!;
					whichCalls.push(tool);
					return { ok: true, out: miseWhichExecutable(tool) };
				}
				return { ok: true, out: "" };
			},
			env,
			appendFile: (_path, data) => appended.push(data),
		});
		expect(result.ok).toBe(true);
		expect(whichCalls).toEqual(["syft"]);
		expect(env.PATH).toBe(`${syftBin}:/usr/bin`);
		expect(appended).toEqual([`${syftBin}\n`]);
	});

	it("keeps resolver failure diagnostics when install succeeds without a usable binary", () => {
		const result = syncMissingMiseTools(root, {
			run: (_cmd, args) => {
				if (args.includes("which")) {
					return {
						ok: false,
						out: "no executable",
						failure:
							"mise which shellcheck: exited 1; stderr tail: no executable",
					};
				}
				return {
					ok: true,
					out: args.includes("ls") ? "shellcheck 0.10.0 (missing)" : "",
				};
			},
			env: {},
			appendFile: () => {
				throw new Error(
					"GITHUB_PATH must not be written after resolution fails",
				);
			},
		});
		expect(result.ok).toBe(false);
		expect(result.detail).toContain(
			"mise which shellcheck: exited 1; stderr tail: no executable",
		);
	});

	it("does not invoke the installer when no checkout tool is missing", () => {
		const calls: string[][] = [];
		const result = syncMissingMiseTools(root, {
			run: (_cmd, args) => {
				calls.push(args);
				if (args.includes("which")) {
					const tool = args.at(-1)!;
					return { ok: true, out: miseWhichExecutable(tool) };
				}
				return { ok: true, out: "" };
			},
		});
		expect(result.ok).toBe(true);
		expect(result.installed).toEqual([]);
		expect(calls.some((args) => args.includes("install"))).toBe(false);
	});
});

describe("ci-runner image contract (repo manifests)", () => {
	it("pins mise.toml and mise.lock at repo root", () => {
		expect(existsSync(join(root, MISE_TOML))).toBe(true);
		expect(existsSync(join(root, MISE_LOCK))).toBe(true);
		const toml = readFileSync(join(root, MISE_TOML), "utf8");
		expect(toml).toContain("[oci]");
		expect(toml).toContain('user = "1000:1000"');
		expect(toml).toContain("betterleaks");
		expect(toml).toContain("shellcheck");
		expect(toml).toContain('python = "3.12"');
		expect(toml).toContain("127.0.0.1:5000");
	});

	it("locks every toolchain entry on every supported platform", () => {
		const toml = readFileSync(join(root, MISE_TOML), "utf8");
		const lock = readFileSync(join(root, MISE_LOCK), "utf8");
		const toolsSection = toml.split("[tools]")[1]?.split("\n[")[0] ?? "";
		const tools = [...toolsSection.matchAll(/^([\w-]+)\s*=/gm)].map(
			(match) => match[1],
		);
		expect(tools).toEqual([
			"betterleaks",
			"cue",
			"nats-server",
			"node",
			"pnpm",
			"python",
			"shellcheck",
			"syft",
			"turbo",
		]);
		expect(
			lockedMiseToolVersion(lock, MISE_PYTHON_TOOL)?.startsWith(
				`${MISE_PYTHON_VERSION}.`,
			),
		).toBe(true);
		const platforms = [
			...new Set(
				[...lock.matchAll(/^\[tools\.[\w-]+\."platforms\.([^"]+)"\]$/gm)].map(
					(match) => match[1],
				),
			),
		];
		expect(platforms).toEqual([
			"linux-arm64",
			"linux-arm64-musl",
			"linux-x64",
			"linux-x64-musl",
			"macos-arm64",
			"macos-x64",
			"windows-x64",
		]);
		for (const tool of tools) {
			const toolEntry = lock.split(`[[tools.${tool}]]`)[1]?.split("\n[")[0];
			expect(toolEntry, `${tool} lock entry`).toBeDefined();
			if (toolEntry?.includes("aube =")) {
				expect(toolEntry).toContain('digest = "sha256:');
				continue;
			}
			for (const platform of platforms) {
				const entry = lock
					.split(`[tools.${tool}."platforms.${platform}"]`)[1]
					?.split("\n[")[0];
				expect(entry, `${tool} on ${platform}`).toContain("checksum = ");
				expect(entry, `${tool} on ${platform}`).toContain("url = ");
			}
		}
	});

	it("declares system packages, base Dockerfile, and oci build script", () => {
		expect(existsSync(join(root, CI_RUNNER_BASE_DOCKERFILE))).toBe(true);
		expect(existsSync(join(root, CI_RUNNER_SYSTEM_PACKAGES))).toBe(true);
		expect(existsSync(join(root, CI_RUNNER_BUILD_SCRIPT))).toBe(true);
		const pkgList = readFileSync(join(root, CI_RUNNER_SYSTEM_PACKAGES), "utf8");
		for (const cmd of REQUIRED_COMMANDS) {
			if (cmd === "ps") expect(pkgList).toMatch(/procps/);
			if (cmd === "xz") expect(pkgList).toMatch(/xz-utils/);
			if (cmd === "docker") expect(pkgList).toMatch(/docker\.io/);
		}
		const packages = new Set(
			pkgList
				.split("\n")
				.map((line) => line.replace(/#.*/, "").trim())
				.filter(Boolean),
		);
		for (const cmd of IMAGE_CONTRACT_COMMANDS) {
			expect(packages.has(cmd), `${cmd} in system-packages.txt`).toBe(true);
		}
	});

	it("installs every tool from mise.lock in both runner image build paths", () => {
		const build = readFileSync(join(root, CI_RUNNER_BUILD_SCRIPT), "utf8");
		expect(build).toContain("mise install --locked\n");
		expect(build).toContain("mise --locked oci build --no-mise ");
		expect(build).toContain(
			'install -m 0755 "$(readlink -f "$(command -v mise)")" "${staged_mise}"',
		);
		expect(readFileSync(join(root, CI_RUNNER_BASE_DOCKERFILE), "utf8")).toMatch(
			/^COPY base\/mise \/usr\/local\/bin\/mise$/mu,
		);
		// The image's baked pins come from whichever commit built it last; the
		// build must read this checkout's. Set before the first mise call.
		const ignore = build.indexOf(
			'export MISE_IGNORED_CONFIG_PATHS="/etc/mise/config.toml',
		);
		expect(ignore).toBeGreaterThan(-1);
		expect(ignore).toBeLessThan(build.indexOf("mise trust ./mise.toml"));
		expect(build).toContain("scripts/ci/runner-preflight.mts");
		expect(build).toContain("HOBO_CI_RUNNER_CONTRACT=live");
		const fallback = readFileSync(
			join(
				root,
				"packages/providers/ci/gh-actions/deploy/ci-runner/Dockerfile.monolithic",
			),
			"utf8",
		);
		expect(fallback).toContain("mise install --locked");
		const lock = readFileSync(join(root, MISE_LOCK), "utf8");
		const lockedTools = [...lock.matchAll(/^\[\[tools\.([\w-]+)\]\]$/gm)].map(
			(match) => match[1],
		);
		expect(lockedTools).toContain("shellcheck");
		for (const tool of lockedTools) {
			const versionArgs =
				tool === "cue" || tool === "betterleaks" || tool === "syft"
					? "version"
					: "--version";
			expect(fallback, `${tool} in monolithic image`).toContain(
				`mise exec -- ${tool} ${versionArgs}`,
			);
		}
	});

	it("uses mise-pinned Python in state-machine verification", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/hobo-ci.yml"),
			"utf8",
		);
		expect(workflow).not.toContain("actions/setup-python@");
		expect(workflow).toContain("tools: ${{ matrix.bucket.tools }}");
		const lane = JSON.parse(
			readFileSync(
				join(root, "scripts/ci/lanes/state-machine-verification.json"),
				"utf8",
			),
		);
		expect(lane.needs.python).toBe(true);
		const script = readFileSync(
			join(root, "scripts/ci/lanes/state-machine-verification.sh"),
			"utf8",
		);
		expect(script).not.toContain("setup-python");
		expect(script).toContain(`mise which ${MISE_PYTHON_TOOL}`);
		expect(script).toContain("python3 --version");
		expect(script.indexOf("python3 --version")).toBeLessThan(
			script.indexOf("verify:state-machines"),
		);
	});

	it("asserts the locked Python image contract in preflight", () => {
		const pythonVersion: CommandRunner = (cmd, args) => {
			if (cmd === "mise" && args.includes("which"))
				return { ok: true, out: "/usr/bin/stub" };
			if (cmd === "mise" && args[0] === "exec" && args[2] === MISE_PYTHON_TOOL)
				return { ok: true, out: `Python ${MISE_PYTHON_VERSION}.16` };
			return { ok: true, out: "stub 0.14.0" };
		};
		const checks = evaluateCiRunnerContract(root, { run: pythonVersion });
		expect(checks.find((c) => c.name === "python-version")).toMatchObject({
			ok: true,
		});
		expect(
			checks.find((c) => c.name === `mise.lock:${MISE_PYTHON_TOOL}`),
		).toBeUndefined();

		const dir = mkdtempSync(join(tmpdir(), "ci-runner-python-lock-"));
		try {
			const lock = readFileSync(join(root, MISE_LOCK), "utf8");
			const version = lockedMiseToolVersion(lock, MISE_PYTHON_TOOL);
			expect(version).toBeDefined();
			writeFileSync(join(dir, MISE_TOML), readFileSync(join(root, MISE_TOML)));
			writeFileSync(
				join(dir, MISE_LOCK),
				lock.replace(`version = "${version}"`, 'version = "3.11.9"'),
			);
			const drifted = evaluateCiRunnerContract(dir, { run: present });
			expect(
				drifted.find((c) => c.name === `mise.lock:${MISE_PYTHON_TOOL}`),
			).toMatchObject({ ok: false });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("checks the image-build commands only inside a built candidate", () => {
		const names = (live: boolean) =>
			new Set(
				evaluateCiRunnerContract(root, { live, run: present }).map(
					(c) => c.name,
				),
			);
		for (const cmd of IMAGE_CONTRACT_COMMANDS) {
			expect(names(true).has(`system:${cmd}`)).toBe(true);
			expect(names(false).has(`system:${cmd}`)).toBe(false);
		}
	});

	it("resolves every mise tool from the repo root and probes cue through mise exec", () => {
		const calls: {
			cmd: string;
			args: string[];
			cwd: string | undefined;
		}[] = [];
		const run: CommandRunner = (cmd, args, options) => {
			calls.push({ cmd, args, cwd: options?.cwd });
			return {
				ok: true,
				out:
					cmd === "mise" && args.includes("which")
						? "/usr/bin/stub"
						: "stub 0.14.0",
			};
		};
		evaluateCiRunnerContract(root, { run });
		const tools = [
			"betterleaks",
			"cue",
			"nats-server",
			"node",
			"pnpm",
			"python",
			"shellcheck",
			"syft",
			"turbo",
		];
		const resolveCalls = calls.filter(
			(call) => call.cmd === "mise" && call.args[2] === "which",
		);
		expect(resolveCalls.map((call) => call.args[3])).toEqual(tools);
		for (const call of resolveCalls) {
			expect(call.args).toEqual(["--cd", root, "which", call.args[3]!]);
		}
		expect(
			calls.filter((call) => call.cmd === "mise" && call.args[0] === "exec"),
		).toEqual([
			{
				cmd: "mise",
				args: ["exec", "--", "python", "--version"],
				cwd: root,
			},
			{
				cmd: "mise",
				args: ["exec", "--", "cue", "version"],
				cwd: root,
			},
		]);
		expect(calls.some((call) => tools.includes(call.cmd))).toBe(false);
	});

	it("verifies shellcheck through mise exec before building the OCI image", () => {
		const build = readFileSync(join(root, CI_RUNNER_BUILD_SCRIPT), "utf8");
		expect(build).toContain(
			"mise install --locked\nmise exec -- python --version\nmise exec -- shellcheck --version\n",
		);
	});

	it("bakes in the headless shell revision the installed Playwright resolves", () => {
		const require = createRequire(join(root, "package.json"));
		const playwrightCore = createRequire(require.resolve("playwright")).resolve(
			"playwright-core/package.json",
		);
		const manifest: {
			browsers: { name: string; revision: string; browserVersion: string }[];
		} = JSON.parse(
			readFileSync(join(dirname(playwrightCore), "browsers.json"), "utf8"),
		);
		const shell = manifest.browsers.find(
			(b) => b.name === "chromium-headless-shell",
		);
		expect(shell?.revision).toBe(CI_RUNNER_PLAYWRIGHT_CHROMIUM.revision);
		expect(shell?.browserVersion).toBe(
			CI_RUNNER_PLAYWRIGHT_CHROMIUM.browserVersion,
		);

		const dockerfile = readFileSync(
			join(root, CI_RUNNER_BASE_DOCKERFILE),
			"utf8",
		);
		const pins = CI_RUNNER_PLAYWRIGHT_CHROMIUM;
		expect(dockerfile).toContain(
			`ARG PLAYWRIGHT_CHROMIUM_REVISION=${pins.revision}\n`,
		);
		expect(dockerfile).toContain(
			`ARG PLAYWRIGHT_CHROMIUM_VERSION=${pins.browserVersion}\n`,
		);
		expect(dockerfile).toContain(
			`ARG PLAYWRIGHT_HEADLESS_SHELL_SHA256_X64=${pins.sha256.amd64}\n`,
		);
		expect(dockerfile).toContain(
			`ARG PLAYWRIGHT_HEADLESS_SHELL_SHA256_ARM64=${pins.sha256.arm64}\n`,
		);
		expect(dockerfile).toContain(
			`ENV PLAYWRIGHT_BROWSERS_PATH=${pins.browsersPath}\n`,
		);
		expect(dockerfile).toContain("install-playwright-headless-shell.sh");
		expect(dockerfile).not.toContain("--retry-all-errors");

		const packages = readFileSync(join(root, CI_RUNNER_SYSTEM_PACKAGES), "utf8")
			.split("\n")
			.map((line) => line.replace(/#.*/, "").trim());
		for (const pkg of ["unzip", "libnss3", "libgbm1", "libasound2"]) {
			expect(packages, `${pkg} in system-packages.txt`).toContain(pkg);
		}
	});

	it("probes the headless shell by rendering, only inside a built candidate", () => {
		const probe =
			(out: string): CommandRunner =>
			(cmd, args) =>
				cmd === "sh" && args[1]?.includes("--dump-dom")
					? { ok: true, out }
					: { ok: true, out: "/usr/bin/stub 0.14.0" };
		const shellCheck = (live: boolean, out: string) =>
			evaluateCiRunnerContract(root, { live, run: probe(out) }).find(
				(c) => c.name === "playwright:chromium-headless-shell",
			);
		expect(shellCheck(false, "")).toBeUndefined();
		expect(
			shellCheck(
				true,
				"<html><body><p>hobo-headless-shell-ok</p></body></html>",
			)?.ok,
		).toBe(true);
		expect(shellCheck(true, "error while loading shared libraries")?.ok).toBe(
			false,
		);
		const [x64, arm64] = playwrightHeadlessShellExecutables("/b");
		expect(x64).toBe(
			"/b/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell",
		);
		expect(arm64).toBe(
			"/b/chromium_headless_shell-1234/chrome-linux/headless_shell",
		);
	});

	it("pins a resolvable debian:bookworm-slim digest in the base Dockerfile", async () => {
		expect(() => assertBaseDockerfileDigestPinned(root)).not.toThrow();
		if (process.env.HOBO_CI_VERIFY_BASE_DIGEST === "1") {
			const check = await verifyBaseImageDigestResolves();
			expect(check.ok, check.detail).toBe(true);
		}
	});

	it("commits turbo lock sidecars referenced by mise.lock", () => {
		expect(() => assertTurboLockSidecarsPresent(root)).not.toThrow();
	});

	it("derives a stable image version tag from lock + base inputs", () => {
		const v = ciRunnerImageVersion(root);
		expect(v).toMatch(/^v[0-9a-f]{12}$/);
	});

	it("pulls a published runner image only after a successful GHCR login", () => {
		const script = readFileSync(join(root, CI_RUNNER_BUILD_SCRIPT), "utf8");
		const start = script.indexOf('if [[ -n "${GHCR_TOKEN:-}" ]]; then');
		const end = script.indexOf("# Registry API", start);
		expect(start).toBeGreaterThanOrEqual(0);
		expect(end).toBeGreaterThan(start);
		const ghcr = script.slice(start, end);
		expect(ghcr).toContain(
			'if printf \'%s\' "${GHCR_TOKEN}" | docker login ghcr.io -u "${GITHUB_ACTOR:-github-actions}" --password-stdin; then\n    ghcr_ready=1\n    if docker pull "${published}"; then',
		);
		expect(ghcr).toContain('echo "GHCR login failed; building natively" >&2');
		expect(ghcr).toContain(
			'echo "GHCR_TOKEN is unavailable; skipping published runner image pull"',
		);
	});

	it("reuses base layers from main's registry cache and writes it from main only", () => {
		const script = readFileSync(join(root, CI_RUNNER_BUILD_SCRIPT), "utf8");
		expect(script).toContain(
			'base_cache="ghcr.io/${repository}/${base_image}:buildcache"',
		);
		const build = script.slice(
			script.indexOf("cache_args=()"),
			script.indexOf("start_registry() {"),
		);
		expect(build).toContain(
			'if [[ "${ghcr_ready}" = 1 ]]; then\n  cache_args=(--cache-from "${base_cache}")\nfi',
		);
		expect(build).toContain("--build-arg BUILDKIT_INLINE_CACHE=1");
		expect(build).toContain(
			'if [[ "${ghcr_ready}" = 1 && "${GITHUB_EVENT_NAME:-}" = push && "${GITHUB_REF:-}" = refs/heads/main ]]; then',
		);
		expect(build).toContain('docker push "${base_cache}" ||');
		expect(script.indexOf("ghcr_ready=1")).toBeLessThan(
			script.indexOf("cache_args=()"),
		);
	});

	it("moves the image version when any build input changes, build.sh included", () => {
		const inputs = [
			MISE_LOCK,
			MISE_TOML,
			CI_RUNNER_SYSTEM_PACKAGES,
			CI_RUNNER_BASE_DOCKERFILE,
			CI_RUNNER_PLAYWRIGHT_INSTALL_SCRIPT,
			CI_RUNNER_BUILD_SCRIPT,
		];
		const copy = mkdtempSync(join(tmpdir(), "ci-runner-version-"));
		try {
			for (const rel of inputs) {
				mkdirSync(dirname(join(copy, rel)), { recursive: true });
				copyFileSync(join(root, rel), join(copy, rel));
			}
			const base = ciRunnerImageVersion(copy);
			expect(base).toBe(ciRunnerImageVersion(root));
			for (const rel of inputs) {
				const original = readFileSync(join(copy, rel));
				appendFileSync(join(copy, rel), "\n");
				expect(ciRunnerImageVersion(copy), rel).not.toBe(base);
				writeFileSync(join(copy, rel), original);
			}
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});

	it("evaluates live toolchain contract when running inside the runner image", () => {
		if (process.env.HOBO_CI_RUNNER_CONTRACT !== "live") {
			return;
		}
		const checks = evaluateCiRunnerContract(root);
		const failed = checks.filter((c) => !c.ok);
		expect(failed, failed.map((f) => f.detail).join("; ")).toEqual([]);
	});
});

describe("ci-runner image contract (host smoke)", () => {
	it("documents required commands in system manifest", () => {
		const checks = evaluateCiRunnerContract(root, { run: present });
		const names = new Set(checks.map((c) => c.name));
		for (const cmd of REQUIRED_COMMANDS) {
			expect(names.has(`system:${cmd}`)).toBe(true);
		}
	});

	it("installs shell-lint dependencies without submodule lifecycle scripts", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/hobo-ci.yml"),
			"utf8",
		);
		const install = workflow.indexOf(
			"run: node --experimental-strip-types --no-warnings scripts/ci/pnpm-install.mts --frozen-lockfile --ignore-scripts --config.confirmModulesPurge=false",
		);
		expect(install).toBeGreaterThan(-1);
		expect(
			workflow.indexOf("pnpm run lint:shell:changed", install),
		).toBeGreaterThan(install);
	});

	it("preflight composite action does not depend on tsx", () => {
		const action = readFileSync(
			join(root, ".github/actions/ci-runner-preflight/action.yml"),
			"utf8",
		);
		expect(action).toContain("install-toolchain:");
		expect(action).toMatch(/if: inputs\.install-toolchain == 'true'/);
		expect(action).not.toContain("HOBO_CI_PREFLIGHT_SKIP_MISE_INSTALL");
		expect(action).toContain(
			"node --no-warnings scripts/ci/runner-preflight.mts",
		);
		expect(action).toContain(
			"node --experimental-strip-types scripts/ci/memory-env.mts",
		);
		expect(action).not.toContain("tsx");
	});

	it("preflight runs with Node native TS only (no node_modules / tsx)", () => {
		const result = spawnSync(process.execPath, CI_RUNNER_PREFLIGHT_NODE_ARGS, {
			cwd: root,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				USER: process.env.USER ?? "",
				LANG: process.env.LANG ?? "C.UTF-8",
				...Object.fromEntries(
					[
						"MISE_DATA_DIR",
						"MISE_CACHE_DIR",
						"XDG_CONFIG_HOME",
						"XDG_DATA_HOME",
						"XDG_CACHE_HOME",
					].flatMap((key) =>
						process.env[key] === undefined ? [] : [[key, process.env[key]]],
					),
				),
			},
			encoding: "utf8",
		});
		const combined = `${result.stdout}\n${result.stderr}`;
		expect(combined).not.toMatch(/ERR_MODULE_NOT_FOUND.*['"]tsx['"]/);
		expect(combined).not.toContain("--import tsx");
	});

	it("image version script runs without tsx", () => {
		const result = spawnSync(
			process.execPath,
			["--no-warnings", "scripts/ci/runner-image-version.mts"],
			{
				cwd: root,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: process.env.HOME ?? "",
					USER: process.env.USER ?? "",
					LANG: process.env.LANG ?? "C.UTF-8",
				},
				encoding: "utf8",
			},
		);
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toMatch(/^v[0-9a-f]{12}$/);
		expect(`${result.stdout}${result.stderr}`).not.toContain("tsx");
	});
});

describe("ci-runner base digest check (registry API)", () => {
	const digest = `sha256:${"a".repeat(64)}`;
	const ref = `debian:bookworm-slim@${digest}`;
	const registry = (served: string | null, status = 200) => {
		const calls: { url: string; init: RequestInit | undefined }[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.startsWith("https://auth.docker.io/"))
				return new Response(JSON.stringify({ token: "synthetic-token" }));
			const headers = new Headers();
			if (served) headers.set("docker-content-digest", served);
			return new Response(null, { status, headers });
		};
		return { calls, fetchImpl };
	};

	it("maps official images to library/ and keeps the digest", () => {
		expect(parseDockerHubDigestRef(ref)).toEqual({
			repository: "library/debian",
			digest,
		});
		expect(parseDockerHubDigestRef(`org/img@${digest}`).repository).toBe(
			"org/img",
		);
		expect(() => parseDockerHubDigestRef("debian:bookworm-slim")).toThrow();
	});

	it("accepts an OCI index and passes when the registry serves the pinned digest", async () => {
		const { calls, fetchImpl } = registry(digest);
		const check = await verifyBaseImageDigestResolves(ref, fetchImpl);
		expect(check.ok, check.detail).toBe(true);
		const manifest = calls[1];
		expect(manifest?.url).toBe(
			`https://registry-1.docker.io/v2/library/debian/manifests/${digest}`,
		);
		const headers = new Headers(manifest?.init?.headers);
		expect(headers.get("accept")).toContain(
			"application/vnd.oci.image.index.v1+json",
		);
		expect(headers.get("authorization")).toBe("Bearer synthetic-token");
	});

	it("fails when the registry serves another digest or no manifest", async () => {
		const other = await verifyBaseImageDigestResolves(
			ref,
			registry(`sha256:${"b".repeat(64)}`).fetchImpl,
		);
		expect(other.ok).toBe(false);
		expect(other.detail).toContain("expected");
		const missing = await verifyBaseImageDigestResolves(
			ref,
			registry(null, 404).fetchImpl,
		);
		expect(missing.ok).toBe(false);
		expect(missing.detail).toContain("404");
	});
});

describe("ci-runner job-scoped mise tools", () => {
	const configured = parseMiseToolNames(
		readFileSync(join(root, MISE_TOML), "utf8"),
	);
	const core = configured.filter(
		(tool) => !JOB_SCOPED_MISE_TOOLS.includes(tool),
	);

	it("keeps every tool when the job names none or asks for all", () => {
		expect(jobMiseTools(configured, {})).toEqual(configured);
		expect(jobMiseTools(configured, { [JOB_TOOLS_ENV]: "all" })).toEqual(
			configured,
		);
	});

	it("drops the job-scoped tools a job does not name", () => {
		expect(jobMiseTools(configured, { [JOB_TOOLS_ENV]: "" })).toEqual(core);
		expect(
			jobMiseTools(configured, { [JOB_TOOLS_ENV]: "python" }).filter((tool) =>
				JOB_SCOPED_MISE_TOOLS.includes(tool),
			),
		).toEqual([MISE_PYTHON_TOOL]);
		expect(
			jobMiseTools(configured, { [JOB_TOOLS_ENV]: "betterleaks, syft" }),
		).toEqual(configured.filter((tool) => tool !== MISE_PYTHON_TOOL));
	});

	it("names requested tools that are not job-scoped", () => {
		expect(unknownJobTools({ [JOB_TOOLS_ENV]: "python node bogus" })).toEqual([
			"node",
			"bogus",
		]);
		expect(unknownJobTools({ [JOB_TOOLS_ENV]: "all" })).toEqual([]);
		expect(unknownJobTools({})).toEqual([]);
	});

	it("installs and exports only the job's tools", () => {
		const calls: string[][] = [];
		const result = syncMissingMiseTools(root, {
			run: (cmd, args) => {
				calls.push([cmd, ...args]);
				if (cmd === "mise" && args.includes("ls")) {
					return {
						ok: true,
						out: "python 3.12.16 (missing)\nsyft 1.56.0 (missing)\ncue 0.14.0 (missing)\n",
					};
				}
				if (cmd === "mise" && args.includes("which")) {
					return { ok: true, out: `/opt/mise/${args.at(-1)}/bin/x` };
				}
				return { ok: true, out: "" };
			},
			env: { PATH: "/usr/bin", [JOB_TOOLS_ENV]: "" },
			appendFile: () => {},
		});
		expect(result.ok).toBe(true);
		expect(result.installed).toEqual(["cue"]);
		expect(calls.filter((call) => call.includes("install"))).toEqual([
			["mise", "--cd", root, "install", "--locked", "cue"],
		]);
		expect(
			calls.filter((call) => call.includes("which")).map((call) => call.at(-1)),
		).toEqual(core);
	});

	it("probes only the job's tools and skips the Python runtime unless named", () => {
		const probed = (env: NodeJS.ProcessEnv) => {
			const calls: string[][] = [];
			const checks = evaluateCiRunnerContract(root, {
				env,
				run: (cmd, args) => {
					calls.push([cmd, ...args]);
					if (
						cmd === "mise" &&
						args[0] === "exec" &&
						args[2] === MISE_PYTHON_TOOL
					)
						return { ok: true, out: `Python ${MISE_PYTHON_VERSION}.16` };
					return present(cmd, args);
				},
			});
			return { checks, calls };
		};
		const scoped = probed({ [JOB_TOOLS_ENV]: "" });
		const toolChecks = scoped.checks
			.filter((check) => check.name.startsWith("mise-tool:"))
			.map((check) => check.name.slice("mise-tool:".length));
		expect(toolChecks).toEqual(core);
		expect(
			scoped.checks.find((check) => check.name === "python-version"),
		).toMatchObject({
			ok: true,
			detail: expect.stringContaining(JOB_TOOLS_ENV),
		});
		expect(scoped.calls.some((call) => call.includes(MISE_PYTHON_TOOL))).toBe(
			false,
		);

		const python = probed({ [JOB_TOOLS_ENV]: "python" });
		expect(
			python.checks.find((check) => check.name === "python-version"),
		).toMatchObject({ ok: true, detail: `Python ${MISE_PYTHON_VERSION}.16` });
	});
});
