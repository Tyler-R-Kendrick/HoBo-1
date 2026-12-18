export type {
	ComponentizeOptions,
	ComponentizeResult,
	WasmComponentArtifact,
	WasmOciDescriptor,
} from "./componentize.js";
export {
	buildOciDescriptor,
	COMPONENT_MEDIA_TYPE,
	componentizeHelloBindle,
	DEFAULT_CI_MATRIX,
	PINNED_TOOLCHAIN,
	runWasmtimeSmoke,
	validateWasmComponentArtifact,
} from "./componentize.js";
export type {
	RealComponentize,
	RealComponentizeImpl,
	RealComponentizeInput,
	RealComponentizeOptions,
	RealComponentizeResult,
	RealWasmComponentSummary,
} from "./real-componentize.js";
export {
	ComponentizeToolchainError,
	createRealComponentize,
	REAL_COMPONENT_MIN_BYTES,
	validateRealWasmComponent,
} from "./real-componentize.js";
export {
	parseSourceDateEpoch,
	type SourceDateEpoch,
	sourceDateEpochToUnixSeconds,
} from "./source-date-epoch.js";

// public-contract: package identity used by generated manifests and tooling.
export const HOBO_COMPONENTIZE_PACKAGE = "@hobo/runtime-componentize";
