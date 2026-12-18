import { mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { capVitestWorkers } from "../../../../../../scripts/ci/vitest-max-workers.mts";
import config from "../vitest.config.ts";

function priority(file: TestSpecification) {
	return (
		file.moduleId.endsWith("/aws-schedule-emulator.test.ts") ||
		file.moduleId.endsWith("/aws-emulator.test.ts")
	);
}

class EmulatorSequencer extends BaseSequencer {
	override async sort(files: TestSpecification[]) {
		const ordered = await super.sort(files);
		return ordered.sort((a, b) => Number(priority(b)) - Number(priority(a)));
	}
}

export default mergeConfig(config, {
	test: {
		maxConcurrency: capVitestWorkers(2),
		sequence: { sequencer: EmulatorSequencer },
	},
});
