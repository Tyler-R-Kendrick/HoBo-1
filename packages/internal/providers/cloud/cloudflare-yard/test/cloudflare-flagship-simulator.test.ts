import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { App, AppProviderLocal } from "@alchemy.run/cloudflare/Flagship/App";
import { Flag, FlagProviderLocal } from "@alchemy.run/cloudflare/Flagship/Flag";
import { layerRuntime, Runtime } from "@alchemy.run/cloudflare-runtime/core";
import * as LocalFlagship from "@alchemy.run/cloudflare-runtime/core/bindings/flagship";
import { Credentials } from "@distilled.cloud/cloudflare/Credentials";
import { NodeServices } from "@effect/platform-node";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { evaluate } from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { noopSession } from "alchemy/Report";
import { ResourceContext } from "alchemy/ResourceContext";
import { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { application } from "./fixtures/cloudflare-flagship-app.js";

it("reconciles mapped Flagship resources and routes evaluations through Alchemy's local simulator", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-flagship-simulator-"));
	try {
		const stack = {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		};
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				application,
				cloudflareBindleMappers({
					workerModules: {
						web: fileURLToPath(
							new URL("./fixtures/cloudflare-flagship-app.ts", import.meta.url),
						),
					},
					flagshipFlags: [
						{
							bindleName: "shop",
							resourceName: "checkout",
							enabled: true,
							defaultValue: true,
							rules: [
								{
									priority: 10,
									attribute: "region",
									equals: "west",
									value: true,
								},
								{
									priority: 1,
									attribute: "region",
									equals: "west",
									value: false,
								},
							],
						},
					],
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "test:flagship",
						verify: () => true,
					},
				}),
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const app = mapped.resources.find(
			(resource) => resource.Type === App.Type,
		) as App | undefined;
		const flag = mapped.resources.find(
			(resource) => resource.Type === Flag.Type,
		) as Flag | undefined;
		if (!app || !flag) throw new Error("mapped Flagship resources missing");
		expect(mapped.primary.web?.Props).toMatchObject({
			env: { HOBO_RESOURCE_0: app },
		});
		const layer = Layer.mergeAll(
			NodeServices.layer,
			SecureRandom.layerWebCrypto,
			Layer.succeed(AlchemyContext, {
				dotAlchemy: directory,
				dev: true,
				adopt: false,
			}),
			Layer.succeed(Stack, stack),
			Layer.succeed(Stage, "test"),
		);
		const context = (resource: App | Flag) => ({
			logicalId: resource.LogicalId,
			fqn: resource.FQN,
			instanceId: "12345678901234567890123456789012",
			type: resource.Type,
		});
		const run = <T>(effect: Effect.Effect<T, unknown, never>) =>
			Effect.runPromise(Effect.provide(effect, layer));
		const appOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<App>(App.Type);
				return yield* provider.reconcile({
					id: app.LogicalId,
					fqn: app.FQN,
					instanceId: context(app).instanceId,
					session: noopSession,
					bindings: [],
					news: app.Props,
					olds: undefined,
					output: undefined,
				});
			}).pipe(
				Effect.provide(AppProviderLocal()),
				Effect.provideService(ResourceContext, context(app)),
			) as Effect.Effect<App["Attributes"], unknown, never>,
		);
		const props = await run(
			evaluate(flag.Props, { [app.FQN]: appOutput }) as Effect.Effect<
				Flag["Props"],
				unknown,
				never
			>,
		);
		const flagOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<Flag>(Flag.Type);
				return yield* provider.reconcile({
					id: flag.LogicalId,
					fqn: flag.FQN,
					instanceId: context(flag).instanceId,
					session: noopSession,
					bindings: [],
					news: props,
					olds: undefined,
					output: undefined,
				});
			}).pipe(
				Effect.provide(FlagProviderLocal()),
				Effect.provideService(ResourceContext, context(flag)),
			) as Effect.Effect<Flag["Attributes"], unknown, never>,
		);
		const bundle = await build({
			entryPoints: [
				fileURLToPath(
					new URL("./fixtures/cloudflare-flagship-app.ts", import.meta.url),
				),
			],
			bundle: true,
			platform: "browser",
			format: "esm",
			external: ["node:*", "cloudflare:*"],
			write: false,
		});
		const content = bundle.outputFiles[0]?.text;
		if (!content) throw new Error("Worker bundle missing");
		const runtimeLayer = layerRuntime({
			api: { accountId: appOutput.accountId },
			storage: { directory: join(directory, "local") },
		}).pipe(
			Layer.provideMerge(
				Layer.mergeAll(
					NodeServices.layer,
					FetchHttpClient.layer,
					Layer.succeed(
						Credentials,
						Effect.die("remote bindings are unavailable in this local test"),
					),
				),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* Runtime;
					const url = yield* runtime.start({
						name: "hobo-flagship-simulator",
						compatibilityDate: "2026-01-01",
						compatibilityFlags: ["nodejs_compat"],
						modules: [{ name: "main.js", type: "ESModule", content }],
						bindings: [
							LocalFlagship.local({
								binding: "HOBO_RESOURCE_0",
								appId: appOutput.appId,
							}),
						],
					});
					const request = (region: string) =>
						fetch(new URL(`?region=${region}`, url)).then(async (response) => {
							const body = await response.json();
							expect(response.status).toBe(200);
							return body;
						});
					expect(yield* Effect.promise(() => request("west"))).toEqual({
						tag: "evaluated",
						val: {
							value: false,
							variant: "disabled",
							reason: "TARGETING_MATCH",
						},
					});
					expect(yield* Effect.promise(() => request("east"))).toEqual({
						tag: "evaluated",
						val: { value: true, variant: "enabled", reason: "DEFAULT" },
					});
					const disabledProps = { ...props, enabled: false };
					const disabledOutput = yield* Effect.promise(() =>
						run(
							Effect.gen(function* () {
								const provider = yield* Provider.Provider<Flag>(Flag.Type);
								return yield* provider.reconcile({
									id: flag.LogicalId,
									fqn: flag.FQN,
									instanceId: context(flag).instanceId,
									session: noopSession,
									bindings: [],
									news: disabledProps,
									olds: props,
									output: flagOutput,
								});
							}).pipe(
								Effect.provide(FlagProviderLocal()),
								Effect.provideService(ResourceContext, context(flag)),
							) as Effect.Effect<Flag["Attributes"], unknown, never>,
						),
					);
					expect(yield* Effect.promise(() => request("west"))).toEqual({
						tag: "evaluated",
						val: { value: true, variant: "enabled", reason: "DISABLED" },
					});
					yield* Effect.promise(() =>
						run(
							Effect.gen(function* () {
								const provider = yield* Provider.Provider<Flag>(Flag.Type);
								return yield* provider.delete({
									id: flag.LogicalId,
									fqn: flag.FQN,
									instanceId: context(flag).instanceId,
									session: noopSession,
									bindings: [],
									olds: disabledProps,
									output: disabledOutput,
								});
							}).pipe(
								Effect.provide(FlagProviderLocal()),
								Effect.provideService(ResourceContext, context(flag)),
							) as Effect.Effect<void, unknown, never>,
						),
					);
					expect(yield* Effect.promise(() => request("west"))).toEqual({
						tag: "fallback",
						val: { value: false, reason: "ERROR", errorCode: "FLAG_NOT_FOUND" },
					});
				}).pipe(Effect.provide(runtimeLayer)),
			),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 60_000);
