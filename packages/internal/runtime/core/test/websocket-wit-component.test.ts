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
const jcoTranspile = requireFromWit.resolve("@bytecodealliance/jco-transpile");
const loader = join(
	root,
	"..",
	"..",
	"..",
	"..",
	"scripts",
	"lib",
	"ts-loader.mts",
);
const socketInterface = "hobo:websocket/sockets@0.1.0";
const handlerInterface = "hobo:websocket/handler@0.1.0";

it("runs asynchronous guest callbacks through the portable WebSocket host", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-websocket-component-"));
	try {
		const witPath = join(witRoot, "wit/deps/hobo-websocket/hobo-websocket.wit");
		const guest = `import { subscribe, send, broadcast } from '${socketInterface}';
export const handler = {
  async onOpen(peer) { const result = await subscribe(peer, 'room'); if (result.tag !== 'committed') return { tag: 'rejected', val: result.val }; await send(peer, { tag: 'text', val: 'ready' }); return { tag: 'handled' }; },
  async onMessage(peer, frame) { const result = await broadcast('room', frame); return result.tag === 'completed' ? { tag: 'handled' } : result.tag === 'unknown' ? { tag: 'unknown' } : { tag: 'rejected', val: result.val }; },
  async onClose() { return { tag: 'handled' }; }
};`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: ${JSON.stringify(guest)}, world: 'websocket-guest', stubWasi: true });
await writeFile(${JSON.stringify(binary)}, built.component);
const operations = ['limits', 'connect', 'send', 'subscribe', 'unsubscribe', 'broadcast', 'close'];
const callbacks = ['on-open', 'on-message', 'on-close'];
const result = await transpile(${JSON.stringify(binary)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: operations.map(op => ${JSON.stringify(socketInterface)} + '#' + op), asyncExports: callbacks.map(op => ${JSON.stringify(handlerInterface)} + '#' + op), wasiShim: false });
await writeFiles(result.files, { baseDir: ${JSON.stringify(output)} });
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
import { createWebSocketWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/websocket-wit-host.ts")).href)};
import { instantiateBindleWebSocketAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-websocket-component.ts")).href)};
import { instantiate } from ${JSON.stringify(pathToFileURL(join(output, "probe.js")).href)};
const host = createWebSocketWitHost({scope:'activation',limits:{connections:2,topicsPerConnection:2,frameBytes:100,inFlight:2,sendTimeoutMs:1000},allow:['send','subscribe','broadcast']});
const factory = imports => instantiate(async name => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), imports);
const digest = 'sha256:' + createHash('sha256').update(await readFile(new URL('./probe.wasm', import.meta.url))).digest('hex');
const started = await instantiateBindleWebSocketAsync(host.wit, { component:{digest, imports:[${JSON.stringify(socketInterface)}], instantiate:factory}, verify:(component, selected)=>component.digest===digest && component.instantiate===factory && selected===host.wit });
if(started.status!=='started') throw new Error('component did not start: '+started.status);
const component = started.value;
const messages = [];
const first = host.attach('first', {send: async frame => { messages.push(['first',frame]); return 'accepted'; }});
const second = host.attach('second', {send: async frame => { messages.push(['second',frame]); return 'unknown'; }});
if(first.kind !== 'attached' || second.kind !== 'attached') throw new Error('attach failed');
const a = host.connectionRef(first.connection), b = host.connectionRef(second.connection);
const handler = component[${JSON.stringify(handlerInterface)}] ?? component.handler;
if(!handler) throw new Error('missing handler: '+Object.keys(component));
const openA = await handler.onOpen(a,{path:'/',protocol:undefined});
const openB = await handler.onOpen(b,{path:'/',protocol:undefined});
const delivered = await handler.onMessage(a,{tag:'text',val:'hello'});
if(openA.tag!=='handled' || openB.tag!=='handled' || delivered.tag!=='handled' || messages.filter(([,frame])=>frame==='hello').length!==2) throw new Error('unexpected callbacks: '+JSON.stringify(messages));
console.log('websocket-host-component-ok');
`,
		);
		const { stdout } = await execute(
			process.execPath,
			["--import", loader, "--experimental-wasm-stack-switching", driver],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("websocket-host-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);

it("composes a native WebSocket handler with a scoped key-value port", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-websocket-kv-"));
	try {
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
		const kvInterface = "hobo:keyvalue/store@0.1.0";
		await writeFile(
			join(directory, "test.wit"),
			`package hobo:socket-test@0.1.0;\nworld socket-test { import ${socketInterface}; import ${kvInterface}; export ${handlerInterface}; }\n`,
		);
		const guest = `import { send } from '${socketInterface}';
import { get, set } from '${kvInterface}';
export const handler = {
  async onOpen(peer) { const r = await set('opened', new Uint8Array([7])); return r.tag === 'ok' ? {tag:'handled'} : {tag:'unknown'}; },
  async onMessage(peer, frame) { const r = await get('opened'); if (r.tag !== 'ok' || r.val?.[0] !== 7) return {tag:'unknown'}; await send(peer, frame); return {tag:'handled'}; },
  async onClose() { return {tag:'handled'}; }
};`;
		const binary = join(directory, "probe.wasm");
		const output = join(directory, "compiled");
		const builder = join(directory, "build.mjs");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath:${JSON.stringify(directory)}, jsSource:${JSON.stringify(guest)}, world:'socket-test', stubWasi:true });
await writeFile(${JSON.stringify(binary)}, built.component);
const socketOps = ['limits','connect','send','subscribe','unsubscribe','broadcast','close'];
const kvOps = ['get','set','delete'];
const callbacks = ['on-open','on-message','on-close'];
const result = await transpile(${JSON.stringify(binary)}, { name:'probe', instantiation:'async', asyncMode:'jspi', asyncImports:[...socketOps.map(op=>${JSON.stringify(socketInterface)}+'#'+op),...kvOps.map(op=>${JSON.stringify(kvInterface)}+'#'+op)], asyncExports:callbacks.map(op=>${JSON.stringify(handlerInterface)}+'#'+op), wasiShim:false });
await writeFiles(result.files, { baseDir:${JSON.stringify(output)} });`,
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
import { createWebSocketWitHost } from ${JSON.stringify(pathToFileURL(join(root, "src/websocket-wit-host.ts")).href)};
import { createBindleKvScope } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-kv-host.ts")).href)};
import { instantiateBindleAsync } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-storage-component.ts")).href)};
import { bindStartedWebSocketApplication } from ${JSON.stringify(pathToFileURL(join(root, "src/bindle-websocket-application.ts")).href)};
import { instantiate } from ${JSON.stringify(pathToFileURL(join(output, "probe.js")).href)};
const host = createWebSocketWitHost({scope:'activation',limits:{connections:1,topicsPerConnection:1,frameBytes:100,inFlight:1,sendTimeoutMs:1000},allow:['accept','send']});
const graph={bindleName:'chat',applicationName:'room',resources:{room:{kind:'websocket',name:'room',declaredAllow:['accept','send'],dependsOn:['kv']},store:{kind:'kv',name:'store',declaredAllow:['get','set'],dependsOn:[]}},edges:[{from:'room',to:'store'}]};
const values=new Map();
const port={async get(key){return {status:'ok',value:values.get(key)}},async set(key,value){values.set(key,value);return {status:'ok',value:undefined}},async delete(key){values.delete(key);return {status:'ok',value:undefined}}};
const kv=createBindleKvScope(graph,'store',port,{maxInFlight:1,timeoutMs:1000,verify:()=>true});
const factory=imports=>instantiate(async name=>WebAssembly.compile(await readFile(new URL('./compiled/'+name,import.meta.url))),imports);
const digest='sha256:'+createHash('sha256').update(await readFile(new URL('./probe.wasm',import.meta.url))).digest('hex');
const start=await instantiateBindleAsync({websocket:host.wit,kv:kv.wit},{component:{digest,imports:[${JSON.stringify(socketInterface)},${JSON.stringify(kvInterface)}],instantiate:factory},verify:(component,hosts)=>component.digest===digest && component.instantiate===factory && hosts.websocket===host.wit && hosts.kv===kv.wit});
const application=bindStartedWebSocketApplication(host,start,{inFlight:1,timeoutMs:1000});
if(application.status!=='started') throw new Error('application '+application.status);
const sent=[]; const attached=host.attach('peer',{send:async frame=>{sent.push(frame);return 'accepted'}});
if(attached.kind!=='attached') throw new Error('attach failed');
const peer=host.connectionRef(attached.connection);
const opened=await application.callbacks.onOpen(peer,{path:'/'});
const delivered=await application.callbacks.onMessage(peer,{tag:'text',val:'hello'});
if(opened.tag!=='handled'||delivered.tag!=='handled'||sent[0]!=='hello'||values.get('opened')?.[0]!==7) throw new Error('composed callback failed');
console.log('websocket-kv-component-ok');`,
		);
		const { stdout } = await execute(
			process.execPath,
			["--import", loader, "--experimental-wasm-stack-switching", driver],
			{ cwd: root, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("websocket-kv-component-ok");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 240_000);
