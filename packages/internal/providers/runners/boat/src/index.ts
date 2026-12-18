import * as Boat from "@alchemy.run/boat";
import * as Effect from "effect/Effect";

export interface BoatGoldenSnapshotSpec {
	readonly id: string;
	readonly name: string;
	readonly setupCommands: readonly string[];
	readonly cwd?: string;
	readonly size?: Boat.SandboxType;
}

export interface BoatForkSandboxSpec {
	readonly id: string;
	readonly name: string;
	readonly noEnv?: boolean;
	readonly autoStopSeconds?: number;
}

export interface BoatCiCdSandboxInput {
	readonly snapshot: BoatGoldenSnapshotSpec;
	readonly sandbox: BoatForkSandboxSpec;
}

export interface BoatCiCdSandboxPlan {
	readonly snapshot: {
		readonly name: string;
		readonly run: readonly string[];
		readonly cwd?: string;
		readonly type?: Boat.SandboxType;
	};
	readonly sandbox: {
		readonly name: string;
		readonly noEnv: boolean;
		readonly snapshots: true;
		readonly autoStop: `${number} seconds`;
	};
}

export function planBoatCiCdSandbox(
	input: BoatCiCdSandboxInput,
): BoatCiCdSandboxPlan {
	return {
		snapshot: {
			name: input.snapshot.name,
			run: [...input.snapshot.setupCommands],
			...(input.snapshot.cwd !== undefined
				? { cwd: input.snapshot.cwd }
				: undefined),
			...(input.snapshot.size !== undefined
				? { type: input.snapshot.size }
				: undefined),
		},
		sandbox: {
			name: input.sandbox.name,
			noEnv: input.sandbox.noEnv ?? true,
			snapshots: true,
			autoStop: `${input.sandbox.autoStopSeconds ?? 300} seconds`,
		},
	};
}

export function declareBoatCiCdSnapshotAndSandbox(input: BoatCiCdSandboxInput) {
	const plan = planBoatCiCdSandbox(input);
	return Effect.gen(function* () {
		const golden = yield* Boat.Snapshot(input.snapshot.id, {
			...plan.snapshot,
			run: [...plan.snapshot.run],
		});
		const sandbox = yield* Boat.Sandbox(input.sandbox.id, {
			...plan.sandbox,
			snapshot: golden,
		});
		return {
			engine: "boat" as const,
			snapshotName: golden.name,
			sandboxId: sandbox.sandboxId,
		};
	});
}

export { Boat };
