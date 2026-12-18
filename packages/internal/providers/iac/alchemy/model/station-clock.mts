import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse, read, translator } from "./routing-syntax.mts";

const source = parse(
	read("../dist/domain/stations/ProgressiveCutover.saga.js"),
);
const emit = translator(
	new Map(
		Object.entries({
			"BigInt(health.success.observedAtMs)": "observed",
			"BigInt(proposedAtMs)": "proposed",
			"BigInt(lowered.success.waitedSeconds)": "waited",
			"health.success.observedAtMs": "observed",
			lastObserved: "previous",
			proposedAtMs: "proposed",
			"event.proposedAtMs": "proposed",
			"ttlRestored.success.restoredAtMs": "restored",
			weightPercent: "weight",
			"health.success.healthy": "healthy",
			"100": "100",
			"1000n": "1000",
			"1_000n": "1000",
		}),
	),
);
const terms = new Map<string, string>();
function visit(node: ts.Node) {
	if (ts.isForOfStatement(node)) {
		ok(ts.isBlock(node.statement) && !terms.has("unhealthy"));
		const [restore, complete] = node.statement.statements.slice(-2);
		ok(
			restore &&
				ts.isIfStatement(restore) &&
				!restore.elseStatement &&
				ts.isBlock(restore.thenStatement),
		);
		ok(
			complete &&
				ts.isIfStatement(complete) &&
				complete.thenStatement
					.getText()
					.includes("new CompleteTrafficCutover("),
		);
		const steps = restore.thenStatement.statements;
		const last = steps.at(-1);
		ok(last && ts.isReturnStatement(last) && !last.expression);
		ok(steps.at(-2)?.getText().includes("new RollbackTrafficCutover("));
		terms.set("unhealthy", emit(restore.expression));
	}
	if (
		ts.isVariableDeclaration(node) &&
		node.name.getText() === "lastObserved"
	) {
		ok(node.initializer && !terms.has("initial"));
		terms.set("initial", emit(node.initializer));
	}
	if (
		ts.isBinaryExpression(node) &&
		node.left.getText() === "lastObserved" &&
		node.operatorToken.kind === ts.SyntaxKind.EqualsToken
	) {
		ok(!terms.has("update"));
		terms.set("update", emit(node.right));
	}
	if (ts.isIfStatement(node)) {
		if (!ts.isBlock(node.thenStatement)) throw Error("expected block");
		const body = node.thenStatement.statements[0]?.getText() ?? "";
		for (const [key, match] of [
			["early", "flag-health-time-"],
			["stale", "flag-restore-time-"],
			["terminal", "complete-cutover"],
		] as const) {
			if (body.includes(match) && !terms.has(key)) {
				ok(!node.elseStatement && ts.isBlock(node.thenStatement));
				const end = node.thenStatement.statements.at(-1);
				ok(end && ts.isReturnStatement(end));
				terms.set(key, emit(node.expression));
			}
		}
	}
	if (
		ts.isNewExpression(node) &&
		["CompleteTrafficCutover", "RollbackTrafficCutover"].includes(
			node.expression.getText(),
		)
	) {
		const object = node.arguments?.[0];
		ok(object && ts.isObjectLiteralExpression(object));
		const field = object.properties.find(
			(x) =>
				x.name &&
				["completedAtMs", "rolledBackAtMs"].includes(x.name.getText()),
		);
		ok(field && ts.isPropertyAssignment(field));
		const key =
			field.name.getText() === "completedAtMs" ? "complete" : "rollback";
		ok(!terms.has(key));
		terms.set(key, emit(field.initializer));
	}
	ts.forEachChild(node, visit);
}
visit(source);
function policy(node: ts.Node) {
	if (
		ts.isCallExpression(node) &&
		node.expression.getText() === "runCutover.start"
	) {
		const input = node.arguments[1];
		ok(input && ts.isObjectLiteralExpression(input));
		for (const field of input.properties) {
			ok(ts.isPropertyAssignment(field));
			if (field.name.getText() !== "proposedAtMs") continue;
			ok(!terms.has("proposal"));
			terms.set("proposal", emit(field.initializer));
		}
	}
	ts.forEachChild(node, policy);
}
policy(parse(read("../dist/domain/stations/model.js")));
strictEqual(terms.size, 9);
const script = read("StationClock.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const value = terms.get(key);
		ok(value);
		return value;
	},
);
function run(text: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in"], {
		input: text,
		encoding: "utf8",
	}).trim();
}
strictEqual(run(script), "sat\nunsat\nsat\nsat\nsat\nsat\nsat\nsat\nunsat");
for (const [from, to] of [
	["passed (not (not healthy))", "passed true"],
	["passed (not healthy)", "passed true"],
	[
		"passed (not (not healthy)) (not (= weight 100))",
		"passed (not (= weight 100))",
	],
	["(and (not healthy) (< restored observed))", "(< restored observed)"],
	["nextTime () Int observed", "nextTime () Int previous"],
	["(< observed previous)", "false"],
	["(* waited 1000)", "waited"],
	["(< restored observed)", "false"],
	["(= weight 100)", "true"],
	["completeTime () Int observed", "completeTime () Int (+ proposed 4000)"],
	["rollbackTime () Int restored", "rollbackTime () Int observed"],
] as const)
	strictEqual(run(script.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Cutover clocks preserve elapsed wait and the final provider timestamps",
);
