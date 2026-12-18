import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { cloudflareContainerMapper } from "../src/cloudflare-container-mapper.js";
import { createWorkerd } from "./workerd.js";

const image =
	"postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e";
const proxyImage =
	"cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8";

it.skipIf(process.env.HOBO_CLOUDFLARE_CONTAINER_EMULATOR !== "1")(
	"runs a mapped container image and routes both private ports through workerd",
	async () => {
		for (const ref of [image, proxyImage])
			execFileSync("docker", ["image", "inspect", ref], { stdio: "ignore" });
		const app = bindle("shop", (b) => ({
			worker: b.container({
				image,
				endpoints: { metrics: { port: 9090 }, http: { port: 8080 } },
				env: { MODE: "worker" },
			}),
		}));
		const mapping = mapBindleToAlchemy(
			app,
			{ container: cloudflareContainerMapper() },
			{
				assessRequirements: () => ({ status: "supported" }),
			},
		);
		const mapped = await Effect.runPromise(
			Effect.provideService(mapping, StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}) as Effect.Effect<AlchemyBindleMapping>,
		);
		const props = mapped.primary.worker?.Props;
		if (
			!props ||
			props.image !== image ||
			!Array.isArray(props.ports) ||
			!Array.isArray(props.environmentVariables)
		)
			throw new Error("mapped container properties missing");
		const ports = props.ports as Array<{ name: string; port: number }>;
		const mode = props.environmentVariables[0]?.value;
		if (
			JSON.stringify(ports) !==
				JSON.stringify([
					{ name: "http", port: 8080 },
					{ name: "metrics", port: 9090 },
				]) ||
			mode !== "worker"
		)
			throw new Error("mapped runtime configuration mismatch");
		const className = `HoboContainerProbe${randomUUID().replaceAll("-", "")}`;
		const shell = [
			...ports.map(
				({ name, port }) =>
					`while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: ${7 + name.length}\\r\\nConnection: close\\r\\n\\r\\n%s' "$MODE:${name}" | nc -l -p ${port}; done &`,
			),
			"wait",
		].join("\n");
		const script = `import { DurableObject } from 'cloudflare:workers';
export class ${className} extends DurableObject {
 async fetch() {
  const container = this.ctx.container;
  container.start({entrypoint:['/bin/sh','-c',${JSON.stringify(shell)}], enableInternet:false, env:{MODE:${JSON.stringify(mode)}}});
  try {
   const bodies = [];
   for (const port of ${JSON.stringify(ports.map(({ port }) => port))}) {
    let response;
    let last;
    for (let attempt = 0; attempt < 100; attempt++) {
     try { response = await container.getTcpPort(port).fetch('http://container/'); if (response.status === 200) break; }
     catch (error) { last = error; }
     await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!response || response.status !== 200) throw last ?? new Error('container port unavailable');
    bodies.push(await response.text());
   }
   return Response.json(bodies);
  } finally { await container.destroy(); }
 }
}
export default {fetch(request, env) { return env.HOST.get(env.HOST.idFromName('test')).fetch(request); }};`;
		const simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			containerEngine: {
				localDocker: { socketPath: "unix:/var/run/docker.sock" },
			},
			modules: true,
			script,
			durableObjects: {
				HOST: {
					className,
					useSQLite: true,
					container: { imageName: props.image },
				},
			},
		});
		try {
			const response = await simulator.dispatchFetch("http://test/");
			const body = await response.text();
			expect(response.status, body).toBe(200);
			expect(JSON.parse(body)).toEqual(["worker:http", "worker:metrics"]);
		} finally {
			try {
				await simulator.dispose();
			} finally {
				const ids = execFileSync(
					"docker",
					["ps", "-aq", "--filter", `name=workerd--${className}-`],
					{ encoding: "utf8" },
				)
					.trim()
					.split(/\s+/u)
					.filter(Boolean);
				if (ids.length > 0)
					execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
			}
		}
	},
	45_000,
);
