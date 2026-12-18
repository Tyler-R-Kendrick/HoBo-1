import { readFileSync } from "node:fs";
import { defineConfig, mergeConfig } from "vitest/config";
import actions from "../../packages/internal/providers/ci/gh-actions/vitest.config.js";
import { DurationBasedSequencer } from "./cli-shard-by-duration.js";

const seconds: Record<string, number> = JSON.parse(
	readFileSync(
		new URL("./actions-shard-seconds.json", import.meta.url),
		"utf8",
	),
);

class ActionsSequencer extends DurationBasedSequencer {
	protected override seconds = seconds;
}

export default mergeConfig(
	actions,
	defineConfig({ test: { sequence: { sequencer: ActionsSequencer } } }),
);
