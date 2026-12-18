import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	sourceLoader,
} from "./live-fixture.js";

it("runs a scoped bucket application against a real Rivet registry", {
	timeout: 100_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-bucket-live-"));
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
		expect(
			await runLiveFixture({
				directory,
				fixture: "./rivet-bindle-bucket-live.mts",
				args: [
					"--experimental-wasm-stack-switching",
					"--experimental-transform-types",
					"--import",
					sourceLoader,
				],
				env: {
					TMPDIR: process.env.TMPDIR,
					...limitedNodeThreads,
					HOBO_BUCKET_COMPONENT_DIR: compiled,
				},
			}),
		).toContain("rivet-bindle-bucket-live-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
