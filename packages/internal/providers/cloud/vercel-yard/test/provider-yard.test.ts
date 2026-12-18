import { createAlchemyTestHarness } from "@hobo/iac-alchemy/test-harness";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { yard as yardCatalog } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeAll, describe, expect, it } from "vitest";
import setup from "../../../iac/alchemy/test/alchemy-home.setup.js";
import { relayServiceOf, VercelYardRuntime, Yard } from "../src/index.js";
import type { VercelCloudProviderOptions } from "../src/provider/index.js";

beforeAll(() => setup());

describe("Vercel Yard", () => {
	it("builds the hosted service through its native resolver and keeps provider operations on the imported mapping", () => {
		const yard = Yard({ name: "checkout-production" });
		const service = relayServiceOf(yard);
		expect(service).toBe(yard.mappings.service);
		expect(service?.resourceTypes).toEqual(["Hobo.VercelServiceDeployment"]);
		expect(
			Effect.isEffect(
				service?.build({
					declaration: { name: "hello" },
					entrypoint: {
						projectId: "prj-test",
						serviceName: "hello",
						artifactDigest: "sha256:test",
					},
				}),
			),
		).toBe(true);
		expect(Layer.isLayer(yard.providers())).toBe(true);
	});

	it("resolves the service endpoint and releases the same deployment through the real Alchemy provider layer", async () => {
		const events: string[] = [];
		const unexpected = async () => {
			throw new Error("unexpected provider call");
		};
		const runtime: VercelCloudProviderOptions = {
			resolveCredential: async (locator) => {
				expect(locator).toBe("owner://DEPLOY");
				return "synthetic";
			},
			client: {
				upsertProject: unexpected,
				deleteProject: unexpected,
				assignAlias: unexpected,
				removeAlias: unexpected,
				deployService: async (input) => {
					events.push(input.serviceName);
					return {
						deploymentId: "deployment-7",
						url: "https://checkout.example.test",
						state: "READY",
					};
				},
				deleteDeployment: async (input) => {
					events.push(input.deploymentId);
				},
			},
		};
		const yard = Yard({ name: "configured-relay" });
		const harness = createAlchemyTestHarness({
			providers: yard
				.providers()
				.pipe(Layer.provide(Layer.succeed(VercelYardRuntime, runtime))),
		});
		await harness.withProviderSession(async (session) => {
			const deployment = await session.deploy(
				"relay",
				Effect.gen(function* () {
					const { primary } = yield* yard.mappings.service.build({
						declaration: { name: "checkout" },
						entrypoint: {
							projectId: "project-7",
							serviceName: "checkout",
							artifactDigest: "sha256:abc",
							credentialLocator: "owner://DEPLOY",
						},
					});
					return { url: primary.url };
				}),
			);
			expect(deployment.outputs.url).toBe("https://checkout.example.test");
			await deployment.destroy();
		});
		expect(events).toEqual(["checkout", "deployment-7"]);
	});

	it("refuses a matching catalog label and a copied capability when authorizing the relay client", () => {
		const vendor = Yard();
		const other = configureYard(yardCatalog("vercel", { provider: "vercel" }), {
			mappings: { service: { ...vendor.mappings.service } },
			providers: vendor.providers,
		});
		expect(relayServiceOf(other)).toBeUndefined();
		expect(relayServiceOf(undefined)).toBeUndefined();
	});
});
