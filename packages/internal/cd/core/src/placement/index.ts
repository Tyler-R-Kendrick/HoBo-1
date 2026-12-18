export {
	type DecideInput,
	decidePlacement,
	decisionIdOf,
	EXCLUSION,
	spreadValue,
} from "./decide.js";
export {
	createPlacementEngine,
	type PlacementEngineDeps,
	scoreStream,
} from "./engine.js";
export {
	isSpreadKey,
	type ParsedPlacement,
	type ParsedScoreSnapshot,
	parsePlacement,
	parseRequiredClaim,
	parseScoreSnapshot,
	scoreDigest,
} from "./parse.js";
export {
	evaluateReleaseCapability,
	RELEASE_CAPABILITY_CONFORMANCE,
	type ReleaseCapability,
	type ReleaseCapabilityDecision,
	type ReleaseCapabilityProbe,
	type ReleaseCapabilityRequest,
	type ReleaseExposureUnit,
	type ReleaseOperation,
	type ReleaseRecovery,
	type ReleaseTarget,
} from "./release-capability.js";
