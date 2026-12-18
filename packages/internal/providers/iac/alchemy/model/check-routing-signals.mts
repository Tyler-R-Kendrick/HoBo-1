import "./view-gap.mts";
import { keyChecks } from "./routing-key.mts";
import "./fleet-schemas.mts";
import "./fleet-replay.mts";
import "./fleet-policy.mts";
import "./signal-api.mts";
import "./journal.mts";
import { deepStrictEqual, ok } from "node:assert/strict";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { RoutingSignal } from "../dist/domain/backend-routing/RoutingSignal.aggregate.js";
import { Prove } from "./routing-prover.mts";
import { checkCommands } from "./routing-report.mts";

const report = await Effect.runPromise(
	Prove.invariants(RoutingSignal, {
		source: new URL(
			"../dist/domain/backend-routing/RoutingSignal.aggregate.js",
			import.meta.url,
		),
	}).pipe(Effect.provide(NodeServices.layer)),
);
console.log(Prove.render(report));
checkCommands(report, ["ReserveRoute", "HoldRoute", "SettleRoute"]);
deepStrictEqual(report.unread, keyChecks("RoutingSignal"));
deepStrictEqual(report.unkept, []);
deepStrictEqual(
	report.invariants.map((i) => i.name),
	["positiveRevision"],
);
for (const name of [
	"monotone",
	"singleFlight",
	"freshReservation",
	"matchedReceipt",
	"boundObservation",
	"boundSettlement",
])
	ok(report.transitions.some((t) => t.name === name));
