import { inMemoryState, Stack } from "alchemy";
import * as AlchemySecrets from "alchemy/Secrets";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	Agent37Sandbox,
	Agent37SandboxProvider,
	Agent37Snapshot,
	Agent37SnapshotProvider,
	declareAgent37CiCdSnapshotAndSandbox,
} from "../src/alchemy/index.js";
import { createAlchemyTestHarness } from "./support/alchemy-harness.js";

describe("Agent37 CI/CD snapshot/fork sandboxes on Alchemy", () => {
	const createdSnapshots: string[] = [];
	const deletedSnapshots: string[] = [];
	const createdSandboxes: Array<{
		readonly id: string;
		readonly provider: "agent37";
		readonly snapshotName: string | undefined;
		readonly forkedFrom: string | undefined;
	}> = [];
	const deletedSandboxes: string[] = [];
	const agent37Secret = "ephemeral-agent37-sandbox-key-7788";
	const stateRecords: NonNullable<Parameters<typeof inMemoryState>[0]> = {};

	const agent37Client = {
		async buildSnapshot(input: {
			readonly name: string;
			readonly setupHash: string;
		}) {
			const snapshotId = `a37-snap-${input.name}-${input.setupHash.slice(0, 8)}`;
			createdSnapshots.push(snapshotId);
			return { snapshotId };
		},
		async deleteSnapshot(input: { readonly snapshotId: string }) {
			deletedSnapshots.push(input.snapshotId);
		},
		async createSandbox(input: {
			readonly name: string;
			readonly snapshotName: string | undefined;
			readonly forkFromSandboxId: string | undefined;
		}) {
			const sandboxId = `a37-sbx-${input.name}`;
			createdSandboxes.push({
				id: sandboxId,
				provider: "agent37",
				snapshotName: input.snapshotName,
				forkedFrom: input.forkFromSandboxId,
			});
			return {
				sandboxId,
				endpointUrl: `https://${sandboxId}.agent37.invalid`,
				state: "ready" as const,
			};
		},
		async execSandbox() {
			return { exitCode: 0, stdout: "ok" };
		},
		async deleteSandbox(input: { readonly sandboxId: string }) {
			deletedSandboxes.push(input.sandboxId);
		},
	};

	const providers = Layer.mergeAll(
		Agent37SnapshotProvider({ client: agent37Client }),
		Agent37SandboxProvider({ client: agent37Client }),
	);

	const secrets = [
		AlchemySecrets.ProcessEnv({ disabled: true }),
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({ AGENT37_API_KEY: agent37Secret }),
		),
	];

	const harness = createAlchemyTestHarness({
		providers,
		state: inMemoryState(stateRecords),
		stage: "test-cicd-sandboxes",
		secrets,
	});

	const stack = Stack(
		"cicd-agent37-sandboxes",
		{
			providers,
			state: harness.state,
			secrets: [...secrets],
		},
		Effect.gen(function* () {
			const agent37Run = yield* declareAgent37CiCdSnapshotAndSandbox({
				snapshot: {
					id: "Agent37Golden",
					name: "hobo-ci-golden",
					setupCommands: ["git clone repo ~/repo", "pnpm install"],
					region: "us",
				},
				sandbox: {
					id: "Agent37PrSandbox",
					name: "pr-42-agent37",
					noEnv: true,
					labels: ["hobo-fleet", "agent37", "ci-fork"],
				},
			});
			return {
				agent37Snapshot: agent37Run.snapshotName,
				agent37SandboxId: agent37Run.sandboxId,
			};
		}),
	);

	let outputs: {
		readonly agent37Snapshot: string;
		readonly agent37SandboxId: string;
	};

	beforeAll(async () => {
		outputs = await harness.deploy(stack);
	});

	afterAll(async () => {
		await harness.destroy(stack);
	});

	it("builds a golden snapshot and forks an isolated CI/CD sandbox without persisting secrets", () => {
		expect(outputs).toEqual({
			agent37Snapshot: "hobo-ci-golden",
			agent37SandboxId: "a37-sbx-pr-42-agent37",
		});
		expect(
			createdSandboxes.map((entry) => ({
				provider: entry.provider,
				snapshotName: entry.snapshotName,
			})),
		).toEqual([{ provider: "agent37", snapshotName: "hobo-ci-golden" }]);
		expect(JSON.stringify(stateRecords)).not.toContain(agent37Secret);
	});

	it("supports incremental snapshot caching and live sandbox forks in provider sessions", async () => {
		await harness.withProviderSession(async (session) => {
			const beforeSnapCount = createdSnapshots.length;
			const first = await session.deploy(
				"agent37-fork-session",
				Effect.gen(function* () {
					const snap = yield* Agent37Snapshot("GoldenBase", {
						name: "warm-base",
						run: ["pnpm fetch"],
					});
					const parent = yield* Agent37Sandbox("ParentBox", {
						name: "parent-box",
						snapshot: snap,
					});
					const fork = yield* Agent37Sandbox("ForkBox", {
						name: "fork-box",
						snapshot: snap,
						forkFromSandboxId: "a37-sbx-parent-box",
					});
					return {
						snapHash: snap.setupHash,
						parentId: parent.sandboxId,
						forkId: fork.sandboxId,
						forkedFrom: fork.forkedFrom,
					};
				}),
			);
			expect(first.outputs.forkedFrom).toBe("a37-sbx-parent-box");
			expect(createdSnapshots.length).toBe(beforeSnapCount + 1);
			await first.destroy();
			expect(deletedSandboxes).toContain("a37-sbx-fork-box");
			expect(deletedSandboxes).toContain("a37-sbx-parent-box");
		});
	});
});
