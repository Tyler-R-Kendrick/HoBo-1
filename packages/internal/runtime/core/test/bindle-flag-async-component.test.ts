import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const witRoot = join(root, "..", "wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const componentize = requireFromWit.resolve("componentize-qjs");
const jcoTranspile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const interfaceName = "hobo:feature-flag/evaluation@0.1.0";

it("executes scoped asynchronous flag evaluation in a native component", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-flag-scope-component-"));
	try {
		const original = await readFile(
			join(witRoot, "wit/deps/hobo-feature-flag/hobo-feature-flag.wit"),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld bridge-test {\n  import evaluation;\n  export run: async func() -> string;\n}\n`,
		);
		const guest = `import { evaluateBoolean } from '${interfaceName}';
export async function run() {
  const result = await evaluateBoolean({ fallback: false, context: { targetingKey: 'user-1', attributes: [] } });
  return result.tag === 'denied' ? result.tag + ':' + result.val : result.tag + ':' + result.val.value;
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
const result = await transpile(${JSON.stringify(binary)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: [${JSON.stringify(`${interfaceName}#evaluate-boolean`)}], asyncExports: ['run'], wasiShim: false });
await writeFiles(result.files, { baseDir: ${JSON.stringify(output)} });
`,
		);
		await execute(process.execPath, [builder], {
			cwd: root,
			timeout: 120_000,
			maxBuffer: 2_000_000,
		});
		const driver = join(directory, "driver.mjs");
		const host = pathToFileURL(join(root, "src/bindle-flag-host.ts")).href;
		const module = pathToFileURL(join(output, "probe.js")).href;
		await writeFile(
			driver,
			`import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createBindleFlagScope, instantiateBindleFlagAsync } from ${JSON.stringify(host)};
import { instantiate } from ${JSON.stringify(module)};
let calls = 0;
const port = { async evaluateBoolean(input) { await new Promise((resolve) => setTimeout(resolve, 5)); if (input.context.targetingKey !== 'user-1') throw new Error('wrong context'); calls++; return calls === 1 ? { tag: 'evaluated', val: { value: true } } : { tag: 'fallback', val: { value: false } }; } };
const graph = { bindleName: 'shop', applicationName: 'web', resources: { web: { name: 'web', kind: 'web', declaredAllow: [], dependsOn: ['flag'] }, checkout: { name: 'checkout', kind: 'flag', declaredAllow: ['eval'], dependsOn: [] } }, edges: [{ from: 'web', to: 'checkout' }] };
const scoped = createBindleFlagScope(graph, 'checkout', port, { maxInFlight: 1, timeoutMs: 1000, verify: () => true });
const factory = (imports) => instantiate(async (name) => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), imports);
const digest = 'sha256:' + createHash('sha256').update(await readFile(new URL('./probe.wasm', import.meta.url))).digest('hex');
const component = { digest, imports: [${JSON.stringify(interfaceName)}], instantiate: factory };
const started = await instantiateBindleFlagAsync(scoped.wit, { component, verify: (candidate, host) => candidate.instantiate === factory && candidate.digest === component.digest && host === scoped.wit });
if (started.status !== 'started') throw new Error('component did not start: ' + started.status);
if (await started.value.run() !== 'evaluated:true') throw new Error('evaluation failed');
if (await started.value.run() !== 'fallback:false') throw new Error('fallback failed');
scoped.revoke();
if (await started.value.run() !== 'denied:forbidden' || calls !== 2) throw new Error('revocation failed');
console.log('async-flag-component-ok');
`,
		);
		const { stdout } = await execute(
			process.execPath,
			[
				"--experimental-wasm-stack-switching",
				"--import",
				join(root, "../../../../scripts/lib/ts-loader.mts"),
				driver,
			],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("async-flag-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
