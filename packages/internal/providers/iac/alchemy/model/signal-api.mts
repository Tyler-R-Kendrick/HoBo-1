import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import {
	HoldRoute,
	ReserveRoute,
	RouteApplied,
	RouteHeld,
	RouteReserved,
	RoutingSignal,
	RoutingSignals,
	RoutingSignalsApi,
	SettleRoute,
	SignalRefused,
} from "../dist/domain/backend-routing/RoutingSignal.aggregate.js";

const commands = [ReserveRoute, HoldRoute, SettleRoute] as const;
const tags = ["ReserveRoute", "HoldRoute", "SettleRoute"] as const;
const events = [[RouteReserved], [RouteHeld], [RouteHeld, RouteApplied]];
strictEqual(RoutingSignalsApi.model, RoutingSignals);
deepStrictEqual(RoutingSignals.aggregates, [RoutingSignal]);
deepStrictEqual(RoutingSignals.commands, commands);
deepStrictEqual(RoutingSignalsApi.commands, commands);
deepStrictEqual(RoutingSignalsApi.serves, commands);

function verify(requests: ReadonlyMap<string, object>) {
	strictEqual(requests.size, commands.length);
	for (const [index, command] of commands.entries()) {
		strictEqual(command.tag, tags[index]);
		deepStrictEqual(command.events, events[index]);
		deepStrictEqual(command.rejects, [SignalRefused]);
		strictEqual(requests.get(command.tag), command.rpc);
	}
}
const requests = RoutingSignalsApi.group.requests;
verify(requests);
for (const command of commands) {
	const changed = new Map(requests);
	changed.delete(command.tag);
	throws(() => verify(changed), { code: "ERR_ASSERTION" });
	for (const other of commands) {
		if (command === other) continue;
		changed.set(command.tag, other.rpc);
		throws(() => verify(changed), { code: "ERR_ASSERTION" });
	}
}
console.log(
	"All three routing commands resolve to their own RPC, event and rejection contracts",
);
