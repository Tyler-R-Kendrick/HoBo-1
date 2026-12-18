import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildComposedPool } from "./rivet-composed-bundle.mjs";
import { startEngine } from "./rivet-engine.mjs";

const main = fileURLToPath(
	new URL("./fixtures/matrix-main.mjs", import.meta.url),
);
let directory: string;
let executable: string;
let engine: Awaited<ReturnType<typeof startEngine>>;
beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-rivet-pool-"));
	executable = await buildComposedPool(directory, main);
	engine = await startEngine(directory, "local-test-token");
}, 60_000);
afterAll(async () => {
	await engine?.close();
	if (directory) await rm(directory, { recursive: true, force: true });
});

it.concurrent.each([
	["web", "yes", "yes", "yes", "yes", "no"],
	["web", "no", "yes", "yes", "yes", "no"],
	["web", "yes", "no", "yes", "yes", "no"],
	["web", "no", "no", "yes", "yes", "no"],
	["ui", "yes", "yes", "yes", "yes", "no"],
	["ui", "no", "yes", "yes", "yes", "no"],
	["ui", "yes", "no", "yes", "yes", "no"],
	["ui", "no", "no", "yes", "yes", "no"],
	["web", "yes", "yes", "no", "yes", "no"],
	["web", "no", "yes", "no", "yes", "no"],
	["web", "yes", "no", "no", "yes", "no"],
	["web", "no", "no", "no", "yes", "no"],
	["ui", "yes", "yes", "no", "yes", "no"],
	["ui", "no", "yes", "no", "yes", "no"],
	["ui", "yes", "no", "no", "yes", "no"],
	["ui", "no", "no", "no", "yes", "no"],
	["web", "yes", "yes", "yes", "no", "no"],
	["ui", "no", "no", "yes", "no", "no"],
	["web", "no", "yes", "no", "no", "no"],
	["ui", "yes", "no", "no", "no", "no"],
	["web", "yes", "yes", "yes", "yes", "yes"],
	["ui", "no", "no", "no", "no", "yes"],
] as const)(
	"runs the Alchemy-selected Rivet %s app with queue=%s, topic=%s, kv=%s, data=%s and bucket=%s",
	{
		timeout: 100_000,
	},
	async (kind, queue, topic, kv, data, bucket) => {
		const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-bindle-"));
		const fixture = fileURLToPath(
			new URL("./rivet-composed-live.mjs", import.meta.url),
		);
		try {
			const result = await new Promise<{
				status: number | null;
				output: string;
				timedOut: boolean;
			}>((resolve, reject) => {
				const child = spawn(process.execPath, [fixture, main, executable], {
					cwd: directory,
					env: {
						PATH: process.env.PATH,
						TMPDIR: process.env.TMPDIR,
						NODE_ENV: "test",
						TOKIO_WORKER_THREADS: "2",
						UV_THREADPOOL_SIZE: "1",
						NODE_OPTIONS: "--v8-pool-size=1",
						NODE_COMPILE_CACHE: join(dirname(executable), "compile-cache"),
						HOBO_TEST_APP_KIND: kind,
						HOBO_TEST_ENGINE: engine.publicUrl,
						HOBO_TEST_NAMESPACE: [kind, queue, topic, kv, data, bucket].join(
							"-",
						),
						HOBO_TEST_QUEUE: queue,
						HOBO_TEST_TOPIC: topic,
						HOBO_TEST_KV: kv,
						HOBO_TEST_DATA: data,
						HOBO_TEST_BUCKET: bucket,
					},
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
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
					}
				};
				const timer = setTimeout(() => {
					timedOut = true;
					stop();
				}, 90_000);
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
					resolve({
						status,
						output: status === 0 ? output : output + engine.log(),
						timedOut,
					});
				});
			});
			expect(result.timedOut, result.output).toBe(false);
			expect(result.status, result.output).toBe(0);
			expect(result.output).toContain("rivet-composed-live-ok");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
