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
const socketInterface = "hobo:websocket/sockets@0.1.0";

it("round trips async socket identity and uncertain delivery through a component", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hobo-websocket-async-"));
	try {
		const source = await readFile(
			join(packageRoot, "wit/deps/hobo-websocket/hobo-websocket.wit"),
			"utf8",
		);
		const witPath = join(dir, "probe.wit");
		await writeFile(
			witPath,
			`${source}\nworld websocket-probe { import sockets; export run: async func() -> string; }\n`,
		);
		const guest = `import { connect, send, subscribe, broadcast } from '${socketInterface}';
export async function run() {
  const peer = { scope: 'activation-1', id: 'connection', generation: 2n };
  const outbound = await connect('wss://example.invalid');
  const joined = await subscribe(peer, 'room');
  const sent = await send(peer, { tag: 'binary', val: new Uint8Array([4, 5]) });
  const broadcasted = await broadcast('room', { tag: 'text', val: 'hello' });
  return outbound.val + ':' + joined.tag + ':' + sent.tag + ':' + broadcasted.val[0].connection.generation + ':' + broadcasted.val[0].outcome.tag;
}`;
		const binaryPath = join(dir, "probe.wasm");
		const builder = join(dir, "build.mjs");
		const out = join(dir, "compiled");
		await writeFile(
			builder,
			`import { componentize } from ${JSON.stringify(pathToFileURL(componentize).href)};
import { transpile, writeFiles } from ${JSON.stringify(pathToFileURL(jcoTranspile).href)};
import { writeFile } from 'node:fs/promises';
const built = await componentize({ witPath: ${JSON.stringify(witPath)}, jsSource: ${JSON.stringify(guest)}, world: 'websocket-probe', stubWasi: true });
await writeFile(${JSON.stringify(binaryPath)}, built.component);
const operations = ['limits', 'connect', 'send', 'subscribe', 'unsubscribe', 'broadcast', 'close'];
const output = await transpile(${JSON.stringify(binaryPath)}, { name: 'probe', instantiation: 'async', asyncMode: 'jspi', asyncImports: operations.map((operation) => ${JSON.stringify(socketInterface)} + '#' + operation), asyncExports: ['run'], wasiShim: false });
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
const unused = async () => { throw new Error('unexpected operation'); };
const port = {
  limits: unused,
  async connect() { return { tag: 'rejected', val: 'unsupported' }; },
  async subscribe(peer, topic) { if (peer.scope !== 'activation-1' || peer.generation !== 2n || topic !== 'room') throw new Error('invalid subscription'); return { tag: 'committed' }; },
  async send(peer, frame) { await new Promise((resolve) => setTimeout(resolve, 5)); if (peer.id !== 'connection' || frame.tag !== 'binary' || frame.val[1] !== 5) throw new Error('invalid frame'); return { tag: 'unknown' }; },
  async broadcast(topic, frame) { if (topic !== 'room' || frame.val !== 'hello') throw new Error('invalid broadcast'); return { tag: 'completed', val: [{ connection: { scope: 'activation-1', id: 'connection', generation: 2n }, outcome: { tag: 'unknown' } }] }; },
  unsubscribe: unused, close: unused,
};
const app = await instantiate(async (name) => WebAssembly.compile(await readFile(new URL('./compiled/' + name, import.meta.url))), { ${JSON.stringify(socketInterface)}: port, 'hobo:websocket/sockets': port });
const result = await app.run();
if (result !== 'unsupported:committed:unknown:2:unknown') throw new Error('unexpected socket response: ' + result);
console.log('websocket-component-ok');
`,
		);
		const { stdout } = await execFileAsync(
			process.execPath,
			["--experimental-wasm-stack-switching", driver],
			{ cwd: packageRoot, timeout: 60_000, maxBuffer: 2_000_000 },
		);
		expect(stdout).toContain("websocket-component-ok");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 240_000);
