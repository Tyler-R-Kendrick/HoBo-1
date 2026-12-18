import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const transpile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const job = "hobo:job/job@0.1.0";
const notification = "hobo:notification/notification@0.1.0";
const scheduler = "hobo:scheduler/scheduler@0.1.0";

it("runs job, notification and scheduler imports together in a verified async component", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-operations-component-"));
	try {
		for (const name of ["job", "notification", "scheduler"]) {
			const target = join(directory, "deps", `hobo-${name}`);
			await mkdir(target, { recursive: true });
			await writeFile(
				join(target, `hobo-${name}.wit`),
				await readFile(
					join(witRoot, "wit/deps", `hobo-${name}`, `hobo-${name}.wit`),
				),
			);
		}
		await writeFile(
			join(directory, "probe.wit"),
			`package hobo:operations-test@0.1.0;\nworld probe { import ${job}; import ${notification}; import ${scheduler}; export run: async func() -> string; }\n`,
		);
		const guest = `import { submit } from '${job}';
import { send } from '${notification}';
import { every } from '${scheduler}';
export async function run() {
 const a = await submit({attemptId:'job_attempt_123456',payload:new Uint8Array([3])});
 const b = await send({attemptId:'notify_attempt_1234',body:'hello'});
 const c = await every({scheduleId:'nightly',everyMs:5000n});
 return a.tag + ':' + b.tag + ':' + c.tag;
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
const result = await transpile(${JSON.stringify(binary)},{name:'probe',instantiation:'async',asyncMode:'jspi',asyncImports:[${JSON.stringify(`${job}#submit`)},${JSON.stringify(`${notification}#send`)},${JSON.stringify(`${scheduler}#every`)}],asyncExports:['run'],wasiShim:false});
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
import { createNotificationWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/notification-wit-host.ts")).href)};
import { createSchedulerWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/scheduler-wit-host.ts")).href)};
import { instantiateBindleAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-storage-component.ts")).href)};
import { instantiate } from ${JSON.stringify(pathToFileURL(join(output, "probe.js")).href)};
const options = {maxInFlight:2,timeoutMs:1000,verify:()=>true};
const job = createJobWitHost({submit:async (input)=>({status:'accepted',attemptId:input.attemptId,receipt:'job-1'})},options);
const notification = createNotificationWitHost({send:async (input)=>({status:'accepted',attemptId:input.attemptId,receipt:'notification-1'})},options);
const scheduler = createSchedulerWitHost({every:async (id,spec)=>({tag:'ok',val:{scheduleId:id,everyMs:spec.everyMs,nextFireAt:'2026-06-26T00:00:05.000Z',deduped:false}})},options);
const factory = (imports)=>instantiate(async (name)=>WebAssembly.compile(await readFile(new URL('./compiled/'+name,import.meta.url))),imports);
const digest = 'sha256:'+createHash('sha256').update(await readFile(new URL('./probe.wasm',import.meta.url))).digest('hex');
const component = {digest,imports:[${JSON.stringify(job)},${JSON.stringify(notification)},${JSON.stringify(scheduler)}],instantiate:factory};
const started = await instantiateBindleAsync({job,notification,scheduler},{component,verify:(candidate,hosts)=>candidate.digest===digest && candidate.instantiate===factory && hosts.job===job && hosts.notification===notification && hosts.scheduler===scheduler});
if (started.status !== 'started') throw new Error('component did not start: '+started.status);
const result = await started.value.run();
if (result !== 'accepted:accepted:ok') throw new Error('unexpected result: '+result);
console.log('operations-component-ok');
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
		expect(stdout).toContain("operations-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
