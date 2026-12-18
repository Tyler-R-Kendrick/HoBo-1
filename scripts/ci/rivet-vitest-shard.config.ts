import { readFileSync } from "node:fs";
import { defineConfig, mergeConfig } from "vitest/config";
import rivet from "../../packages/internal/providers/iac/alchemy-rivet/vitest.config.js";
import { DurationBasedSequencer } from "./cli-shard-by-duration.js";

const seconds: Record<string, number> = JSON.parse(
	readFileSync(new URL("./rivet-shard-seconds.json", import.meta.url), "utf8"),
);

class RivetSequencer extends DurationBasedSequencer {
	protected override seconds = seconds;
}

export default mergeConfig(
	rivet,
	defineConfig({ test: { sequence: { sequencer: RivetSequencer } } }),
);
