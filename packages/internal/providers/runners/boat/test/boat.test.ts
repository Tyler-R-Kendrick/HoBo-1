import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as AlchemySecrets from "alchemy/Secrets";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Boat, declareBoatCiCdSnapshotAndSandbox } from "../src/index.js";
import { createAlchemyTestHarness } from "./support/alchemy-harness.js";

describe("Boat CI/CD snapshot/fork sandboxes on Alchemy", () => {
	const createdSnapshots: string[] = [];
	const deletedSnapshots: string[] = [];
	const createdSandboxes: Array<{
		readonly id: string;
		readonly provider: "boat";
		readonly snapshotName: string | undefined;
		readonly forkedFrom: string | undefined;
	}> = [];
	const deletedSandboxes: string[] = [];
	const stateRecords: NonNullable<Parameters<typeof inMemoryState>[0]> = {};

	const boatSnapshotProvider = Provider.succeed(Boat.Snapshot, {
		reconcile: ({ news }) =>
			Effect.sync(() => {
				const name = news.name ?? "boat-golden";
				const snapshotId = `boat-snap-${name}`;
				createdSnapshots.push(snapshotId);
				return {
					name,
					snapshotId,
					type: news.type ?? "default",
					sizeBytes: 1024,
					setupHash: news.run.join("|"),
				};
			}),
		delete: ({ output }) =>
			Effect.sync(() => {
				if (output?.snapshotId !== undefined) {
					deletedSnapshots.push(output.snapshotId);
				}
			}),
	});

	const boatSandboxProvider = Provider.succeed(Boat.Sandbox, {
		reconcile: ({ news }) =>
			Effect.sync(() => {
				const sandboxId = `boat-sbx-${news.name ?? "ci"}`;
				createdSandboxes.push({
					id: sandboxId,
					provider: "boat",
					snapshotName: news.snapshot?.name,
					forkedFrom: undefined,
				});
				return {
					sandboxId,
					name: news.name ?? "ci",
					type: news.type ?? "default",
					state: "ready" as const,
					setupStatus: "done" as const,
					autoStopSeconds: 300,
					snapshots: news.snapshots ?? true,
					noEnv: news.noEnv ?? true,
					monitoring: news.monitoring ?? true,
					environment: "base",
					snapshot: news.snapshot?.name,
					snapshotSetupHash: news.snapshot?.setupHash,
					subdomain: undefined,
					urls: {},
					labels: {},
				};
			}),
		delete: ({ output }) =>
			Effect.sync(() => {
				if (output !== undefined) deletedSandboxes.push(output.sandboxId);
			}),
	});

	const providers = Layer.mergeAll(boatSnapshotProvider, boatSandboxProvider);
	const secrets = [AlchemySecrets.ProcessEnv({ disabled: true })];

	const harness = createAlchemyTestHarness({
		providers,
		state: inMemoryState(stateRecords),
		stage: "test-cicd-sandboxes",
		secrets,
	});

	const stack = Stack(
		"cicd-boat-sandboxes",
		{
			providers,
			state: harness.state,
			secrets: [...secrets],
		},
		Effect.gen(function* () {
			const boatRun = yield* declareBoatCiCdSnapshotAndSandbox({
				snapshot: {
					id: "BoatGolden",
					name: "hobo-ci-golden",
					setupCommands: ["git clone repo ~/repo", "pnpm install"],
				},
				sandbox: {
					id: "BoatPrSandbox",
					name: "pr-42-boat",
					noEnv: true,
				},
			});
			return {
				boatSnapshot: boatRun.snapshotName,
				boatSandboxId: boatRun.sandboxId,
			};
		}),
	);

	let outputs: {
		readonly boatSnapshot: string;
		readonly boatSandboxId: string;
	};

	beforeAll(async () => {
		outputs = await harness.deploy(stack);
	});

	afterAll(async () => {
		await harness.destroy(stack);
	});

	it("builds a golden snapshot and forks an isolated CI/CD sandbox from it", () => {
		expect(outputs).toEqual({
			boatSnapshot: "hobo-ci-golden",
			boatSandboxId: "boat-sbx-pr-42-boat",
		});
		expect(createdSandboxes).toEqual([
			{
				id: "boat-sbx-pr-42-boat",
				provider: "boat",
				snapshotName: "hobo-ci-golden",
				forkedFrom: undefined,
			},
		]);
		expect(createdSnapshots).toEqual(["boat-snap-hobo-ci-golden"]);
	});

	it("deletes the sandbox and snapshot when the stack is destroyed", async () => {
		await harness.destroy(stack);
		expect(deletedSandboxes).toEqual(["boat-sbx-pr-42-boat"]);
		expect(deletedSnapshots).toEqual(["boat-snap-hobo-ci-golden"]);
		outputs = await harness.deploy(stack);
	});
});
