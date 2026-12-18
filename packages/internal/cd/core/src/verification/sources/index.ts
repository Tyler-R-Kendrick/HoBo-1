import type { HttpTransport } from "@hobo/core";
import type {
	CredentialResolver,
	HealthSource,
	PostureSeriesReader,
} from "../../ports.js";
import { createHoboMeteringSource } from "./hobo-metering.js";
import { createHoboPostureSource } from "./hobo-posture.js";
import { createHttpJsonSource } from "./http-json.js";

export function createHealthSources(
	d: Readonly<{
		http: HttpTransport;
		credentials: CredentialResolver;
		posture?: PostureSeriesReader;
	}>,
): readonly HealthSource[] {
	const deps = { http: d.http, credentials: d.credentials };
	const sources = [createHoboMeteringSource(deps), createHttpJsonSource(deps)];
	return d.posture ? [...sources, createHoboPostureSource(d.posture)] : sources;
}

export {
	createHoboMeteringSource,
	METERING_SERIES_PATH,
} from "./hobo-metering.js";
export {
	createHoboPostureSource,
	informVerificationSpec,
	POSTURE_SERIES,
} from "./hobo-posture.js";
export { cohortValue, credentialScope, type SourceDeps } from "./http.js";
export { createHttpJsonSource, resolvePointer } from "./http-json.js";
