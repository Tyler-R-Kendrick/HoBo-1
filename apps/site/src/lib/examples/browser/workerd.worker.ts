import {
	bundledBoot,
	bundledKernelUrl,
	createKernel,
	openDataDisk,
} from "unkernel/web";
import { showClass } from "../booking.js";

const source =
	"https://registry.npmjs.org/@cloudflare/workerd-linux-arm64/-/workerd-linux-arm64-1.20261208.1.tgz";
const expected =
	"da76288259030e063a736af8a114389da1dbcf8b4f48c95e656dcea94c0b4d01";
const application =
	showClass +
	`
const initial={"/early":0,"/late":0}
export default {fetch:booking}`;
const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "main", worker = (
 modules = [(name = "app.js", esModule = embed "app.js")],
 compatibilityDate = "2025-12-01",
 bindings = [(name = "SHOWS", durableObjectNamespace = "Show")],
 durableObjectNamespaces = [(className = "Show", uniqueKey = "hobo-reservations", enableSql = true)],
 durableObjectStorage = (localDisk = "state")
 )),(name = "state", disk = (path = "storage", writable = true))],
 sockets = [(name = "http", address = "127.0.0.1:8080", http = (), service = "main")]);`;

async function runtime() {
	const cache = await caches.open("hobo-workerd-v1");
	const cached = await cache.match(source);
	const result = cached ?? (await fetch(source, { credentials: "omit" }));
	if (!result.ok) throw new Error("The Cloudflare runtime download failed.");
	const buffer = await result.arrayBuffer();
	const digest = await crypto.subtle.digest("SHA-256", buffer);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	if (hex !== expected) {
		await cache.delete(source);
		throw new Error("Could not verify workerd. Try again.");
	}
	if (!cached) await cache.put(source, new Response(buffer)).catch(() => {});
	const body = new Response(buffer).body;
	if (!body) throw Error("Missing runtime archive.");
	const stream = body.pipeThrough(new DecompressionStream("gzip"));
	const tar = await new Response(stream).arrayBuffer();
	const size = parseInt(
		new TextDecoder().decode(new Uint8Array(tar, 124, 12)),
		8,
	);
	return new Uint8Array(tar, 512, size);
}
const fail = (error: Error) => self.postMessage({ error: error.message });
async function start() {
	const kernel = await WebAssembly.compileStreaming(fetch(bundledKernelUrl));
	const load = async (path: string) =>
		new Uint8Array(await (await fetch("./" + path)).arrayBuffer());
	const files = {
		workerd: await runtime(),
		"runtime.tar.xz": await load("runtime.tar.xz"),
		"root.pem": await load("root.pem"),
		"config.capnp": config,
		"app.js": application,
	};
	self.postMessage({ step: "Starting Cloudflare’s runtime in Linux…" });
	const template = bundledBoot(kernel).datadisk;
	if (!template) throw new Error("Disk template unavailable.");
	const disk = await openDataDisk({
		backend: "opfs",
		template,
		name: "hobo-bookings",
	});
	if (!disk.persistent)
		throw new Error("Allow this site to save a virtual disk.");
	const vm = await createKernel({
		kernel,
		disks: [disk],
		memoryMiB: 512,
		aslr: true,
		mounts: { "/mnt/app": files },
	});
	const run = (cmd: string) => vm.exec("sh", ["-c", cmd]);
	const init = await run(`set -e
mkdir -p /tmp/app /data/storage /etc/ssl/certs
cd /tmp/app
ln -s /data/storage storage
cp /mnt/app/root.pem /etc/ssl/certs/ca-certificates.crt
cp /mnt/app/app.js /mnt/app/config.capnp .
tar -xJf /mnt/app/runtime.tar.xz
cp /mnt/app/workerd .
chmod +x workerd lib/aarch64-linux-gnu/ld-linux-aarch64.so.1`);
	if (init.exitCode !== 0)
		throw new Error(
			"Could not prepare the virtual disk. " + init.stderr.slice(0, 90),
		);
	let stopped = false;
	void run(
		"cd /tmp/app && ./lib/aarch64-linux-gnu/ld-linux-aarch64.so.1 --library-path lib/aarch64-linux-gnu ./workerd serve config.capnp",
	).then(
		() => {
			stopped = true;
		},
		() => {
			stopped = true;
		},
	);
	const request = async (show: string, action: string) => {
		const response = await vm.fetch(
			"http://localhost:8080/" + show + "?action=" + action,
		);
		if (!response.ok) throw new Error("The booking service could not reply.");
		const { seats } = (await response.json()) as { seats: number };
		if (!Number.isInteger(seats) || seats < 0 || seats > 8)
			throw new Error("Invalid booking count.");
		return seats;
	};
	async function update(show: string, action: string) {
		const counts = [
			await request("early", show === "early" ? action : "read"),
			await request("late", show === "late" ? action : "read"),
		];
		await run("sync");
		await vm.sync();
		self.postMessage({ counts });
	}
	for (let i = 0; i < 50 && !stopped; i++) {
		await new Promise((r) => setTimeout(r, 300));
		try {
			await request("early", "read");
		} catch {
			continue;
		}
		self.onmessage = ({ data }) =>
			void update(data.show, data.action).catch(fail);
		await update("early", "read");
		return;
	}
	throw new Error("The local booking service did not start.");
}
void start().catch(fail);
