import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("runs the Rivet HTTP application bound to a durable queue", {
	timeout: 240_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-http-"));
	const loader = createRequire(import.meta.url).resolve("tsx");
	const fixture = fileURLToPath(
		new URL("./rivet-http-wit-queue-live.mjs", import.meta.url),
	);
	try {
		const witRoot = fileURLToPath(
			new URL("../../../../runtime/wit/", import.meta.url),
		);
		const fromWit = createRequire(join(witRoot, "package.json"));
		const wit = await readFile(
			join(witRoot, "wit/deps/hobo-queue/hobo-queue.wit"),
			"utf8",
		);
		const witPath = join(directory, "queue.wit");
		await writeFile(
			witPath,
			`${wit}\nworld queue-probe { import queue; export run: async func(expires: u64) -> string; }\n`,
		);
		const guest = `import { enqueue } from 'hobo:queue/queue@0.1.0';
export async function run(expires) {
 const input = { operation:{id:'v1.'+expires+'.abcdefghijklmn03',expiresAtMs:expires}, message:{idempotencyKey:'component-job',body:new Uint8Array([1,2,3]),attributes:[{key:'kind',value:'component'}]} };
 const invalid = await enqueue({ ...input, message:{ ...input.message, idempotencyKey:'' } });
 const outcome = await enqueue(input);
 return invalid.tag + ':' + outcome.tag + ':' + (outcome.val?.idempotencyKey ?? '');
}`;
		const builder = join(directory, "build.mjs");
		const wasm = join(directory, "queue.wasm");
		const compiled = join(directory, "compiled");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(fromWit.resolve("componentize-qjs")).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(fromWit.resolve("@bytecodealliance/jco-transpile")).href)};
import { writeFile } from 'node:fs/promises';
const result = await componentize({witPath:${JSON.stringify(witPath)},jsSource:${JSON.stringify(guest)},world:'queue-probe',stubWasi:true});
await writeFile(${JSON.stringify(wasm)},result.component);
const output = await transpile(${JSON.stringify(wasm)},{name:'probe',instantiation:'async',asyncMode:'jspi',asyncImports:['limits','enqueue','dequeue','complete','extend-lease','release'].map(op=>'hobo:queue/queue@0.1.0#'+op),asyncExports:['run'],wasiShim:false});
await writeFiles(output.files,{baseDir:${JSON.stringify(compiled)}});`,
		);
		await promisify(execFile)(process.execPath, [builder], {
			timeout: 120_000,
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
						NODE_ENV: "test",
						HOBO_QUEUE_COMPONENT_DIR: compiled,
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
		expect(result.output).toContain("rivet-http-wit-queue-live-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
