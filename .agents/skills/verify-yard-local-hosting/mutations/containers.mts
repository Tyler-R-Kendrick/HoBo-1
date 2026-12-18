import { fileURLToPath } from "node:url";
import {
	countedReplace,
	scratchVitestMutants,
	tail,
} from "../../../../scripts/checks/mutation-harness.mts";

await scratchVitestMutants({
	source: "apps/cli",
	scratchName: "hobo",
	prefix: "hobo-container-mutants-",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	test: "test/broker-local-containers.test.ts",
	cases: [
		{ name: "approval-digest", before: "latest?.digest === digest && " },
		{ name: "approved-graph", before: " && contentHashOf(definition) === graph" },
	],
	name: (item) => item.name,
	target: () => "src/broker-runtime.ts",
	mutate: (source, item) => countedReplace(source, item.before, ""),
	report: (name, output) => `${name} survived: ${tail(output, 3000)}`,
	restoredFailure: (output) => `Original failed: ${tail(output, 3000)}`,
	restoredMessage: "Original local container admission passed",
});
