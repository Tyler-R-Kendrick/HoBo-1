import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const TYPESCRIPT_LOADER = fileURLToPath(
	new URL("../../../../../scripts/lib/ts-loader.mts", import.meta.url),
);

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const witRoot = join(root, "..", "wit");
const requireFromWit = createRequire(join(witRoot, "package.json"));
const componentize = requireFromWit.resolve("componentize-qjs");
const jcoTranspile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const queue = "hobo:queue/queue@0.1.0";
const topic = "hobo:durable-messaging/messaging@0.1.0";

it("runs a native component importing only queue and topic hosts", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-messaging-selection-"));
	try {
		for (const name of ["queue", "durable-messaging"]) {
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
			`package hobo:selection-test@0.1.0;\nworld bridge-test { import ${queue}; import ${topic}; export run: async func() -> string; }\n`,
		);
		const guest = `import { limits as queueLimits } from '${queue}';
import { limits as topicLimits } from '${topic}';
export async function run() { return (await queueLimits()).tag + ':' + (await topicLimits()).tag; }`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath:${JSON.stringify(directory)}, jsSource:${JSON.stringify(guest)}, world:'bridge-test', stubWasi:true });
await writeFile(${JSON.stringify(binary)}, built.component);
const result = await transpile(${JSON.stringify(binary)}, { name:'probe', instantiation:'async', asyncMode:'jspi', asyncImports:[${JSON.stringify(`${queue}#limits`)},${JSON.stringify(`${topic}#limits`)}], asyncExports:['run'], wasiShim:false });
await writeFiles(result.files, {baseDir:${JSON.stringify(output)}});`,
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
import { instantiateBindleAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-storage-component.ts")).href)};
import { DURABLE_MESSAGING_LIMITS, DURABLE_QUEUE_MAX_LIMITS } from ${JSON.stringify(pathToFileURL(join(root, "../../core/kernel/dist/index.js")).href)};
import { createDurableMessagingWitHost, createDurableMessagingLimitsGrant, createDurableMessagingLifecycle } from ${JSON.stringify(pathToFileURL(join(root, "src/durable-messaging-host.ts")).href)};
import { createDurableQueueWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/durable-queue-host.ts")).href)};
import { instantiate } from ${JSON.stringify(pathToFileURL(join(output, "probe.js")).href)};
const unused = async () => { throw new Error('unused'); };
const queue = createDurableQueueWitHost({limits:unused,enqueue:unused,dequeue:unused,complete:unused,release:unused,extendLease:unused},{limits:DURABLE_QUEUE_MAX_LIMITS,maxInFlight:2,timeoutMs:1000,now:()=>1000,authorize:()=>true});
const topics = createDurableMessagingWitHost({limits:DURABLE_MESSAGING_LIMITS,ensureTopic:unused,ensureSubscription:unused,publish:unused,consume:unused,ack:unused,nack:unused,compact:unused,events:unused},{limitsGrant:createDurableMessagingLimitsGrant(),lifecycle:createDurableMessagingLifecycle(),authorize:()=>true});
const factory = imports => instantiate(async name => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), imports);
const digest = 'sha256:' + createHash('sha256').update(await readFile(new URL('./probe.wasm', import.meta.url))).digest('hex');
const component = {digest,imports:[${JSON.stringify(queue)},${JSON.stringify(topic)}],instantiate:factory};
const started = await instantiateBindleAsync({queue,topics},{component,verify:(candidate,hosts)=>candidate.digest===digest && candidate.instantiate===factory && hosts.queue===queue && hosts.topics===topics});
if(started.status!=='started') throw new Error('startup '+started.status);
const result = await started.value.run();
if(result!=='available:available') throw new Error('unexpected '+result);
console.log('messaging-selection-ok');`,
		);
		const { stdout } = await execute(
			process.execPath,
			[
				"--experimental-wasm-stack-switching",
				"--import",
				TYPESCRIPT_LOADER,
				driver,
			],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("messaging-selection-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
