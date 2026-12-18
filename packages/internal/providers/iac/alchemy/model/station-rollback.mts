import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const emitted = parse(
	read("../dist/domain/stations/TrafficRoute.aggregate.js"),
);
const { capture, match } = matcher();
function bind(section: string, code: string) {
	const statement = parse("const handlers={" + code + "};").statements[0];
	ok(statement && ts.isVariableStatement(statement));
	const object = statement.declarationList.declarations[0]?.initializer;
	ok(object && ts.isObjectLiteralExpression(object));
	const candidate = object.properties[0];
	ok(candidate && ts.isPropertyAssignment(candidate));
	const pattern = candidate;
	let found = 0;
	function walk(node: ts.Node) {
		if (ts.isPropertyAssignment(node) && node.name.getText() === section) {
			ok(ts.isObjectLiteralExpression(node.initializer));
			for (const property of node.initializer.properties) {
				if (property.name?.getText() === pattern.name.getText()) {
					match(pattern, property);
					found++;
				}
			}
		}
		ts.forEachChild(node, walk);
	}
	walk(emitted);
	strictEqual(found, 1);
}
bind(
	"decide",
	`RollbackTrafficCutover:(state,cmd,ctx)=>{
if($conflict){return new CutoverPreconditionRefused({reason:"preconditions-failed",});}
if($inactive){return new CutoverNotInProgress({phase:state._tag});}
if($early){return new CutoverPreconditionRefused({reason:"preconditions-failed",});}
return [new CutoverRolledBack({
restored:$eventBackend,reason:$eventReason,rolledBackAtMs:$eventTime,restoredTtlSeconds:$eventTtl,
}),];
}`,
);
bind(
	"evolve",
	`CutoverRolledBack:(state,event)=>{
if($ignore){return state;}
return {_tag:$phase,incumbent:$live,policy:state.policy,ttlSeconds:$interval,swapsInWindow:state.swapsInWindow,flipWindowStartMs:state.flipWindowStartMs,lastCompletedAtMs:state.lastCompletedAtMs,lastRollbackAtMs:$last,reason:$explanation,};
}`,
);
const atoms = new Map(
	Object.entries({
		"ctx.version": "version",
		"cmd.expectedVersion": "expected",
		"9007199254740991": "cap",
		"1": "1",
		"state._tag": "phase",
		'"TtlLowering"': "1",
		'"Ramping"': "2",
		'"RolledBack"': "3",
		"cmd.rolledBackAtMs": "stamp",
		"state.proposedAtMs": "proposed",
		"state.incumbent": "incumbent",
		"state.challenger": "challenger",
		"state.registeredTtlSeconds": "registered",
		"state.ttlSeconds": "ttl",
		"cmd.reason": "reason",
		"event.reason": "eventReason",
		"event.restoredTtlSeconds": "eventTtl",
		"event.restored": "eventBackend",
		"event.rolledBackAtMs": "eventTime",
	}),
);
const emit = translator(atoms);
const proof = read("StationRollback.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const node = capture.get("$" + key);
		ok(node, key);
		capture.delete("$" + key);
		return emit(node);
	},
);
strictEqual(capture.size, 0);
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:12"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(distinct version expected)", "false"],
	["(>= version (- cap 1))", "(>= version cap)"],
	["(distinct phase 1)", "true"],
	["(< stamp proposed)", "(<= stamp proposed)"],
	["Int registered)", "Int ttl)"],
	["Int incumbent)", "Int challenger)"],
	["Int stamp)", "Int proposed)"],
	["(ite changed 3 phase)", "phase"],
	["(ite changed eventTime previous)", "previous"],
	["(ite changed eventTtl ttl)", "ttl"],
	["(= eventReason reason)", "(= eventReason previous)"],
] as const)
	strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Compiled rollback decision, rejection priority, event fields and replay agree in every station phase",
);
