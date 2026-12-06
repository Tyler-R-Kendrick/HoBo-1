import * as Domain from "@alchemy.run/domain";
import * as Layer from "effect/Layer";
import { CiFleet, CiFleetHandlers } from "../../domain/ci/index.js";
import {
	createSqliteDomainPlatform,
	type SqliteDomainPlatformOptions,
} from "../sqlite/domain-platform.js";
import type { SqliteDriver } from "../sqlite/driver.js";
import type { RunnerBackendService } from "./services.js";

export type { RunnerBackendService } from "./services.js";

export function createCiFleetInMemoryLayer<BackendErr, BackendReq>(
	runnerBackend: Layer.Layer<RunnerBackendService, BackendErr, BackendReq>,
) {
	return CiFleet.layer(CiFleetHandlers).pipe(
		Layer.provide(Layer.merge(Domain.InMemory, runnerBackend)),
	);
}

export function createCiFleetSqliteLayer<BackendErr, BackendReq>(
	driver: SqliteDriver,
	runnerBackend: Layer.Layer<RunnerBackendService, BackendErr, BackendReq>,
	options?: SqliteDomainPlatformOptions,
) {
	return CiFleet.layer(CiFleetHandlers).pipe(
		Layer.provide(
			Layer.merge(createSqliteDomainPlatform(driver, options), runnerBackend),
		),
	);
}
