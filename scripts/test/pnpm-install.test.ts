import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	type InstallSpawner,
	installWithPluginTools,
	latestProgress,
	parseInstallTimeoutSeconds,
	runPnpmInstall,
	withFleetPnpmStore,
} from "../ci/pnpm-install.mts";

class FakeInstallProcess extends EventEmitter {
	readonly pid: number;
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();

	constructor(pid: number) {
		super();
		this.pid = pid;
	}

	finish(code: number | null, output = ""): void {
		if (output) this.stderr.write(output);
		this.emit("close", code, code === null ? "SIGKILL" : null);
	}
}

function createHarness(timeoutSeconds = "1") {
	let nowMs = 0;
	const tasks: {
		callback: () => void;
		delayMs: number;
		cancelled: boolean;
	}[] = [];
	const children: FakeInstallProcess[] = [];
	const calls: {
		command: string;
		args: readonly string[];
		detached?: boolean;
	}[] = [];
	const signals: { pid: number; signal: NodeJS.Signals }[] = [];
	const traces: string[] = [];
	const output: string[] = [];
	const envs: NodeJS.ProcessEnv[] = [];
	const spawn: InstallSpawner = (command, args, options) => {
		calls.push({ command, args, detached: options.detached });
		envs.push(options.env);
		const child = new FakeInstallProcess(1000 + children.length);
		children.push(child);
		return child;
	};
	const options = {
		env: { HOBO_PNPM_INSTALL_TIMEOUT_S: timeoutSeconds },
		spawn,
		now: () => nowMs,
		schedule(callback: () => void, delayMs: number) {
			const task = { callback, delayMs, cancelled: false };
			tasks.push(task);
			return () => {
				task.cancelled = true;
			};
		},
		killProcessGroup(pid: number, signal: NodeJS.Signals) {
			signals.push({ pid, signal });
		},
		writeOutput(_stream: "stdout" | "stderr", text: string) {
			output.push(text);
		},
		log(line: string) {
			traces.push(line);
		},
	};

	return {
		children,
		envs,
		pendingDelays: () =>
			tasks.filter((task) => !task.cancelled).map((task) => task.delayMs),
		calls,
		signals,
		traces,
		output,
		options,
		runNext() {
			while (tasks.length > 0) {
				const task = tasks.shift();
				if (!task) break;
				if (task.cancelled) continue;
				nowMs += task.delayMs;
				task.callback();
				return;
			}
			throw new Error("no scheduled task");
		},
	};
}

async function flushAttempts(): Promise<void> {
	for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

describe("bounded pnpm install", () => {
	it("keeps frozen installs and workspace preparation across worker counts and retries", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 128 }),
				fc.boolean(),
				fc.boolean(),
				async (parallelism, scoped, preferOffline) => {
					const harness = createHarness();
					const args = ["--frozen-lockfile"];
					if (preferOffline) args.push("--prefer-offline");
					const result = runPnpmInstall(args, {
						...harness.options,
						parallelism,
						env: { HOBO_CI_PLUGIN_DEPENDENCIES_ONLY: String(scoped) },
					});
					harness.children[0]?.finish(1);
					await flushAttempts();
					harness.children[1]?.finish(0);
					assert.equal(await result, 0);
					assert.equal(harness.calls.length, 2);
					for (const { args: install } of harness.calls) {
						assert.ok(install.includes("--frozen-lockfile"));
						assert.ok(!install.includes("--ignore-scripts"));
						assert.equal(
							install.includes("--config.ignore-dep-scripts=true"),
							scoped,
						);
					}
					assert.equal(
						harness.calls[1]?.args.filter((arg) => arg === "--prefer-offline")
							.length,
						1,
					);
					assert.equal(
						harness.envs[0]?.PNPM_MAX_WORKERS,
						scoped ? String(Math.min(8, parallelism * 2)) : undefined,
					);
				},
			),
			{ numRuns: 40, seed: 3794 },
		);
	});
	it("keeps workspace preparation and skips dependency hooks for a scoped install", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(["--frozen-lockfile"], {
			...harness.options,
			env: { HOBO_CI_PLUGIN_DEPENDENCIES_ONLY: "true" },
			parallelism: 4,
		});
		assert.deepEqual(harness.calls[0]?.args, [
			"install",
			"--frozen-lockfile",
			"--config.ignore-dep-scripts=true",
			"--config.prefer-symlinked-executables=true",
			"--network-concurrency=32",
			"--child-concurrency=8",
		]);
		assert.equal(harness.envs[0]?.PNPM_MAX_WORKERS, "8");
		harness.children[0]?.finish(0);
		assert.equal(await result, 0);
	});

	it("runs dependency hooks for a filtered verification install", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(
			["--frozen-lockfile", "--filter", "./tools/schema-tools"],
			{
				...harness.options,
				env: { HOBO_CI_SCOPE_INSTALL: "true" },
				parallelism: 4,
			},
		);
		assert.deepEqual(harness.calls[0]?.args, [
			"install",
			"--frozen-lockfile",
			"--filter",
			"./tools/schema-tools",
			"--network-concurrency=32",
			"--child-concurrency=8",
		]);
		assert.equal(harness.envs[0]?.PNPM_MAX_WORKERS, "8");
		harness.children[0]?.finish(0);
		assert.equal(await result, 0);
	});

	it("succeeds on the first attempt without adding flags", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(["--frozen-lockfile"], harness.options);
		assert.equal(harness.calls.length, 1);
		assert.deepEqual(harness.calls[0], {
			command: "pnpm",
			args: ["install", "--frozen-lockfile"],
			detached: true,
		});
		harness.children[0]?.finish(0);
		assert.equal(await result, 0);
		assert.equal(harness.calls.length, 1);
		assert.deepEqual(JSON.parse(harness.traces[0] ?? ""), {
			attempt: 1,
			args: ["install", "--frozen-lockfile"],
			outcome: "success",
			durationMs: 0,
		});
	});

	it("kills a timed-out process group and retries once with prefer-offline", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(["--frozen-lockfile"], harness.options);
		harness.runNext();
		assert.deepEqual(harness.signals, [{ pid: 1000, signal: "SIGTERM" }]);
		harness.runNext();
		assert.deepEqual(harness.signals, [
			{ pid: 1000, signal: "SIGTERM" },
			{ pid: 1000, signal: "SIGKILL" },
		]);
		harness.children[0]?.finish(null);
		await flushAttempts();
		assert.equal(harness.calls.length, 2);
		assert.deepEqual(harness.calls[1]?.args, [
			"install",
			"--frozen-lockfile",
			"--prefer-offline",
		]);
		harness.children[1]?.finish(0);
		assert.equal(await result, 0);
		assert.equal(JSON.parse(harness.traces[0] ?? "").outcome, "timeout");
		assert.equal(JSON.parse(harness.traces[1] ?? "").outcome, "success");
	});

	it("keeps an install alive while pnpm reports progress and kills it only once it stalls", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(["--frozen-lockfile"], harness.options);
		const child = harness.children[0];
		child?.stdout.write(
			"Progress: resolved 818, reused 0, downloaded 1, added 0\n",
		);
		await flushAttempts();
		child?.stdout.write(
			"Progress: resolved 818, reused 0, downloaded 2, added 0\n",
		);
		await flushAttempts();
		assert.deepEqual(harness.pendingDelays(), [1_000]);
		child?.stdout.write(
			"Progress: resolved 818, reused 0, downloaded 2, added 0\n",
		);
		await flushAttempts();
		assert.deepEqual(harness.signals, []);
		harness.runNext();
		assert.deepEqual(harness.signals, [{ pid: 1000, signal: "SIGTERM" }]);
		child?.finish(null);
		await flushAttempts();
		harness.children[1]?.finish(0);
		assert.equal(await result, 0);
		assert.equal(JSON.parse(harness.traces[0] ?? "").outcome, "timeout");
	});

	it("reports actual package reuse on a full verification install across split chunks", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(["--frozen-lockfile"], {
			...harness.options,
			env: { HOBO_CI_SCOPE_INSTALL: "true" },
			parallelism: 4,
		});
		assert.deepEqual(harness.calls[0]?.args, [
			"install",
			"--frozen-lockfile",
			"--network-concurrency=32",
			"--child-concurrency=8",
		]);
		harness.children[0]?.stdout.write("Progress: resolved 10, reused ");
		harness.children[0]?.finish(0, "0, downloaded 10, added 10, done");
		assert.equal(await result, 0);
		const { reused, downloaded, added } = JSON.parse(harness.traces[0] ?? "");
		assert.deepEqual([reused, downloaded, added], [0, 10, 10]);
	});

	it("reads the last pnpm progress counters in a chunk", () => {
		assert.equal(
			latestProgress(
				"Progress: resolved 1, reused 0, downloaded 0, added 0\nProgress: resolved 818, reused 406, downloaded 410, added 219\n",
			),
			"818,406,410,219",
		);
		assert.equal(
			latestProgress(" WARN  Tarball download average speed"),
			undefined,
		);
	});

	it("installs into the node-shared fleet store when the runner names a writable one", async () => {
		const harness = createHarness();
		const result = runPnpmInstall([], {
			...harness.options,
			env: {
				...harness.options.env,
				HOBO_CI_PNPM_STORE_DIR: "/pnpm-store",
			},
			storeWritable: (path) => path === "/pnpm-store",
		});
		assert.equal(harness.envs[0]?.npm_config_store_dir, "/pnpm-store");
		harness.children[0]?.finish(0);
		assert.equal(await result, 0);
	});

	it("leaves an explicit, relative or unwritable store alone", () => {
		const writable = () => true;
		assert.equal(
			withFleetPnpmStore(
				{ npm_config_store_dir: "/box", HOBO_CI_PNPM_STORE_DIR: "/pnpm-store" },
				writable,
			).npm_config_store_dir,
			"/box",
		);
		assert.equal(
			withFleetPnpmStore({ HOBO_CI_PNPM_STORE_DIR: "pnpm-store" }, writable)
				.npm_config_store_dir,
			undefined,
		);
		assert.equal(
			withFleetPnpmStore({ HOBO_CI_PNPM_STORE_DIR: "/pnpm-store" }, () => false)
				.npm_config_store_dir,
			undefined,
		);
		assert.equal(
			withFleetPnpmStore({}, writable).npm_config_store_dir,
			undefined,
		);
	});

	it("returns the second failure status after exactly one retry", async () => {
		const harness = createHarness();
		const result = runPnpmInstall([], harness.options);
		harness.children[0]?.finish(1);
		await flushAttempts();
		assert.equal(harness.calls.length, 2);
		harness.children[1]?.finish(7);
		assert.equal(await result, 7);
		assert.equal(harness.calls.length, 2);
		assert.deepEqual(
			harness.traces.map((line) => JSON.parse(line).outcome),
			["failed", "failed"],
		);
	});

	it("does not retry an outdated frozen lockfile", async () => {
		const harness = createHarness();
		const result = runPnpmInstall(["--frozen-lockfile"], harness.options);
		harness.children[0]?.finish(1, "ERR_PNPM_OUTDATED_LOCKFILE");
		assert.equal(await result, 1);
		assert.equal(harness.calls.length, 1);
		assert.equal(
			JSON.parse(harness.traces[0] ?? "").outcome,
			"lockfile-mismatch",
		);
		assert.ok(harness.output.includes("ERR_PNPM_OUTDATED_LOCKFILE"));
	});

	it("rejects invalid timeout environment values before spawning", async () => {
		for (const value of ["", "0", "-1", "1.5", "1s", "Infinity"]) {
			const harness = createHarness(value);
			await assert.rejects(
				runPnpmInstall([], harness.options),
				/HOBO_PNPM_INSTALL_TIMEOUT_S/u,
			);
			assert.equal(harness.calls.length, 0);
		}
		assert.equal(parseInstallTimeoutSeconds(undefined), 180);
		assert.equal(parseInstallTimeoutSeconds("240"), 240);
	});

	it("routes every workflow install through the bounded wrapper", () => {
		const workflow = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
		const layer = readFileSync(".github/actions/deps-layer/action.yml", "utf8");
		assert.ok(workflow.includes("uses: $/.github/actions/deps-layer"));
		assert.match(
			layer,
			/inputs\.mode == 'lane' && \(steps\.deps-layer\.outputs\.match != 'true' \|\| inputs\.force-install == 'true'\)/u,
		);
		for (const source of [workflow, layer]) {
			const wrapped = source
				.split("\n")
				.filter(
					(line) =>
						line.trimStart().startsWith("run: node ") &&
						line.includes("scripts/ci/pnpm-install.mts"),
				);
			assert.ok(wrapped.length > 0);
			for (const line of wrapped) {
				assert.ok(line.includes("--frozen-lockfile"), line.trim());
			}
		}
		assert.doesNotMatch(workflow, /\bpnpm (?:install|i)\b/u);
	});
});

describe("cold plugin preparation", () => {
	const gate = ["pr-gate-validation"];
	it("starts both operations before either finishes and waits for both", async () => {
		const calls: string[] = [];
		const result = installWithPluginTools(
			gate,
			() => {
				calls.push("packages");
				return Promise.resolve(0);
			},
			() => {
				calls.push("tools");
				return Promise.reject(new Error("SDK unavailable"));
			},
			true,
		);
		assert.deepEqual(calls, ["packages", "tools"]);
		await assert.rejects(result, /SDK unavailable/u);
	});
	it("preserves failed frozen installs even if SDK setup also fails", async () => {
		assert.equal(
			await installWithPluginTools(
				gate,
				async () => 3,
				async () => {
					throw new Error("missing");
				},
				true,
			),
			3,
		);
		assert.equal(
			await installWithPluginTools(
				gate,
				async () => 0,
				async () => {},
				true,
			),
			0,
		);
	});
	it("keeps warm installs and unrelated workers free of SDK setup", async () => {
		const unused = async () => assert.fail("unexpected SDK setup");
		assert.equal(
			await installWithPluginTools(gate, async () => 0, unused, false),
			0,
		);
		assert.equal(
			await installWithPluginTools(
				["pricing-gate:0/2"],
				async () => 0,
				unused,
				true,
			),
			0,
		);
	});
});
