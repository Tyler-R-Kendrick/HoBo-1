import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

export async function startEngine(directory: string, token: string) {
	const require = createRequire(import.meta.url);
	const rivetRequire = createRequire(require.resolve("rivetkit"));
	const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");

	const reservePort = () =>
		new Promise<[number, Server]>((resolve, reject) => {
			const server = createServer();
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (!address || !(address instanceof Object))
					reject(new Error("No TCP port assigned"));
				else resolve([address.port, server]);
			});
		});
	const ports = await Promise.all(Array.from({ length: 3 }, reservePort));
	const [enginePort, peerPort, metricsPort] = ports.map(([port]) => port);
	for (const [, server] of ports)
		await new Promise<void>((resolve) => server.close(() => resolve()));

	const logDirectory = join(directory, "log");
	const objects = join(directory, "objects");
	await mkdir(logDirectory);
	await mkdir(objects);
	const publicUrl = `http://127.0.0.1:${enginePort}`;
	const config = {
		auth: { admin_token: token },
		guard: { host: "127.0.0.1", port: enginePort },
		api_peer: { host: "127.0.0.1", port: peerPort },
		metrics: { host: "127.0.0.1", port: metricsPort },
		topology: {
			datacenter_label: 1,
			datacenters: {
				default: {
					datacenter_label: 1,
					is_leader: true,
					public_url: publicUrl,
					peer_url: `http://127.0.0.1:${peerPort}`,
				},
			},
		},
		storage: {
			log_directory: logDirectory,
			auto_provision_partitions: 1,
			balancing: { enabled: false },
			log_shard: {
				max_disk_bytes: 268435456,
				segment_bytes: 16777216,
				preallocate_segments: 1,
			},
			cold_store: { disk_cache_bytes: 0 },
			write_to_cold_after_ms: 500,
			stop_timeout_ms: 1500,
			stop_teardown_ms: 1000,
		},
		object_storage: { primary: { file_system: { path: objects } } },
		telemetry: { enabled: false },
		runtime: {
			worker_shutdown_duration: 1,
			guard_shutdown_duration: 1,
			force_shutdown_duration: 5,
		},
	};
	const configFile = join(directory, "engine.json");
	await writeFile(configFile, JSON.stringify(config));
	const engine = spawn(getEnginePath(), ["--config", configFile], {
		stdio: ["ignore", "pipe", "pipe"],
		cwd: directory,
		env: {
			PATH: process.env.PATH,
			TOKIO_WORKER_THREADS: "2",
			TMPDIR: process.env.TMPDIR,
		},
	});
	let engineLog = "";
	for (const stream of [engine.stdout, engine.stderr]) {
		stream.on("data", (chunk) => {
			engineLog = (engineLog + chunk).slice(-12000);
		});
	}
	const engineDone = once(engine, "exit");

	async function close() {
		if (engine.exitCode === null && engine.signalCode === null)
			engine.kill("SIGTERM");
		const timer = setTimeout(() => engine.kill("SIGKILL"), 5000);
		await engineDone;
		clearTimeout(timer);
	}
	try {
		const startupDeadline = Date.now() + 30_000;
		let ready = false;
		while (Date.now() < startupDeadline) {
			if (engine.exitCode !== null || engine.signalCode !== null)
				throw new Error("Rivet engine exited before becoming ready");
			try {
				const response = await fetch(publicUrl, {
					signal: AbortSignal.timeout(500),
				});
				await response.arrayBuffer();
				ready = true;
				break;
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
		if (!ready)
			throw new Error("Rivet engine did not become ready within 30 seconds");
		return { publicUrl, close, log: () => engineLog };
	} catch (error) {
		await close();
		throw new Error(engineLog, { cause: error });
	}
}
