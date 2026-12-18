import {
	composeExternalPool,
	type RivetExternalPoolOptions,
} from "./rivet-external-pool-composition.js";

export {
	rivetExternalEnvironmentKey,
	verifyRivetExternalEnvironment,
} from "./rivet-external-environment.js";
export type { RivetExternalPoolOptions } from "./rivet-external-pool-composition.js";

export function createRivetExternalPoolMappers<Requirements, Services>(
	options: RivetExternalPoolOptions<Services>,
) {
	return composeExternalPool<Requirements, Services>(options, "external-only");
}
