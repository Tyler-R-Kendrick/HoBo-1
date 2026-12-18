import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

export const sourceLoader = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);
export const scriptLoader = fileURLToPath(
	new URL("../../../../../../scripts/lib/ts-loader.mts", import.meta.url),
);
export const sqliteSetup = fileURLToPath(
	new URL(
		"../../../../../../test/setup/install-sqlite-provider.ts",
		import.meta.url,
	),
);
export const limitedThreads = {
	TOKIO_WORKER_THREADS: "2",
	UV_THREADPOOL_SIZE: "1",
};
export const limitedNodeThreads = {
	...limitedThreads,
	NODE_OPTIONS: "--v8-pool-size=1",
};

export async function runLiveFixture(
	options: {
		fixture: string;
		args: string[];
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
	} & ({ directory: string } | { prefix: string }),
): Promise<string> {
	const fixture = fileURLToPath(new URL(options.fixture, import.meta.url));
	const directory =
		"directory" in options
			? options.directory
			: await mkdtemp(join(tmpdir(), options.prefix));
	try {
		const result = await new Promise<{
			status: number | null;
			output: string;
			timedOut: boolean;
		}>((resolve, reject) => {
			const child = spawn(process.execPath, [...options.args, fixture], {
				cwd: directory,
				env: { PATH: process.env.PATH, NODE_ENV: "test", ...options.env },
				detached: process.platform !== "win32",
			});
			let output = "";
			let timedOut = false;
			const stop = () => {
				try {
					if (process.platform !== "win32" && child.pid !== undefined)
						process.kill(-child.pid, "SIGKILL");
					else child.kill("SIGKILL");
				} catch (error) {
					if (
						!(
							error instanceof Error &&
							"code" in error &&
							error.code === "ESRCH"
						)
					)
						throw error;
				}
			};
			const timer = setTimeout(() => {
				timedOut = true;
				stop();
			}, options.timeoutMs ?? 90_000);
			for (const stream of [child.stdout, child.stderr])
				stream.on("data", (chunk) => {
					output = (output + String(chunk)).slice(-20_000);
				});
			child.once("exit", stop);
			child.once("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.once("close", (status) => {
				clearTimeout(timer);
				resolve({ status, output, timedOut });
			});
		});
		expect(result.timedOut, result.output).toBe(false);
		expect(result.status, result.output).toBe(0);
		return result.output;
	} finally {
		if ("prefix" in options)
			await rm(directory, { recursive: true, force: true });
	}
}
