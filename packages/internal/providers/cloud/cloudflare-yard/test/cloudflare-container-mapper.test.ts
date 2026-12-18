import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import {
	cloudflareBindleMappers,
	describeCloudflarePrimitiveSupport,
} from "../src/cloudflare.js";
import { cloudflareContainerMapper } from "../src/cloudflare-container-mapper.js";
import type { CloudflareBindleEntrypoint } from "../src/cloudflare-runtime.js";

const image = `registry.example/worker@sha256:${"a".repeat(64)}`;
const mapper = cloudflareContainerMapper<CloudflareBindleEntrypoint, unknown>();
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const run = (definition: ReturnType<typeof bindle>) =>
	Effect.runPromise(
		mapBindleToAlchemy(definition, { container: mapper }, requirements).pipe(
			Effect.provideService(StackContext, testStack("shop")),
		) as Effect.Effect<AlchemyBindleMapping>,
	);

describe("Cloudflare container mapping", () => {
	it("maps the image, named endpoint and environment to an Alchemy container", async () => {
		const app = bindle("shop", (b) => ({
			worker: b.container({
				image,
				endpoints: { metrics: { port: 8080 } },
				env: { MODE: "worker" },
			}),
		}));
		const result = await run(app);
		expect(result.resources).toHaveLength(1);
		expect(result.primary.worker).toMatchObject({
			Type: "Cloudflare.Container",
			Props: {
				image,
				ports: [{ name: "metrics", port: 8080 }],
				environmentVariables: [{ name: "MODE", value: "worker" }],
				network: { assignIpv4: "none", assignIpv6: "none", mode: "private" },
			},
		});
	});
	it("preserves multiple private endpoints in deterministic name order", async () => {
		const app = bindle("shop", (b) => ({
			worker: b.container({
				image,
				endpoints: { metrics: { port: 9090 }, http: { port: 8080 } },
			}),
		}));
		const result = await run(app);
		expect(result.primary.worker?.Props).toMatchObject({
			ports: [
				{ name: "http", port: 8080 },
				{ name: "metrics", port: 9090 },
			],
		});
	});
	it("maps the maximum of sixteen private endpoints", async () => {
		const endpoints = Object.fromEntries(
			Array.from({ length: 16 }, (_, index) => [
				`port-${index}`,
				{ port: 8000 + index },
			]),
		);
		const app = bindle("shop", (b) => ({
			worker: b.container({ image, endpoints }),
		}));
		const result = await run(app);
		expect(result.primary.worker?.Props.ports).toEqual(
			[0, 1, 10, 11, 12, 13, 14, 15, 2, 3, 4, 5, 6, 7, 8, 9].map((index) => ({
				name: `port-${index}`,
				port: 8000 + index,
			})),
		);
	});
	it("discloses that application binding and ingress remain unsupported", () => {
		const report = describeCloudflarePrimitiveSupport(
			[{ factory: "container", allowVerbs: [] }],
			{ container: mapper },
		);
		expect(report[0]).toMatchObject({
			status: "partial",
			bindsEntrypoint: false,
		});
		expect(report[0]?.limitations.join(" ")).toContain("application bindings");
	});
	it("refuses to map an application that depends on the unbound container", () => {
		const app = bindle("shop", (b) => {
			const worker = b.container({
				image,
				endpoints: { http: { port: 8080 } },
			});
			return {
				worker,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(worker),
			};
		});
		expect(() =>
			mapBindleToAlchemy(
				app,
				{
					...cloudflareBindleMappers({ workerModules: { web: "./worker.ts" } }),
					container: mapper,
				},
				requirements,
			),
		).toThrow("Cloudflare dependency kind is unsupported: container");
	});
	it.each([
		{
			image: "registry.example/worker:latest",
			endpoints: { metrics: { port: 8080 } },
		},
		{ image, endpoints: { metrics: { port: 8080, external: true } } },
		{ image, endpoints: { one: { port: 80 }, two: { port: 80 } } },
		{
			image,
			endpoints: { one: { port: 80 }, two: { port: 81, external: true } },
		},
		{ image, endpoints: {} },
		{
			image,
			endpoints: Object.fromEntries(
				Array.from({ length: 17 }, (_, index) => [
					`port-${index}`,
					{ port: 8000 + index },
				]),
			),
		},
		{ image, endpoints: { BAD: { port: 80 } } },
		{ image, endpoints: { metrics: { port: 65536 } } },
		{
			image,
			endpoints: { metrics: { port: 8080 } },
			env: { INVALID: "\u0000" },
		},
		{
			image,
			endpoints: { metrics: { port: 8080 } },
			env: { INVALID: "\ud800" },
		},
		{
			image,
			endpoints: { metrics: { port: 8080 } },
			env: { TOO_LARGE: "x".repeat(4097) },
		},
		{ image },
	])(
		"rejects unsupported declarations without silently dropping their meaning",
		(options) => {
			const app = bindle("shop", (b) => ({ worker: b.container(options) }));
			expect(() => run(app)).toThrow();
		},
	);
});
