import * as Domain from "@alchemy.run/domain";
import type { SqliteDriver } from "@hobo/data-eventstore-sqlite";
import {
	createSqliteDomainPlatform,
	type SqliteDomainPlatformOptions,
} from "@hobo/iac-alchemy/host/sqlite";
import * as Layer from "effect/Layer";
import { GhRelay, GhRelayHandlers } from "../domain/index.js";
import type { GhLintSandboxService, GhRunnerProtocolService } from "./rivet.js";
import {
	GhRelayRouteFactsFailClosed,
	type GhRelayRouteFactsService,
} from "./route-facts.js";

export {
	type AnswerPickRunnerInput,
	type ClaimPickRunnerInput,
	createGhPickRunnerRegistry,
	createGhRelayRivetLayer,
	type EnqueuePickRunnerInput,
	type GhLintSandboxService,
	type GhPickRunnerEvent,
	type GhPickRunnerJobRecord,
	type GhPickRunnerJobStatus,
	type GhPickRunnerRegistryOptions,
	type GhRelayRivetHostOptions,
	type GhRunnerProtocolService,
} from "./rivet.js";
export {
	createGhRelayRouteFactsFromStore,
	GhRelayRouteFactsFailClosed,
} from "./route-facts.js";

export function createGhRelayInMemoryLayer<
	ProtoErr,
	ProtoReq,
	SandboxErr,
	SandboxReq,
>(externals: {
	readonly runnerProtocol: Layer.Layer<
		GhRunnerProtocolService,
		ProtoErr,
		ProtoReq
	>;
	readonly lintSandbox: Layer.Layer<
		GhLintSandboxService,
		SandboxErr,
		SandboxReq
	>;
	readonly routeFacts?: Layer.Layer<GhRelayRouteFactsService>;
}) {
	return GhRelay.layer(GhRelayHandlers).pipe(
		Layer.provide(
			Layer.mergeAll(
				Domain.InMemory,
				externals.runnerProtocol,
				externals.lintSandbox,
				externals.routeFacts ?? GhRelayRouteFactsFailClosed,
			),
		),
	);
}

export function createGhRelaySqliteLayer<
	ProtoErr,
	ProtoReq,
	SandboxErr,
	SandboxReq,
>(
	driver: SqliteDriver,
	externals: {
		readonly runnerProtocol: Layer.Layer<
			GhRunnerProtocolService,
			ProtoErr,
			ProtoReq
		>;
		readonly lintSandbox: Layer.Layer<
			GhLintSandboxService,
			SandboxErr,
			SandboxReq
		>;
		readonly routeFacts?: Layer.Layer<GhRelayRouteFactsService>;
	},
	options?: SqliteDomainPlatformOptions,
) {
	return GhRelay.layer(GhRelayHandlers).pipe(
		Layer.provide(
			Layer.mergeAll(
				createSqliteDomainPlatform(driver, options),
				externals.runnerProtocol,
				externals.lintSandbox,
				externals.routeFacts ?? GhRelayRouteFactsFailClosed,
			),
		),
	);
}
