import "./stream-version.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const program = parse(
	read("../dist/domain/backend-routing/FleetAssignment.aggregate.js"),
);
const contract = parse(`const handlers={
        InitializeFleetAssignment: (state, cmd) => {
            if (state._tag !== "Unassigned") {
                return new FleetAlreadyInitialized({
                    active: state.active,
                    epoch: state.epoch,
                });
            }
            if (!rosterIncludes(cmd.members, cmd.active)) {
                return new FleetMemberNotInRoster({ member: cmd.active });
            }
            return [
                new FleetAssignmentInitialized({
                    active: cmd.active,
                    members: cmd.members,
                    marks: cmd.marks,
                    epoch: EPOCH_ONE,
                    decidedAtMs: cmd.nowMs,
                }),
            ];
        },
        ProposeBudgetSwitch: (state, cmd, { id, version }) => {
            if (state._tag === "Unassigned") {
                return new FleetNotInitialized({ fleetId: id });
            }
            if (state._tag === "SwitchSealed") {
                return new FleetSwitchAlreadyInFlight({
                    active: state.active,
                    target: state.target,
                });
            }
            if (version !== cmd.expectedVersion || cmd.nowMs < state.decidedAtMs) { return new FleetCommandStale({fleetId:id}); }
if (!rosterIncludes(state.members, cmd.target)) {
                return new FleetMemberNotInRoster({ member: cmd.target });
            }
            if (cmd.target === state.active) {
                return new SwitchTargetMatchesActive({ member: cmd.target });
            }
            if ($sealFull) {return new FleetCapacityExceeded({fleetId:id});}
if (cmd.cause === "exhaustion") {
                if (cmd.observedUtilization === null ||
                    cmd.observedUtilization < state.marks.switchAt) {
                    return new SwitchUtilizationThresholdNotReached({
                        observedUtilization: cmd.observedUtilization,
                        requiredUtilization: state.marks.switchAt,
                    });
                }
            }
            if (cmd.cause === "budget-cap") {
                if (cmd.observedUtilization === null ||
                    cmd.observedUtilization >= state.marks.switchBackBelow) {
                    return new SwitchUtilizationThresholdNotReached({
                        observedUtilization: cmd.observedUtilization,
                        requiredUtilization: state.marks.switchBackBelow,
                    });
                }
            }
            if ($overflow) {return new FleetCapacityExceeded({fleetId:id});}
if ($early) {
                return new MinimumDwellNotReached({
                    nextAllowedAtMs: decodeEpochMs($deadline),
                    nowMs: cmd.nowMs,
                });
            }
            return [
                new FleetSwitchSealed({
                    from: state.active,
                    target: cmd.target,
                    cause: cmd.cause,
                    reason: cmd.reason,
                    sealedAtMs: cmd.nowMs,
                }),
            ];
        },
        CompleteSealedSwitch: (state, cmd, { id, version }) => {
            if (state._tag !== "SwitchSealed") {
                return new NoSwitchInFlight({ fleetId: id });
            }
            if (version !== cmd.expectedVersion || cmd.completedAtMs < state.sealedAtMs) { return new FleetCommandStale({fleetId:id}); }
return [
                new FleetSwitchCompleted({
                    previousActive: state.active,
                    active: state.target,
                    epoch: decodeEpochNumber($completion),
                    completedAtMs: cmd.completedAtMs,
                }),
            ];
        },
        AbortSealedSwitch: (state, cmd, { id, version }) => {
            if (state._tag !== "SwitchSealed") {
                return new NoSwitchInFlight({ fleetId: id });
            }
            if (version !== cmd.expectedVersion) { return new FleetCommandStale({fleetId:id}); }
return [
                new FleetSwitchAborted({
                    active: state.active,
                    abortedTarget: state.target,
                    reason: cmd.reason,
                }),
            ];
        },
        PromoteFailoverStandby: (state, cmd, { id, version }) => {
            if (state._tag === "Unassigned") {
                return new FleetNotInitialized({ fleetId: id });
            }
            if (state._tag === "SwitchSealed") {
                return new FleetSwitchAlreadyInFlight({
                    active: state.active,
                    target: state.target,
                });
            }
            if (version !== cmd.expectedVersion || cmd.nowMs < state.decidedAtMs) { return new FleetCommandStale({fleetId:id}); }
if (!rosterIncludes(state.members, cmd.target)) {
                return new FleetMemberNotInRoster({ member: cmd.target });
            }
            if (cmd.target === state.active) {
                return new SwitchTargetMatchesActive({ member: cmd.target });
            }
            if ($failFull) {return new FleetCapacityExceeded({fleetId:id});}
if (cmd.failingForMs < state.marks.failoverAfterMs) {
                return new FailoverThresholdNotReached({
                    failingForMs: cmd.failingForMs,
                    failoverAfterMs: state.marks.failoverAfterMs,
                });
            }
            return [
                new FleetFailoverPromoted({
                    failedMember: state.active,
                    active: cmd.target,
                    epoch: decodeEpochNumber($promotion),
                    lossWindowMs: cmd.lossWindowMs,
                    reason: cmd.reason,
                    promotedAtMs: cmd.nowMs,
                }),
            ];
        },
    };`);
const first = contract.statements[0];
ok(first && ts.isVariableStatement(first));
const pattern = first.declarationList.declarations[0]?.initializer;
ok(pattern);
const { capture, match } = matcher();
function visit(node: ts.Node) {
	if (ts.isPropertyAssignment(node) && node.name.getText() === "decide") {
		ok(pattern);
		match(pattern, node.initializer);
	}
	ts.forEachChild(node, visit);
}
visit(program);
strictEqual(capture.size, 7);
const emit = translator(
	new Map(
		Object.entries({
			version: "version",
			"9007199254740991": "cap",
			"1": "1",
			"state.epoch": "epoch",
			"state.decidedAtMs": "decided",
			"state.marks.minDwellMs": "dwell",
			"cmd.nowMs": "now",
			'cmd.cause === "preference"': "preference",
		}),
	),
);
let script = read("FleetCapacity.smt2");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
for (const [name, node] of capture)
	script = script.replaceAll(`@${name.slice(1)}`, emit(node));
strictEqual(solve(script), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [key, node] of capture) {
	const wrong = ["$deadline", "$completion", "$promotion"].includes(key)
		? "0"
		: "false";
	const source = read("FleetCapacity.smt2");
	let altered = source;
	for (const [other, value] of capture)
		altered = altered.replaceAll(
			`@${other.slice(1)}`,
			other === key ? wrong : emit(value),
		);
	strictEqual(solve(altered).split("\n")[1], "sat", node.getText());
}
console.log(
	"Fleet seals reserve completion capacity and all epoch and deadline conversions stay exact",
);
