import type { CommandModule, DevRuntime } from "@hobo/commands";
import { bootLocalCamp, deploymentIdFor } from "@hobo/commands";

import { createDefaultDevRuntime } from "./compose.js";

export interface LogsCommandDeps {
	readonly runtimeFactory?: () => DevRuntime;
}

export function createLogsCommand(deps: LogsCommandDeps = {}): CommandModule {
	return {
		run: async ({ context, flags, emitProgress }) => {
			const factory = deps.runtimeFactory ?? createDefaultDevRuntime;
			const runtime = factory();
			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const deploymentId = deploymentIdFor(projectDir);

			const boot = await bootLocalCamp(runtime, { deploymentId, emitProgress });
			const lines = boot.events.map((event) => event.type);

			return {
				ok: true,
				status: "tailed",
				code: "HOBO_OK",
				message: `hobo logs: ${lines.length} runtime event(s), ${boot.streamedFrames} streamed frame(s) from ${boot.runtime} (offline)`,
				data: {
					command: "logs",
					deploymentId,
					runtime: boot.runtime,
					offline: boot.offline,
					streamedFrames: boot.streamedFrames,
					events: lines,
					served: boot.served,
				},
			};
		},
	};
}
