import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { contract } from "../src/contract.js";
import { buildComposedPool } from "./rivet-composed-bundle.mjs";

it("runs a composed messaging and storage component through Alchemy-selected Rivet actors", {
	timeout: 180_000,
}, async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "hobo-rivet-composed-component-"),
	);
	try {
		const witRoot = fileURLToPath(
			new URL("../../../packages/internal/runtime/wit/", import.meta.url),
		);
		const { componentize } = await import("componentize-qjs");
		const { transpile, writeFiles } = await import(
			"@bytecodealliance/jco-transpile"
		);
		for (const name of [
			"keyvalue",
			"blobstore",
			"queue",
			"durable-messaging",
		]) {
			const dependency = join(directory, "deps", `hobo-${name}`);
			await mkdir(dependency, { recursive: true });
			await writeFile(
				join(dependency, `hobo-${name}.wit`),
				await readFile(
					join(witRoot, "wit", "deps", `hobo-${name}`, `hobo-${name}.wit`),
				),
			);
		}
		const kv = "hobo:keyvalue/store@0.1.0";
		const bucket = "hobo:blobstore/store@0.1.0";
		const queue = "hobo:queue/queue@0.1.0";
		const topic = "hobo:durable-messaging/messaging@0.1.0";
		await writeFile(
			join(directory, "probe.wit"),
			`package hobo:storage-test@0.1.0;\nworld bridge-test { import ${kv}; import ${bucket}; import ${queue}; import ${topic}; export run: async func() -> string; }\n`,
		);
		const digest = `sha256:${createHash("sha256")
			.update(new Uint8Array([4, 5]))
			.digest("hex")}`;
		const expiry = Date.now() + 240_000;
		const guest = `import { get, set } from '${kv}';
import { read, write } from '${bucket}';
import { limits, enqueue } from '${queue}';
import { limits as topicLimits, publish } from '${topic}';
export async function run() {
 const a = await set('component-key', new Uint8Array([7]));
 const b = await write({ name:'component-object', contentType:'application/octet-stream', digest:'${digest}', size:2n, body:new Uint8Array([4,5]) });
 const c = await get('component-key');
 const d = await read('component-object');
 const e = await limits();
 const f = await topicLimits();
 const g = await enqueue({ operation:{ id:'v1.${expiry}.guestqueue1234567', expiresAtMs:${expiry}n }, message:{ idempotencyKey:'component-job', body:new Uint8Array([3]), attributes:[] } });
 const h = await publish({ operation:{ id:'v1.${expiry}.guesttopic1234567', expiresAtMs:${expiry}n }, topic:'orders', message:{ id:'component-event', subject:'created', payload:new Uint8Array([6]), attributes:[] } });
 return a.tag + ':' + b.tag + ':' + c.val[0] + ':' + d.val.body[0] + ':' + e.tag + ':' + f.tag + ':' + g.tag + ':' + h.tag;
}`;
		const built = await componentize({
			witPath: directory,
			jsSource: guest,
			world: "bridge-test",
			stubWasi: true,
		});
		const compiled = join(directory, "compiled");
		await mkdir(compiled);
		const binary = join(compiled, "component.wasm");
		await writeFile(binary, built.component);
		const output = await transpile(binary, {
			name: "probe",
			instantiation: "async",
			asyncMode: "jspi",
			asyncImports: ["get", "set", "delete"]
				.map((name) => `${kv}#${name}`)
				.concat(["read", "write", "delete"].map((name) => `${bucket}#${name}`))
				.concat([
					`${queue}#limits`,
					`${queue}#enqueue`,
					`${topic}#limits`,
					`${topic}#publish`,
				]),
			asyncExports: ["run"],
			wasiShim: false,
		});
		await writeFiles(output.files, { baseDir: compiled });
		const main = fileURLToPath(
			new URL("./fixtures/storage-main.mjs", import.meta.url),
		);
		const executable = await buildComposedPool(directory, main);
		const fixture = fileURLToPath(
			new URL("./rivet-composed-live.mjs", import.meta.url),
		);
		const result = await new Promise<{
			status: number | null;
			output: string;
			timedOut: boolean;
		}>((resolveResult, reject) => {
			const child = spawn(
				process.execPath,
				[
					"--experimental-wasm-stack-switching",
					fixture,
					main,
					executable,
					fileURLToPath(
						import.meta.resolve("@hobo/runtime-core/bindle-storage-component"),
					),
				],
				{
					cwd: directory,
					env: {
						PATH: process.env.PATH,
						TMPDIR: process.env.TMPDIR,
						NODE_ENV: "test",
						HOBO_TEST_APP_KIND: "web",
						HOBO_TEST_QUEUE: "yes",
						HOBO_TEST_TOPIC: "yes",
						HOBO_TEST_KV: "yes",
						HOBO_TEST_DATA: "yes",
						HOBO_TEST_BUCKET: "yes",
						HOBO_TEST_COMPONENT_DIR: compiled,
						HOBO_TEST_COMPONENT_DIGEST: `sha256:${createHash("sha256").update(built.component).digest("hex")}`,
					},
					detached: process.platform !== "win32",
				},
			);
			let outputText = "";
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
			}, 150_000);
			for (const stream of [child.stdout, child.stderr])
				stream.on("data", (chunk) => {
					outputText = (outputText + String(chunk)).slice(-30_000);
				});
			child.once("exit", stop);
			child.once("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.once("close", (status) => {
				clearTimeout(timer);
				resolveResult({ status, output: outputText, timedOut });
			});
		});
		expect(result.timedOut, result.output).toBe(false);

		expect(result.status, result.output).toBe(contract.response.body.status);
		expect(result.output).toContain(contract.response.body.completionMarker);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
