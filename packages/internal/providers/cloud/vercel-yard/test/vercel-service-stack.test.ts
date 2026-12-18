import { createOwnerStoreSecretProvider } from "@hobo/iac-alchemy/environments";
import { createAlchemyTestHarness } from "@hobo/iac-alchemy/test-harness";
import * as AlchemySecrets from "alchemy/Secrets";
import * as Effect from "effect/Effect";
import { beforeAll, describe, expect, it } from "vitest";
import setup from "../../../iac/alchemy/test/alchemy-home.setup.js";
import {
	declareVercelServiceStack,
	type VercelCloudApiClient,
	VercelCloudProviders,
} from "../src/provider/index.js";

beforeAll(() => setup());

describe("@hobo/yard-vercel/provider native service stack", () => {
	it("deploys an intentionally unlinked-Git Vercel service stack via Alchemy Test harness and cleans up on destroy", async () => {
		const events: string[] = [];
		const client: VercelCloudApiClient = {
			upsertProject: async (input) => {
				expect(input.gitLink).toBe("disabled");
				expect(input.authorizationHeader).toBe("Bearer vercel-synthetic-key");
				events.push(`project:upsert:${input.name}`);
				return { projectId: `prj_${input.name}` };
			},
			deleteProject: async (input) => {
				events.push(`project:delete:${input.projectId}`);
			},
			deployService: async (input) => {
				events.push(`deploy:${input.serviceName}:${input.artifactDigest}`);
				return {
					deploymentId: `dpl_${input.serviceName}_1`,
					url: `https://${input.serviceName}.vercel.example.test`,
					state: "READY" as const,
				};
			},
			deleteDeployment: async (input) => {
				events.push(`deploy:delete:${input.deploymentId}`);
			},
			assignAlias: async (input) => {
				events.push(`alias:assign:${input.domain}`);
				return {
					aliasId: `als_${input.domain}`,
					url: `https://${input.domain}`,
				};
			},
			removeAlias: async (input) => {
				events.push(`alias:remove:${input.aliasId}`);
			},
		};

		const ownerSecrets = createOwnerStoreSecretProvider({
			keys: {
				VERCEL_DEPLOY_KEY: "owner://VERCEL_DEPLOY_KEY",
			},
			resolveCredential: async (locator) => {
				if (locator === "owner://VERCEL_DEPLOY_KEY") {
					return "vercel-synthetic-key";
				}
				throw new Error(`unknown locator ${locator}`);
			},
		});

		const harness = createAlchemyTestHarness({
			providers: VercelCloudProviders({ client }),
			stage: "prod",
			secrets: [AlchemySecrets.ProcessEnv({ disabled: true }), ownerSecrets],
		});

		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				"hobo-ci-relay-vercel",
				Effect.gen(function* () {
					return yield* declareVercelServiceStack({
						projectId: "HoboRelay",
						projectName: "hobo-ci-relay",
						serviceName: "ci-relay",
						artifactDigest: "sha256:abc123",
						domain: "relay.hobo.example.test",
						credentialConfigKey: "VERCEL_DEPLOY_KEY",
					});
				}),
			);
			expect(deployed.outputs.provider).toBe("vercel");
			expect(deployed.outputs.gitLink).toBe("disabled");
			expect(deployed.outputs.url).toBe("https://relay.hobo.example.test");
			await deployed.destroy();
		});

		expect(events).toEqual([
			"project:upsert:hobo-ci-relay",
			"deploy:ci-relay:sha256:abc123",
			"alias:assign:relay.hobo.example.test",
			"alias:remove:als_relay.hobo.example.test",
			"deploy:delete:dpl_ci-relay_1",
			"project:delete:prj_hobo-ci-relay",
		]);
	});
});
