import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { renderNamedBindleImports } from "../../wit/src/named-bindings.js";

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const witRoot = join(root, "..", "wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const componentize = requireFromWit.resolve("componentize-qjs");
const transpile = requireFromWit.resolve("@bytecodealliance/jco-transpile");

it("executes two named job imports in one verified async component", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-named-component-"));
	try {
		const imports = renderNamedBindleImports([
			{ name: "world", kind: "job" },
			{ name: "second", kind: "job" },
		]);
		await writeFile(
			join(directory, "probe.wit"),
			`package hobo:named-test@0.1.0;\nworld probe { ${imports} export run: async func() -> string; }\n`,
		);
		const guest = `import { submit as first } from 'world';
import { submit as second } from 'second';
export async function run() {
 const request = { attemptId: 'attempt_1234567890123456', payload: new Uint8Array([7]) };
 const a = await first(request);
 const b = await second(request);
 return a.tag === 'accepted' && b.tag === 'accepted' ? a.val.receipt + ':' + b.val.receipt : a.tag + ':' + b.tag;
}`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(transpile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({witPath:${JSON.stringify(directory)},jsSource:${JSON.stringify(guest)},world:'probe',stubWasi:true});
await writeFile(${JSON.stringify(binary)},built.component);
const result = await transpile(${JSON.stringify(binary)},{name:'probe',instantiation:'async',asyncMode:'jspi',asyncImports:['world#submit','second#submit'],asyncExports:['run'],wasiShim:false});
if (JSON.stringify(result.imports.sort()) !== JSON.stringify(['second','world'])) throw new Error('unexpected imports: '+JSON.stringify(result.imports));
await writeFiles(result.files,{baseDir:${JSON.stringify(output)}});
`,
		);
		await execute(process.execPath, [builder], {
			cwd: root,
			timeout: 120_000,
			maxBuffer: 2_000_000,
		});
		const driver = join(directory, "driver.mjs");
		await writeFile(
			driver,
			`import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createJobWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/job-wit-host.ts")).href)};
import { instantiateNamedBindleAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-named-component.ts")).href)};
import { instantiate } from ${JSON.stringify(pathToFileURL(join(output, "probe.js")).href)};
const options = {maxInFlight:2,timeoutMs:1000,verify:()=>true};
const make = (receipt)=>createJobWitHost({submit:async (input)=>({status:'accepted',attemptId:input.attemptId,receipt})},options);
const first=make('first-job'); const second=make('second-job');
const factory = (imports)=>instantiate(async (name)=>WebAssembly.compile(await readFile(new URL('./compiled/'+name,import.meta.url))),imports);
const digest = 'sha256:'+createHash('sha256').update(await readFile(new URL('./probe.wasm',import.meta.url))).digest('hex');
const started = await instantiateNamedBindleAsync({world:{kind:'job',host:first},second:{kind:'job',host:second}},{component:{digest,imports:['second','world'],instantiate:factory},verify:(component,hosts)=>component.digest===digest && component.instantiate===factory && hosts.world.host===first && hosts.second.host===second});
if (started.status !== 'started') throw new Error('component did not start: '+started.status);
const result = await started.value.run();
if (result !== 'first-job:second-job') throw new Error('unexpected result: '+result);
console.log('named-component-ok');
`,
		);
		const { stdout } = await execute(
			process.execPath,
			[
				"--experimental-wasm-stack-switching",
				"--import",
				fileURLToPath(
					new URL("../../../../../scripts/lib/ts-loader.mts", import.meta.url),
				),
				driver,
			],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("named-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
