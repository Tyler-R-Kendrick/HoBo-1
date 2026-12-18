import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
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
const kv = "hobo:keyvalue/store@0.1.0";
const bucket = "hobo:blobstore/store@0.1.0";
const queue = "hobo:queue/queue@0.1.0";
const topic = "hobo:durable-messaging/messaging@0.1.0";

it("runs one native component against scoped topic, queue and storage interfaces", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-storage-component-"));
	try {
		for (const name of [
			"keyvalue",
			"blobstore",
			"queue",
			"durable-messaging",
		]) {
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
			`package hobo:storage-test@0.1.0;\nworld bridge-test { import ${kv}; import ${bucket}; import ${queue}; import ${topic}; export run: async func() -> string; }\n`,
		);
		const digest = `sha256:${createHash("sha256")
			.update(new Uint8Array([4, 5]))
			.digest("hex")}`;
		const guest = `import { get, set } from '${kv}';
import { read, write } from '${bucket}';
import { limits } from '${queue}';
import { limits as topicLimits } from '${topic}';
export async function run() {
 const a = await set('session', new Uint8Array([7]));
 const b = await write({ name:'file', contentType:'text/plain', digest:'${digest}', size:2n, body:new Uint8Array([4,5]) });
 const c = await get('session');
 const d = await read('file');
 const e = await limits();
 const f = await topicLimits();
 return a.tag + ':' + b.tag + ':' + c.val[0] + ':' + d.val.body[0] + ':' + e.tag + ':' + f.tag;
}`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(directory)}, jsSource: ${JSON.stringify(guest)}, world: 'bridge-test', stubWasi: true });
await writeFile(${JSON.stringify(binary)}, built.component);
const result = await transpile(${JSON.stringify(binary)}, { name: 'probe', instantiation: 'async', asyncMode:'jspi', asyncImports: [${JSON.stringify(`${kv}#get`)},${JSON.stringify(`${kv}#set`)},${JSON.stringify(`${kv}#delete`)},${JSON.stringify(`${bucket}#read`)},${JSON.stringify(`${bucket}#write`)},${JSON.stringify(`${bucket}#delete`)},${JSON.stringify(`${queue}#limits`)},${JSON.stringify(`${topic}#limits`)}], asyncExports:['run'], wasiShim:false });
await writeFiles(result.files, { baseDir: ${JSON.stringify(output)} });`,
		);
		await execute(process.execPath, [builder], {
			cwd: root,
			timeout: 120_000,
			maxBuffer: 2_000_000,
		});
		const driver = join(directory, "driver.mjs");
		const module = pathToFileURL(join(output, "probe.js")).href;
		await writeFile(
			driver,
			`import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createBindleKvScope } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-kv-host.ts")).href)};
import { createBindleBucketScope } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-bucket-host.ts")).href)};
import { instantiateBindleAsync, instantiateBindleMessagingStorageAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-storage-component.ts")).href)};
import { DURABLE_MESSAGING_LIMITS } from ${JSON.stringify(pathToFileURL(join(root, "../../core/kernel/dist/index.js")).href)};
import { createDurableMessagingWitHost, createDurableMessagingLimitsGrant, createDurableMessagingLifecycle } from ${JSON.stringify(pathToFileURL(join(root, "src/durable-messaging-host.ts")).href)};
import { createDurableQueueWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/durable-queue-host.ts")).href)};
import { instantiate } from ${JSON.stringify(module)};
const values = new Map();
const port = { async get(key) { return { status:'ok', value:values.get(key) }; }, async set(key,value) { values.set(key,value); return { status:'ok', value:undefined }; }, async delete(key) { values.delete(key); return { status:'ok', value:undefined }; } };
const graph = { bindleName:'shop', applicationName:'web', resources:{ web:{name:'web',kind:'web',declaredAllow:[],dependsOn:['kv','bucket']}, sessions:{name:'sessions',kind:'kv',declaredAllow:['get','set'],dependsOn:[]}, assets:{name:'assets',kind:'bucket',declaredAllow:['read','write'],dependsOn:[]} }, edges:[{from:'web',to:'sessions'},{from:'web',to:'assets'}] };
const options = {maxInFlight:2,timeoutMs:1000,verify:()=>true};
const kv = createBindleKvScope(graph,'sessions',port,options);
const bucket = createBindleBucketScope(graph,'assets',port,options);
const unused = async () => { throw new Error('unused queue operation'); };
const queueLimits = { nameBytes:128, payloadBytes:65536, attributeCount:32, attributeBytes:8192, batchSize:100, delayMs:1000, leaseMs:1000, operationWindowMs:10000, deliveryAttempts:10, retainedMessages:100, retainedReceipts:100 };
const queueHost = createDurableQueueWitHost({ limits:unused, enqueue:unused, dequeue:unused, complete:unused, release:unused, extendLease:unused },{limits:queueLimits,maxInFlight:2,timeoutMs:1000,now:()=>1000,authorize:()=>true});
const topicHost = createDurableMessagingWitHost({ limits:DURABLE_MESSAGING_LIMITS, ensureTopic:unused, ensureSubscription:unused, publish:unused, consume:unused, ack:unused, nack:unused, compact:unused, events:unused },{limitsGrant:createDurableMessagingLimitsGrant(),lifecycle:createDurableMessagingLifecycle(),authorize:()=>true});
const factory = (imports) => instantiate(async (name) => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), imports);
const digest = 'sha256:' + createHash('sha256').update(await readFile(new URL('./probe.wasm', import.meta.url))).digest('hex');
const component = { digest, imports:[${JSON.stringify(kv)},${JSON.stringify(bucket)},${JSON.stringify(queue)},${JSON.stringify(topic)}], instantiate:factory };
const started = await instantiateBindleMessagingStorageAsync(kv.wit,bucket.wit,queueHost,topicHost,{component,verify:(candidate,hosts)=>candidate.instantiate===factory && candidate.digest===digest && hosts.kv===kv.wit && hosts.bucket===bucket.wit && hosts.queue===queueHost && hosts.topics===topicHost});
if(started.status!=='started') throw new Error('startup '+started.status);
const result=await started.value.run();
if(result!=='ok:ok:7:4:available:available') throw new Error('unexpected '+result);
const selected = await instantiateBindleAsync({kv:kv.wit,bucket:bucket.wit,queue:queueHost,topics:topicHost},{component,verify:(candidate,hosts)=>candidate.instantiate===factory && candidate.digest===digest && hosts.kv===kv.wit && hosts.bucket===bucket.wit && hosts.queue===queueHost && hosts.topics===topicHost});
if(selected.status!=='started') throw new Error('selected startup '+selected.status);
const selectedResult=await selected.value.run();
if(selectedResult!=='ok:ok:7:4:available:available') throw new Error('unexpected selected '+selectedResult);
console.log('messaging-storage-component-ok');`,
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
		expect(stdout).toContain("messaging-storage-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
