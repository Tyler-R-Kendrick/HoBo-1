import { mergeConfig } from "vitest/config";
import core from "../../../../scripts/ci/vitest-core.js";
export default mergeConfig(core, { test: { pool: "forks" } });
