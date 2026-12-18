import "./stream-version.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";
import { rampPrefix } from "./station-ramp.mts";

const emit = translator(
	new Map(
		Object.entries({
			"ctx.version": "current",
			"1": "1",
			"cmd.expectedVersion": "expected",
			"9007199254740991": "cap",
		}),
	),
);
const pending = new Set([
	"RecordTtlLowered",
	"RecordRampStep",
	"CompleteTrafficCutover",
	"RollbackTrafficCutover",
	"ResolveTrafficCutoverReconciliation",
]);
const terms = new Map<string, string>();
let room = "";
let flagLimit = "";
let registrationChecked = false;
function visit(n: ts.Node) {
	if (
		ts.isPropertyAssignment(n) &&
		n.name.getText() === "RegisterTrafficIncumbent"
	) {
		const statement = parse(`const register=(state,cmd)=>{
 if(state._tag==="ReconciliationRequired"){return new CutoverPreconditionRefused({reason:"reconciliation-pending",});}
 if(state._tag==="Steady"||state._tag==="RolledBack"){return new CutoverPreconditionRefused({reason:"incumbent-already-registered",});}
 if(state._tag==="TtlLowering"||state._tag==="Ramping"){return new CutoverPreconditionRefused({reason:"cutover-already-in-progress",});}
 return [new TrafficIncumbentRegistered({incumbent:cmd.incumbent,ttlSeconds:cmd.ttlSeconds,policy:cmd.policy,}),];
 }`).statements[0];
		ok(statement && ts.isVariableStatement(statement));
		const pattern = statement.declarationList.declarations[0]?.initializer;
		ok(pattern);
		matcher().match(pattern, n.initializer);
		registrationChecked = true;
	}

	if (
		ts.isPropertyAssignment(n) &&
		n.name.getText() === "FlagCutoverReconciliation"
	) {
		const statement = parse(`const flag=(state,cmd,ctx)=>{
 if(state._tag==="Unregistered"){return new CutoverPreconditionRefused({reason:"incumbent-not-registered",});}
 if($limit){return new CutoverPreconditionRefused({reason:"preconditions-failed",});}
 return [new CutoverReconciliationRequired({reason:cmd.reason})];
 }`).statements[0];
		ok(statement && ts.isVariableStatement(statement));
		const pattern = statement.declarationList.declarations[0]?.initializer;
		ok(pattern);
		const { match, capture } = matcher();
		match(pattern, n.initializer);
		const limit = capture.get("$limit");
		ok(limit);
		flagLimit = emit(limit);
	}

	if (
		ts.isPropertyAssignment(n) &&
		n.name.getText() === "ProposeBudgetMigration"
	) {
		const handler = n.initializer;
		ok(ts.isArrowFunction(handler) && ts.isBlock(handler.body));
		const first = handler.body.statements[0];
		ok(first && ts.isIfStatement(first));
		const full = translator(
			new Map(
				Object.entries({
					"ctx.version": "current",
					"1": "1",
					"9007199254740991": "cap",
					"103": "103",
					"104": "104",
				}),
			),
		);
		room = full(first.expression);
	}

	if (ts.isPropertyAssignment(n) && pending.has(n.name.getText())) {
		pending.delete(n.name.getText());
		const handler = n.initializer;
		ok(ts.isArrowFunction(handler) && ts.isBlock(handler.body));
		strictEqual(
			handler.parameters.map((x) => x.getText()).join(","),
			"state,cmd,ctx",
		);
		const check = handler.body.statements[0];
		const template = parse(
			'if($guard){return new CutoverPreconditionRefused({reason:"preconditions-failed",});}',
		).statements[0];
		ok(check && template);
		const { match, capture } = matcher();
		match(template, check);
		const guard = capture.get("$guard");
		ok(guard);
		terms.set(n.name.getText(), emit(guard));
	}
	ts.forEachChild(n, visit);
}
visit(parse(read("../dist/domain/stations/TrafficRoute.aggregate.js")));
strictEqual(pending.size, 0);
ok(flagLimit);
ok(registrationChecked);
export const flagFull = flagLimit;
const steps = new Map<string, string>();
function delta(n: ts.Node) {
	if (
		ts.isVariableDeclaration(n) &&
		n.name.getText() === "expectedVersion" &&
		n.initializer
	) {
		const v = n.initializer;
		ok(
			ts.isBinaryExpression(v) &&
				v.left.getText() === "proposalVersion" &&
				v.operatorToken.kind === ts.SyntaxKind.PlusToken &&
				ts.isNumericLiteral(v.right),
		);
		steps.set("ttlStep", v.right.text);
	}
	if (
		ts.isBinaryExpression(n) &&
		n.left.getText() === "expectedVersion" &&
		n.operatorToken.kind === ts.SyntaxKind.EqualsToken
	) {
		const v = n.right;
		ok(
			ts.isBinaryExpression(v) &&
				v.left.getText() === "expectedVersion" &&
				v.operatorToken.kind === ts.SyntaxKind.PlusToken &&
				ts.isNumericLiteral(v.right),
		);
		steps.set("rampStep", v.right.text);
	}
	ts.forEachChild(n, delta);
}
delta(parse(read("../dist/domain/stations/ProgressiveCutover.saga.js")));
strictEqual(steps.size, 2);
const template = read("StationVersion.smt2").replace(
	/@(ttlStep|rampStep)/g,
	(_, name: string) => {
		const step = steps.get(name);
		ok(step);
		return step;
	},
);
export function appendContext(command: string) {
	const guard = terms.get(command);
	const context = template.split("(check-sat)")[0];
	ok(guard && room && context);
	return context
		.replace("@guard", guard)
		.replace("@full", room)
		.replace("@flag", flagFull);
}
function run(body: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input: body,
		encoding: "utf8",
	}).trim();
}
for (const [command, guard] of terms) {
	ok(room);
	const roomProof =
		rampPrefix +
		read("StationRoom.smt2")
			.replace("@guard", guard)
			.replace("@full", room)
			.replace("@flag", flagFull)
			.replace("@ttlStep", String(steps.get("ttlStep")))
			.replace("@rampStep", String(steps.get("rampStep")));
	strictEqual(run(roomProof), "sat\nunsat\nsat\nsat\nsat", command);
	for (const [from, to] of [
		[room, "false"],
		["(+ proposal 1)", "proposal"],
		["(+ cursor 1)", "cursor"],
		["updated () Int current", "updated () Int previous"],
		["(distinct current expected)", "false"],
		["(<= n v)", "true"],
		["(- 100 weight)", "(- 101 weight)"],
		["(- updated previous 1)", "(- updated previous)"],
		["(= updated (+ previous 1))", "(= updated previous)"],
	] as const)
		strictEqual(run(roomProof.replace(from, to)).split("\n")[1], "sat", from);
	const script = template
		.replace("@guard", guard)
		.replace("@full", room)
		.replace("@flag", flagFull);
	strictEqual(run(script.replace(flagFull, "false")).split("\n")[1], "sat");
	strictEqual(run(script.replace(room, "false")).split("\n")[1], "sat");
	strictEqual(run(script), "sat\nunsat" + "\nsat".repeat(8), command);
	for (const term of ["(distinct current expected)", "(>= current (- cap 1))"])
		strictEqual(
			run(script.replace(term, "false")).split("\n")[1],
			"sat",
			command,
		);
	for (const [from, to] of [
		["(or (= kind 3) ordinaryPending)", "ordinaryPending"],
		["(and allowed otherChecks)", "allowed"],
		["(and allowed otherChecks)", "false"],
		["ordinaryPending) pending)", "ordinaryPending) true)"],
		["(+ current 1) current)", "(+ current 1) 0)"],
		["(ite appended (+ current 1) current)", "(+ current 1)"],
		["(ite (= kind 0) (= current 0)", "(ite (= kind 0) true"],
	] as const)
		strictEqual(run(script.replace(from, to)).split("\n")[1], "sat", from);
	for (const sum of ["(+ start 1)", "(+ prior 1)"])
		strictEqual(run(script.replace(sum, "0")).split("\n")[1], "sat", sum);
}
console.log(
	"Only the next stream version can record TTL, ramp, completion, rollback and reconciliation",
);
