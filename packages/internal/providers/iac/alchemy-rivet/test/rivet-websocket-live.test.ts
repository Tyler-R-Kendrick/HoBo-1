import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	scriptLoader,
} from "./live-fixture.js";

it.each([false, true])(
	"runs a native Alchemy Rivet WebSocket component (key-value: %s)",
	{
		timeout: 100_000,
	},
	async (composed) => {
		const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-websocket-"));
		try {
			const witRoot = fileURLToPath(
				new URL("../../../../runtime/wit/", import.meta.url),
			);
			const witRequire = createRequire(join(witRoot, "package.json"));
			const componentize = witRequire.resolve("componentize-qjs");
			const transpile = witRequire.resolve("@bytecodealliance/jco-transpile");
			let witPath = join(witRoot, "wit/deps/hobo-websocket/hobo-websocket.wit");
			let world = "websocket-guest";
			if (composed) {
				for (const name of ["websocket", "keyvalue"]) {
					const dep = join(directory, "deps", `hobo-${name}`);
					await mkdir(dep, { recursive: true });
					await writeFile(
						join(dep, `hobo-${name}.wit`),
						await readFile(
							join(witRoot, "wit", "deps", `hobo-${name}`, `hobo-${name}.wit`),
						),
					);
				}
				await writeFile(
					join(directory, "test.wit"),
					"package hobo:socket-test@0.1.0;\nworld socket-test { import hobo:websocket/sockets@0.1.0; import hobo:keyvalue/store@0.1.0; export hobo:websocket/handler@0.1.0; }\n",
				);
				witPath = directory;
				world = "socket-test";
			}
			const guestPath = fileURLToPath(
				new URL(
					composed
						? "./fixtures/rivet-websocket-kv-guest.mjs"
						: "./fixtures/rivet-websocket-guest.mjs",
					import.meta.url,
				),
			);
			const componentDirectory = join(directory, "component");
			const binary = join(directory, "guest.wasm");
			const builder = join(directory, "build.mjs");
			await writeFile(
				builder,
				`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(transpile).href)};
import { readFile, writeFile } from 'node:fs/promises';
const source = await readFile(${JSON.stringify(guestPath)}, 'utf8');
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: source, world: ${JSON.stringify(world)}, stubWasi: true });
await writeFile(${JSON.stringify(binary)}, built.component);
const operations = ['limits','connect','send','subscribe','unsubscribe','broadcast','close'];
const callbacks = ['on-open','on-message','on-close'];
const asyncImports = operations.map(op => 'hobo:websocket/sockets@0.1.0#'+op);
if (${composed}) asyncImports.push(...['get','set','delete'].map(op => 'hobo:keyvalue/store@0.1.0#'+op));
const result = await transpile(${JSON.stringify(binary)}, { name:'guest', instantiation:'async', asyncMode:'jspi', asyncImports, asyncExports:callbacks.map(op => 'hobo:websocket/handler@0.1.0#'+op), wasiShim:false });
await writeFiles(result.files, { baseDir: ${JSON.stringify(componentDirectory)} });
`,
			);
			await promisify(execFile)(process.execPath, [builder], {
				cwd: witRoot,
				timeout: 60_000,
				maxBuffer: 2_000_000,
			});
			expect(
				await runLiveFixture({
					directory,
					fixture: "./rivet-websocket-live.mjs",
					args: ["--import", scriptLoader],
					env: {
						HOBO_TEST_TS_LOADER: scriptLoader,

						...limitedNodeThreads,
						HOBO_TEST_WEBSOCKET_COMPONENT: componentDirectory,
						HOBO_TEST_WEBSOCKET_COMPOSED: composed ? "yes" : "no",
					},
				}),
			).toContain("rivet-websocket-live-ok");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
