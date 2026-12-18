import { readFileSync } from "node:fs";
import { defineConfig, mergeConfig } from "vitest/config";
import commands from "../../packages/internal/core/commands/vitest.config.js";
import { DurationBasedSequencer } from "./cli-shard-by-duration.js";

const seconds: Record<string, number> = JSON.parse(
	readFileSync(
		new URL("./commands-shard-seconds.json", import.meta.url),
		"utf8",
	),
);

class CommandsSequencer extends DurationBasedSequencer {
	protected override seconds = seconds;
}

export default mergeConfig(
	commands,
	defineConfig({ test: { sequence: { sequencer: CommandsSequencer } } }),
);
