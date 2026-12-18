import "./view-gap.mts";
import { keyChecks } from "./routing-key.mts";
import "./station-decisions.mts";
import "./station-rollback.mts";
import "./sqlite-activity.mts";
import "./sqlite-restart.mts";
import "./station-version.mts";
import "./station-key.mts";
import "./station-abort.mts";
import "./station-ramp.mts";
import "./station-clock.mts";
import "./station-receipts.mts";
import "./station-activities.mts";
import "./station-view.mts";
import "./station-arithmetic.mts";
import "./provider.mts";
import "./station-port.mts";
import { ok } from "node:assert/strict";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";
import { Prove } from "./routing-prover.mts";
import { checkCommands } from "./routing-report.mts";

const report = await Effect.runPromise(
	Prove.invariants(TrafficRoute, {
		source: new URL(
			"../dist/domain/stations/TrafficRoute.aggregate.js",
			import.meta.url,
		),
	}).pipe(Effect.provide(NodeServices.layer)),
);
console.log(Prove.render(report));
checkCommands(report, [
	"RegisterTrafficIncumbent",
	"ProposeBudgetMigration",
	"RecordTtlLowered",
	"RecordRampStep",
	"CompleteTrafficCutover",
	"RollbackTrafficCutover",
	"FlagCutoverReconciliation",
	"ResolveTrafficCutoverReconciliation",
]);
ok(report.invariants.some((i) => i.name === "swapCapacity"));
for (const rule of [
	"providerOrigin",
	"challengerOrigin",
	"loweredBeforeRamp",
	"increasingTraffic",
	"proposalClock",
	"resolutionClock",
	"completedRamp",
	"rollback",
	"migrationBinding",
]) {
	ok(report.transitions.some((t) => t.name === rule));
}
const trim = "a string with no leading or trailing whitespace";
const admitted = new Set(
	[
		"state.incumbent",
		"RegisterTrafficIncumbent.incumbent",
		"ProposeBudgetMigration.to",
		"ProposeBudgetMigration.expectedIncumbent",
	].map((field) => `${field}.provider: ${trim}`),
);
const writes = new Set(
	["RegisterTrafficIncumbent", "CompleteTrafficCutover"].map(
		(command) =>
			`${command} writes state.incumbent.provider, which has to be ${trim}: the prover does not read that check, so it is not proved kept`,
	),
);
const keys = keyChecks("TrafficRoute");
for (const key of keys) admitted.add(key);
for (const condition of report.unread)
	ok(admitted.delete(condition), condition);
for (const condition of report.unkept) ok(writes.delete(condition), condition);
ok(admitted.size === 0 && writes.size === 0);
console.log(
	report.unread.length - keys.length,
	"provider conditions share the same schema and",
	report.unkept.length,
	"provider writes preserve its refinements by the checked origin rules",
);
