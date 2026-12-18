export {
	buildSandboxAccessReport,
	extractSweTaskReport,
	runSweTask,
	SANDBOX_REPORT_SCHEMA,
	type SandboxAccessReport,
	SWE_TASK_REPORT_SCHEMA,
	type SweTask,
	type SweTaskReport,
	type SweTaskRunInput,
	type SweTaskRunResult,
	sweTaskPolicy,
} from "./swe-task.js";

// public-contract: canonical package name used by swe connector packages to reference the shared base library.
export const HOBO_SWE_SHARED_PACKAGE = "@hobo/agents-swe-shared";

export {
	createTranscriptAgent,
	editAndTestTranscript,
	type GoldenTranscriptStep,
	type TranscriptAcpAgent,
	type TranscriptAgentOptions,
} from "./transcript-agent.js";
