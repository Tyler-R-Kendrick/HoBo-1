import type * as Layer from "effect/Layer";
import type { RunnerBackend } from "../../domain/ci/index.js";

export type RunnerBackendService = Layer.Success<
	ReturnType<typeof RunnerBackend.toLayer>
>;
