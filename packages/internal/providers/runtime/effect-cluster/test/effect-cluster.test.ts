import * as AlchemySecrets from "alchemy/Secrets";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
	createHoboClusterProviders,
	describeFleetClusterTopology,
	resolveClusterDatabaseBinding,
} from "../src/index.js";
import { createAlchemyTestHarness } from "./support/alchemy-harness.js";

describe("@hobo/runtime-effect-cluster (@alchemy.run/effect-cluster)", () => {
	it("provisions Cluster.Database.fromUrl from a redacted config secret", async () => {
		const ownerSecrets = ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				CLUSTER_DATABASE_URL:
					"postgres://cluster:redacted@db.internal:5432/hobo_cluster",
			}),
		);

		const harness = createAlchemyTestHarness({
			providers: createHoboClusterProviders(),
			stage: "staging",
			secrets: [AlchemySecrets.ProcessEnv({ disabled: true }), ownerSecrets],
		});

		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				"hobo-ci-fleet-cluster",
				Effect.gen(function* () {
					return yield* resolveClusterDatabaseBinding("CLUSTER_DATABASE_URL");
				}),
			);
			expect(deployed.outputs.hasUrl).toBe(true);
			expect(deployed.outputs.hasShardGroups).toBe(true);
			await deployed.destroy();
		});
	});

	it("validates swappable cluster topology specs across cloud pool backends", () => {
		const topology = describeFleetClusterTopology({
			stage: "prod",
			target: "cloudflare-durable-object",
			shardGroup: "ci-fleet",
			replicas: 4,
		});
		expect(topology.entities).toEqual(["StationFleetCoordinator"]);
		expect(topology.singletons).toEqual(["hobo-ci-fleet-lease-reaper"]);
		expect(topology.crons).toEqual(["hobo-ci-fleet-health-sweep"]);
		expect(() =>
			describeFleetClusterTopology({
				stage: "prod",
				target: "docker",
				replicas: 0,
			}),
		).toThrow();
	});
});
