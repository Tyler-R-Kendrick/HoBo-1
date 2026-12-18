import { execFile, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { ceremonyProcessEnv } from "./smoke-env.js";
import { startTlsWorld } from "./tls-world.js";

it("passes the synthetic proxy to the child without runner endpoints", () => {
	const env = ceremonyProcessEnv({
		PATH: process.env.PATH,
		XDG_CONFIG_HOME: "/tmp/hobo-smoke-config",
		HTTP_PROXY: "http://127.0.0.1:4321",
		HTTPS_PROXY: "http://127.0.0.1:4321",
		NODE_EXTRA_CA_CERTS: "/tmp/hobo-smoke-ca.pem",
		OTEL_EXPORTER_OTLP_ENDPOINT: "http://telemetry.invalid:4318",
		ACTIONS_ID_TOKEN_REQUEST_URL: "http://runner.invalid:8378/token",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-runner-token",
		ACTIONS_RUNTIME_URL: "http://runner.invalid:8378/runtime",
		ACTIONS_CACHE_URL: "http://runner.invalid:8378/cache",
		TURBO_API: "http://runner.invalid:8378",
		TURBO_TOKEN: "synthetic-cache-token",
		NODE_OPTIONS: "--require=runner-instrumentation",
		HOBO_OWNER_FORM_WAIT_MS: "1",
		HOBO_NODE_OPTIONS: "--max-old-space-size=2356",
	});
	const child = spawnSync(
		process.execPath,
		[
			"-e",
			`process.stdout.write(JSON.stringify({
  proxy: process.env.HTTPS_PROXY,
  ca: process.env.NODE_EXTRA_CA_CERTS,
  hoboHome: process.env.HOBO_HOME,
  state: process.env.XDG_STATE_HOME,
  useProxy: process.env.NODE_USE_ENV_PROXY,
  cache: process.env.TURBO_CACHE,
  turboTelemetry: process.env.TURBO_TELEMETRY_DISABLED,
  heapOptions: process.env.HOBO_NODE_OPTIONS,
  formWait: process.env.HOBO_OWNER_FORM_WAIT_MS,
  runnerEndpoints: ['OTEL_EXPORTER_OTLP_ENDPOINT', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_RUNTIME_URL', 'ACTIONS_CACHE_URL', 'TURBO_API', 'TURBO_TOKEN', 'NODE_OPTIONS'].filter(key => process.env[key] !== undefined),
}))`,
		],
		{ env, encoding: "utf8", timeout: 10_000 },
	);
	expect(child.error).toBeUndefined();
	expect(child.status, child.stderr).toBe(0);
	expect(JSON.parse(child.stdout)).toEqual({
		proxy: "http://127.0.0.1:4321",
		ca: "/tmp/hobo-smoke-ca.pem",
		hoboHome: "/tmp/hobo-smoke-config/hobo",
		state: "/tmp/hobo-smoke-config/state",
		useProxy: "1",
		cache: "local:rw",
		turboTelemetry: "1",
		heapOptions: "--max-old-space-size=2356",
		formWait: "1",
		runnerEndpoints: [],
	});
});

it("requires a synthetic config directory", () => {
	expect(() => ceremonyProcessEnv({})).toThrow(
		"A synthetic config directory is required.",
	);
});

it("routes the child process through the synthetic HTTP proxy", async () => {
	const requests: string[] = [];
	const inner = createServer((request, response) => {
		requests.push(request.url ?? "");
		response.writeHead(200, { connection: "close" }).end("synthetic-proxy");
	});
	const proxy = createServer((_request, response) =>
		response.writeHead(403).end(),
	);
	proxy.on("connect", (request, socket) => {
		requests.push(`CONNECT ${request.url ?? ""}`);
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		inner.emit("connection", socket);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	try {
		const address = proxy.address() as AddressInfo;
		const env = ceremonyProcessEnv({
			PATH: process.env.PATH,
			XDG_CONFIG_HOME: "/tmp/hobo-smoke-config",
			HTTP_PROXY: `http://127.0.0.1:${address.port}`,
			NO_PROXY: "",
		});
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"-e",
				`fetch('http://synthetic.invalid/resource', { signal: AbortSignal.timeout(5000) }).then(response => response.text()).then(text => process.stdout.write(text))`,
			],
			{ env, timeout: 10_000 },
		);
		expect(stdout).toBe("synthetic-proxy");
		expect(requests).toEqual(["CONNECT synthetic.invalid:80", "/resource"]);
	} finally {
		inner.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			proxy.close((error) => (error ? reject(error) : resolve())),
		);
	}
});

it("reaches a synthetic HTTPS provider through the inspecting proxy", async () => {
	const world = await startTlsWorld({
		"provider.example": (_request, response) => {
			response.end("provider-ok");
		},
	});
	try {
		const env = ceremonyProcessEnv({
			PATH: process.env.PATH,
			XDG_CONFIG_HOME: "/tmp/hobo-smoke-config",
			HTTPS_PROXY: world.proxyUrl,
			NO_PROXY: "",
			NODE_EXTRA_CA_CERTS: world.caBundle,
			ACTIONS_RUNTIME_URL: "http://runner.invalid:8378",
		});
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"-e",
				`fetch('https://provider.example/resource', { signal: AbortSignal.timeout(5000) }).then(response => response.text()).then(text => process.stdout.write(text))`,
			],
			{ env, timeout: 10_000 },
		);
		expect(stdout).toBe("provider-ok");
		expect(world.requests).toEqual(["provider.example GET /resource"]);
		expect(world.blocked).toEqual([]);
	} finally {
		await world.close();
		rmSync(dirname(world.caBundle), { recursive: true, force: true });
	}
});
