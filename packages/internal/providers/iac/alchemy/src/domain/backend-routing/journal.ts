import * as Effect from "effect/Effect";
import { EpochNumber, FleetId } from "./ids.js";
import {
	ObservationSecond,
	RoutingEvidence,
	RoutingSignalsApi,
} from "./RoutingSignal.aggregate.js";

type Stamp = { revision: number; observed: number };
type Message =
	| (Stamp & { kind: "hold" })
	| (Stamp & { kind: "reserve"; evidence: string })
	| { kind: "settle"; revision: number; evidence: string; success: boolean };

export const routingJournal = Effect.gen(function* () {
	const client = yield* RoutingSignalsApi.clientInProcess;
	const run = Effect.runPromiseWith(yield* Effect.context<never>());
	return (key: string) => {
		const aggregateId = FleetId.make(key);
		return async (message: Message): Promise<void> => {
			const revision = EpochNumber.make(message.revision);
			if (message.kind === "settle") {
				await run(
					client.SettleRoute({
						aggregateId,
						revision,
						evidence: RoutingEvidence.make(message.evidence),
						success: message.success,
					}),
				);
				return;
			}
			const observed = ObservationSecond.make(message.observed);
			if (message.kind === "hold") {
				await run(client.HoldRoute({ aggregateId, revision, observed }));
				return;
			}
			await run(
				client.ReserveRoute({
					aggregateId,
					revision,
					observed,
					evidence: RoutingEvidence.make(message.evidence),
				}),
			);
		};
	};
});
