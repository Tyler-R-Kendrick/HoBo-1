import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const witRoot = join(root, "..", "wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const componentize = requireFromWit.resolve("componentize-qjs");
const jcoTranspile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const interfaceName = "hobo:keyvalue/store@0.1.0";

it("executes the scoped async key-value ABI in a native component", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-kv-async-component-"));
	try {
		const original = await readFile(
			join(witRoot, "wit/deps/hobo-keyvalue/hobo-keyvalue.wit"),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld bridge-test {\n  import store;\n  export run: async func() -> string;\n}\n`,
		);
		const guest = `import { get, set, delete as remove } from '${interfaceName}';
export async function run() {
  const written = await set('one', new Uint8Array([4, 5]));
  const read = await get('one');
  const denied = await remove('one');
  const unknown = await set('lost', new Uint8Array([9]));
  return written.tag + ':' + read.tag + ':' + read.val[0] + ':' + denied.tag + ':' + denied.val + ':' + unknown.tag + ':' + unknown.val.requestId;
}`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: ${JSON.stringify(guest)}, world: 'bridge-test', stubWasi: true });
await writeFile(${JSON.stringify(binary)}, built.component);
const result = await transpile(${JSON.stringify(binary)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: ['get', 'set', 'delete'].map((operation) => ${JSON.stringify(interfaceName)} + '#' + operation), asyncExports: ['run'], wasiShim: false });
await writeFiles(result.files, { baseDir: ${JSON.stringify(output)} });
`,
		);
		await execute(process.execPath, [builder], {
			cwd: root,
			timeout: 120_000,
			maxBuffer: 2_000_000,
		});
		const driver = join(directory, "driver.mjs");
		const host = pathToFileURL(join(root, "src/bindle-kv-host.ts")).href;
		const module = pathToFileURL(join(output, "probe.js")).href;
		await writeFile(
			driver,
			`import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createBindleKvScope, instantiateBindleKvAsync } from ${JSON.stringify(host)};
import { instantiate } from ${JSON.stringify(module)};

const values = new Map();
let deletes = 0;
const port = {
 async get(key) { await new Promise((resolve) => setTimeout(resolve, 5)); return { status: 'ok', value: values.get(key) }; },
 async set(key, value) { await new Promise((resolve) => setTimeout(resolve, 5)); values.set(key, value); return key === 'lost' ? { status: 'unknown', operation: { requestId: 'request-1', fingerprint: 'fingerprint-1' } } : { status: 'ok', value: undefined }; },
 async delete(key) { deletes++; values.delete(key); return { status: 'ok', value: undefined }; },
};
const graph = { bindleName: 'shop', applicationName: 'web', resources: { web: { name: 'web', kind: 'web', declaredAllow: [], dependsOn: ['kv'] }, settings: { name: 'settings', kind: 'kv', declaredAllow: ['get', 'set'], dependsOn: [] } }, edges: [{ from: 'web', to: 'settings' }] };
const scoped = createBindleKvScope(graph, 'settings', port, { maxInFlight: 2, timeoutMs: 1000, verify: () => true });
const factory = (imports) => instantiate(async (name) => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), imports);
const digest = 'sha256:' + createHash('sha256').update(await readFile(new URL('./probe.wasm', import.meta.url))).digest('hex');
const component = { digest, imports: [${JSON.stringify(interfaceName)}], instantiate: factory };
const started = await instantiateBindleKvAsync(scoped.wit, { component, verify: (candidate, host) => candidate.instantiate === factory && candidate.digest === component.digest && host === scoped.wit });
if (started.status !== 'started') throw new Error('component did not start: ' + started.status);
const instance = started.value;
const result = await instance.run();
if (result !== 'ok:ok:4:denied:forbidden:unknown:request-1' || deletes !== 0 || values.get('lost')[0] !== 9) throw new Error('unexpected component result: ' + result);
console.log('async-kv-component-ok');
`,
		);
		const { stdout } = await execute(
			process.execPath,
			[
				"--experimental-wasm-stack-switching",
				"--experimental-transform-types",
				"--import",
				TS_SOURCE_LOADER,
				driver,
			],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("async-kv-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
