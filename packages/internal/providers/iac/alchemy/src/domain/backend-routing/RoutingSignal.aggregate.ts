import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { EpochNumber, FleetId } from "./ids.js";

export const ObservationSecond = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(0),
).pipe(Schema.brand("ObservationSecond"));
export const RoutingEvidence = Schema.NonEmptyString.pipe(
	Schema.brand("RoutingEvidence"),
);
const stamp = { revision: EpochNumber, observed: ObservationSecond };
const ticket = { ...stamp, evidence: RoutingEvidence };
export const RoutingState = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Held", stamp),
	Schema.TaggedStruct("Pending", ticket),
	Schema.TaggedStruct("Applied", ticket),
]);
export type RoutingState = typeof RoutingState.Type;
export class SignalRefused extends Domain.Rejection("SignalRefused", {
	revision: EpochNumber,
}) {}
export class RouteReserved extends Domain.Event("RouteReserved", ticket) {}
export class RouteHeld extends Domain.Event("RouteHeld", stamp) {}
export class RouteApplied extends Domain.Event("RouteApplied", ticket) {}
export class ReserveRoute extends Domain.Command("ReserveRoute", {
	input: { aggregateId: FleetId, ...ticket },
	events: [RouteReserved],
	rejects: [SignalRefused],
}) {}
export class HoldRoute extends Domain.Command("HoldRoute", {
	input: { aggregateId: FleetId, ...stamp },
	events: [RouteHeld],
	rejects: [SignalRefused],
}) {}
export class SettleRoute extends Domain.Command("SettleRoute", {
	input: {
		aggregateId: FleetId,
		revision: EpochNumber,
		evidence: RoutingEvidence,
		success: Schema.Boolean,
	},
	events: [RouteHeld, RouteApplied],
	rejects: [SignalRefused],
}) {}
const initial: RoutingState = { _tag: "Idle" };
export class RoutingSignal extends Domain.Aggregate("RoutingSignal", {
	id: FleetId,
	state: RoutingState,
	initial,
	keyOf: (cmd) => cmd.aggregateId,
	commands: [ReserveRoute, HoldRoute, SettleRoute],
	invariants: {
		positiveRevision: (s) => s._tag === "Idle" || s.revision > 0,
	},
	transitions: {
		boundObservation: ({ before, after, command }) =>
			command._tag === "SettleRoute" ||
			(before._tag !== "Pending" &&
				after._tag !== "Idle" &&
				after.revision === command.revision &&
				after.observed === command.observed &&
				(before._tag === "Idle" || after.revision > before.revision) &&
				(command._tag === "HoldRoute"
					? after._tag === "Held"
					: after._tag === "Pending" && after.evidence === command.evidence)),
		boundSettlement: ({ before, after, command }) =>
			command._tag !== "SettleRoute" ||
			(before._tag === "Pending" &&
				command.revision === before.revision &&
				command.evidence === before.evidence &&
				(command.success ? after._tag === "Applied" : after._tag === "Held")),
		monotone: ({ before, after }) =>
			before._tag === "Idle" ||
			(after._tag !== "Idle" &&
				after.revision >= before.revision &&
				after.observed >= before.observed),
		singleFlight: ({ before, after }) =>
			before._tag !== "Pending" ||
			(after._tag !== "Idle" &&
				after.revision === before.revision &&
				after.observed === before.observed),
		freshReservation: ({ before, after }) =>
			after._tag !== "Pending" ||
			before._tag === "Idle" ||
			after.revision > before.revision,
		matchedReceipt: ({ before, after, command }) =>
			after._tag !== "Applied" ||
			(before._tag === "Pending" &&
				command._tag === "SettleRoute" &&
				command.success &&
				command.revision === before.revision &&
				command.evidence === before.evidence &&
				after.evidence === before.evidence),
	},
	decide: {
		ReserveRoute: (s, c, ctx) => {
			if (
				ctx.version >= 9007199254740991 - 1 ||
				c.revision === 0 ||
				s._tag === "Pending" ||
				(s._tag !== "Idle" &&
					(c.revision <= s.revision || c.observed < s.observed))
			)
				return new SignalRefused({ revision: c.revision });
			return [
				new RouteReserved({
					revision: c.revision,
					observed: c.observed,
					evidence: c.evidence,
				}),
			];
		},
		HoldRoute: (s, c, ctx) => {
			if (
				ctx.version >= 9007199254740991 ||
				c.revision === 0 ||
				s._tag === "Pending" ||
				(s._tag !== "Idle" &&
					(c.revision <= s.revision || c.observed < s.observed))
			)
				return new SignalRefused({ revision: c.revision });
			return [new RouteHeld({ revision: c.revision, observed: c.observed })];
		},
		SettleRoute: (s, c, ctx) => {
			if (
				ctx.version >= 9007199254740991 ||
				s._tag !== "Pending" ||
				s.revision !== c.revision ||
				s.evidence !== c.evidence
			)
				return new SignalRefused({ revision: c.revision });
			if (!c.success)
				return [new RouteHeld({ revision: s.revision, observed: s.observed })];
			return [
				new RouteApplied({
					revision: s.revision,
					observed: s.observed,
					evidence: s.evidence,
				}),
			];
		},
	},
	evolve: {
		RouteReserved: (_, e) => ({
			_tag: "Pending" as const,
			revision: e.revision,
			observed: e.observed,
			evidence: e.evidence,
		}),
		RouteHeld: (_, e) => ({
			_tag: "Held" as const,
			revision: e.revision,
			observed: e.observed,
		}),
		RouteApplied: (_, e) => ({
			_tag: "Applied" as const,
			revision: e.revision,
			observed: e.observed,
			evidence: e.evidence,
		}),
	},
}) {}
export class RoutingSignals extends Domain.Model("RoutingSignals", {
	aggregates: [RoutingSignal],
}) {}
export class RoutingSignalsApi extends Domain.Api("RoutingSignalsApi", {
	model: RoutingSignals,
	commands: ["ReserveRoute", "HoldRoute", "SettleRoute"],
}) {}
