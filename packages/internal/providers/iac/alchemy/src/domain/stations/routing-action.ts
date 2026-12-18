import * as Effect from "effect/Effect";
import {
	type CloudBackendTarget,
	decodeEpochMs,
	NonEmptyReason,
	TrafficRouteId,
} from "./ids.js";
import { StationRoutingApi } from "./model.js";

type Deployment = {
	fleetId: string;
	revision: number;
	evidence: string;
	expires: number;
	network: {
		now: number;
		demands: readonly {
			id: string;
			writer?: string | undefined;
			incumbent?: string | undefined;
			paths: readonly { id: string; hops: readonly string[] }[];
		}[];
	};
	plan: {
		scenarios: readonly {
			served: boolean;
			routes: readonly { demand: string; path: string }[];
		}[];
	};
};

export const stationRoutingPort = Effect.gen(function* () {
	const client = yield* StationRoutingApi.clientInProcess;
	const run = Effect.runPromiseWith(yield* Effect.context<never>());
	return (
		routeId: string,
		bindings: ReadonlyMap<string, CloudBackendTarget>,
		now: () => number,
	) => {
		const aggregateId = TrafficRouteId.make(routeId);
		const targets = structuredClone(new Map(bindings));
		return async (action: Deployment) => {
			const { revision, evidence } = action;
			const refused = { revision, evidence, outcome: "refused" } as const;
			const demands = action.network.demands,
				d = demands[0];
			const baseline = action.plan.scenarios[0];
			const assignment = baseline?.routes[0];
			if (
				action.fleetId !== routeId ||
				demands.length !== 1 ||
				!d ||
				d.writer ||
				!d.incumbent ||
				!baseline?.served ||
				baseline.routes.length !== 1 ||
				!assignment ||
				assignment.demand !== d.id
			)
				return refused;
			const endpoint = (id: string) =>
				d.paths.find((p) => p.id === id)?.hops.at(-1);
			const current = endpoint(d.incumbent),
				next = endpoint(assignment.path);
			const expectedIncumbent = current && targets.get(current);
			const to = next && targets.get(next);
			const at = now();
			if (
				!expectedIncumbent ||
				!to ||
				!Number.isSafeInteger(at) ||
				at < action.network.now ||
				at >= action.expires
			)
				return refused;
			const outcome = await run(
				client
					.ProposeBudgetMigration({
						aggregateId,
						to,
						expectedIncumbent,
						preconditionsMet: true,
						nowMs: decodeEpochMs(at * 1000),
						reason: NonEmptyReason.make(`network revision ${revision}`),
					})
					.pipe(
						Effect.as("submitted" as const),
						Effect.catchTag(
							[
								"CutoverPreconditionRefused",
								"CutoverCooldownActive",
								"CutoverFlipLimitExceeded",
							],
							() => Effect.succeed("refused" as const),
						),
					),
			);
			return { revision, evidence, outcome };
		};
	};
});
