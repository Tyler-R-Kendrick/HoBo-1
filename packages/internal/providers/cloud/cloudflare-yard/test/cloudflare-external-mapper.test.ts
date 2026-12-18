import { fileURLToPath } from "node:url";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { createAlchemyTestHarness } from "@hobo/iac-alchemy/test-harness";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { application } from "./fixtures/cloudflare-external-worker.js";
import { createWorkerd } from "./workerd.js";

it.each([true, false])(
	"checks the external connection before the Worker (available=%s)",
	async (available) => {
		let checks = 0;
		let reconciles = 0;
		/* oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type */
		let bindings: Record<string, unknown> | undefined;
		const external = existingExternalConnection("Example.Catalog", {
			timeoutMs: 3000,
			verify: (claim) =>
				claim.resourceName === "catalog" &&
				claim.configuration.endpoints?.api === "https://catalog.example/v1",
			check: Effect.sync(() => {
				checks++;
				if (!available) throw new Error("unavailable");
			}),
		});
		/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
		const workerResource = Worker as never;
		/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
		const stub = Provider.succeed<Worker>(workerResource, {
			reconcile: ({ news }) =>
				Effect.sync(() => {
					expect(checks).toBe(1);
					reconciles++;
					bindings = news.env;
					return {
						workerId: "web",
						workerName: "web",
						namespace: "test",
						logpush: false,
						url: "https://worker.example",
						urls: [],
						domain: { name: "worker.example", aliases: [], redirects: [] },
						tags: [],
						durableObjectNamespaces: {},
						accountId: "account",
						routes: [],
						crons: [],
					};
				}),
			delete: () => Effect.void,
		});
		const providers = Layer.merge(
			external.providers(),
			Layer.effect(Providers, Provider.collection([Worker])).pipe(
				Layer.provide(stub),
			),
		);
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-external-worker.ts", import.meta.url),
		);
		const program = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: main },
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "test:external",
						verify: () => true,
					},
				}),
				external: external.mapping,
			},
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const harness = createAlchemyTestHarness({ providers });
		await harness.withProviderSession(async (session) => {
			const deploy = () =>
				session.deploy("external-app", program.pipe(Effect.map(() => ({}))));
			if (!available) {
				await expect(deploy()).rejects.toThrow();
				expect(reconciles).toBe(0);
				return;
			}
			const result = await deploy();
			expect(reconciles).toBe(1);
			expect(bindings).toEqual({
				HOBO_RESOURCE_0: [
					true,
					'[{"name":"api","url":"https://catalog.example/v1"}]',
				],
			});
			const bundle = await build({
				entryPoints: [main],
				bundle: true,
				write: false,
				format: "esm",
				platform: "browser",
				external: ["node:*"],
			});
			const source = bundle.outputFiles[0]?.text;
			if (!source || !bindings)
				throw new Error("Worker bundle or bindings missing");
			const simulator = createWorkerd({
				compatibilityDate: "2026-01-01",
				compatibilityFlags: ["nodejs_compat"],
				modules: [{ type: "ESModule", path: "app.mjs", contents: source }],
				bindings: Schema.decodeUnknownSync(
					Schema.Record(Schema.String, Schema.MutableJson),
				)(bindings),
			});
			try {
				const response = await simulator.dispatchFetch(
					"https://worker.example/",
				);
				expect(await response.json()).toEqual({
					api: "https://catalog.example/v1",
				});
			} finally {
				await simulator.dispose();
			}
			await result.destroy();
			expect(checks).toBe(1);
		});
	},
	120_000,
);
