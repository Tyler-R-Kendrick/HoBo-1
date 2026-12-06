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

export function declareBoatCiCdSnapshotAndSandbox(input: {
	readonly snapshot: BoatGoldenSnapshotSpec;
	readonly sandbox: BoatForkSandboxSpec;
}) {
	return Effect.gen(function* () {
		const golden = yield* Boat.Snapshot(input.snapshot.id, {
			name: input.snapshot.name,
			run: [...input.snapshot.setupCommands],
			...(input.snapshot.cwd !== undefined
				? { cwd: input.snapshot.cwd }
				: undefined),
			...(input.snapshot.size !== undefined
				? { type: input.snapshot.size }
				: undefined),
		});
		const sandbox = yield* Boat.Sandbox(input.sandbox.id, {
			name: input.sandbox.name,
			snapshot: golden,
			noEnv: input.sandbox.noEnv ?? true,
			snapshots: true,
			autoStop: `${input.sandbox.autoStopSeconds ?? 300} seconds`,
		});
		return {
			engine: "boat" as const,
			snapshotName: golden.name,
			sandboxId: sandbox.sandboxId,
		};
	});
}

export { Boat };
