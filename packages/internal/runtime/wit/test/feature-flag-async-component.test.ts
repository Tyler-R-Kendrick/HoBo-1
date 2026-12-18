import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const requireFromWit = createRequire(join(packageRoot, "package.json"));
const componentize = requireFromWit.resolve("componentize-qjs");
const jcoTranspile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const flagInterface = "hobo:feature-flag/evaluation@0.1.0";

it("round trips asynchronous evaluation, fallback and denial through a component", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hobo-flag-async-"));
	try {
		const original = await readFile(
			join(packageRoot, "wit/deps/hobo-feature-flag/hobo-feature-flag.wit"),
			"utf8",
		);
		const witPath = join(dir, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld flag-probe {\n  import evaluation;\n  export run: async func() -> string;\n}\n`,
		);
		const guest = `import { evaluateBoolean } from '${flagInterface}';
export async function run() {
  const context = { targetingKey: 'user-1', attributes: [{ key: 'region', value: 'west' }] };
  const request = { fallback: false, context };
  const evaluated = await evaluateBoolean(request);
  const fallback = await evaluateBoolean(request);
  const denied = await evaluateBoolean(request);
  return [evaluated.tag, evaluated.val.value, evaluated.val.variant, evaluated.val.revision === undefined, fallback.tag, fallback.val.value, denied.tag, denied.val].join(':');
}`;
		const binaryPath = join(dir, "probe.wasm");
		const builder = join(dir, "build.mjs");
		const out = join(dir, "compiled");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: ${JSON.stringify(guest)}, world: 'flag-probe', stubWasi: true });
await writeFile(${JSON.stringify(binaryPath)}, built.component);
const output = await transpile(${JSON.stringify(binaryPath)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: [${JSON.stringify(`${flagInterface}#evaluate-boolean`)}], asyncExports: ['run'], wasiShim: false });
await writeFiles(output.files, { baseDir: ${JSON.stringify(out)} });
`,
		);
		await execFileAsync(process.execPath, [builder], {
			cwd: packageRoot,
			timeout: 120_000,
			maxBuffer: 2_000_000,
		});
		const driver = join(dir, "driver.mjs");
		await writeFile(
			driver,
			`import { readFile } from 'node:fs/promises';
import { instantiate } from ${JSON.stringify(pathToFileURL(join(out, "probe.js")).href)};
let attempts = 0;
const port = { async evaluateBoolean(input) {
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (input.fallback !== false || input.context.targetingKey !== 'user-1' || input.context.attributes[0].value !== 'west') throw new Error('invalid input');
  attempts++;
  if (attempts === 1) return { tag: 'evaluated', val: { value: true, variant: 'enabled' } };
  if (attempts === 2) return { tag: 'fallback', val: { value: false, reason: 'provider-error' } };
  return { tag: 'denied', val: 'unavailable' };
} };
const app = await instantiate(async (name) => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), { ${JSON.stringify(flagInterface)}: port, 'hobo:feature-flag/evaluation': port });
const result = await app.run();
if (result !== 'evaluated:true:enabled:true:fallback:false:denied:unavailable' || attempts !== 3) throw new Error('unexpected flag response: ' + result);
console.log('flag-component-ok');
`,
		);
		const { stdout } = await execFileAsync(
			process.execPath,
			["--experimental-wasm-stack-switching", driver],
			{ cwd: packageRoot, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("flag-component-ok");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 240_000);
