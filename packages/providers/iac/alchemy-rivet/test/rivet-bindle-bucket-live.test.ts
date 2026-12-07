import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("runs a scoped bucket application against a real Rivet registry", {
	timeout: 100_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-bucket-live-"));
	const loader = createRequire(import.meta.url).resolve("tsx");
	const fixture = fileURLToPath(
		new URL("./rivet-bindle-bucket-live.mts", import.meta.url),
	);
	try {
		const witRoot = fileURLToPath(
			new URL("../../../../runtime/wit/", import.meta.url),
		);
		const fromWit = createRequire(join(witRoot, "package.json"));
		const wit = await readFile(
			join(witRoot, "wit/deps/hobo-blobstore/hobo-blobstore.wit"),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${wit}\nworld bridge-test {\n import store;\n export run: async func() -> string;\n}\n`,
		);
		const digest = `sha256:${createHash("sha256")
			.update(new Uint8Array([9]))
			.digest("hex")}`;
		const guest = `import { read, write, delete as remove } from 'hobo:blobstore/store@0.1.0';
export async function run() {
 const written = await write({ name: 'component-object', contentType: 'text/plain', digest: '${digest}', size: 1n, body: new Uint8Array([9]) });
 const loaded = await read('component-object');
 const denied = await remove('component-object');
 return written.tag + ':' + loaded.tag + ':' + loaded.val.body[0] + ':' + denied.tag + ':' + denied.val;
}`;
		const binary = join(directory, "probe.wasm");
		const compiled = join(directory, "component");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(fromWit.resolve("componentize-qjs")).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(fromWit.resolve("@bytecodealliance/jco-transpile")).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: ${JSON.stringify(guest)}, world: 'bridge-test', stubWasi: true });
await writeFile(${JSON.stringify(binary)}, built.component);
const output = await transpile(${JSON.stringify(binary)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: ['read','write','delete'].map((name) => 'hobo:blobstore/store@0.1.0#' + name), asyncExports: ['run'], wasiShim: false });
await writeFiles(output.files, { baseDir: ${JSON.stringify(compiled)} });`,
		);
		await promisify(execFile)(process.execPath, [builder], {
			cwd: directory,
			timeout: 60_000,
			maxBuffer: 2_000_000,
		});
		const result = await new Promise<{
			status: number | null;
			output: string;
			timedOut: boolean;
		}>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				["--experimental-wasm-stack-switching", "--import", loader, fixture],
				{
					cwd: directory,
					env: {
						PATH: process.env.PATH,
						TMPDIR: process.env.TMPDIR,
						NODE_ENV: "test",
						TOKIO_WORKER_THREADS: "2",
						NODE_OPTIONS: "--v8-pool-size=1",
						UV_THREADPOOL_SIZE: "1",
						HOBO_BUCKET_COMPONENT_DIR: compiled,
					},
					detached: process.platform !== "win32",
				},
			);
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
				resolve({ status, output, timedOut });
			});
		});
		expect(result.timedOut, result.output).toBe(false);
		expect(result.status, result.output).toBe(0);
		expect(result.output).toContain("rivet-bindle-bucket-live-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
