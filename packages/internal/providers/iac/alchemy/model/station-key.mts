import "./station-run.mts";
import "./station-activities.mts";
import "./station-activity-names.mts";
import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";

const contract = parse(`
export class StartCutoverPolicy extends Domain.Policy("StartCutoverPolicy", {
 from: TrafficRoute, on: [BudgetMigrationProposed],
}) {}
export const StartCutoverPolicyLive = StartCutoverPolicy.toLayer(Effect.gen(function* () {
 const runCutover = yield* ExecuteProgressiveCutover;
 return Effect.fn(function* ({ source, event, envelope }) {
 yield* runCutover.start(\`\${String(envelope.seq).padStart($width, "0")}/\${source.id}\`, {
 routeId: source.id, proposalVersion: envelope.seq, to: event.to,
 rampPlan: DEFAULT_RAMP_PLAN,
 lowTtlSeconds: decodeTtlSeconds(requestedTtl(event.previousTtlSeconds)),
 previousTtlSeconds: event.previousTtlSeconds, proposedAtMs: event.proposedAtMs,
 });
 });
}));
`);
function policy(text: string) {
	const file = parse(text);
	const { match, capture } = matcher();
	const statements = file.statements.filter((node) =>
		ts.isClassDeclaration(node)
			? node.name?.text === "StartCutoverPolicy"
			: ts.isVariableStatement(node) &&
				node.declarationList.declarations.some(
					(d) => d.name.getText() === "StartCutoverPolicyLive",
				),
	);
	strictEqual(statements.length, 2);
	for (const [index, pattern] of contract.statements.entries()) {
		const actual = statements[index];
		ok(actual);
		match(pattern, actual);
	}
	let starts = 0;
	function visit(node: ts.Node) {
		if (
			ts.isCallExpression(node) &&
			node.expression.getText() === "runCutover.start"
		)
			starts++;
		ts.forEachChild(node, visit);
	}
	visit(file);
	strictEqual(starts, 1);
	return capture;
}
const source = read("../dist/domain/stations/model.js");
const capture = policy(source);
for (const [from, to] of [
	["on: [BudgetMigrationProposed]", "on: [TrafficRampRecorded]"],
	["yield* ExecuteProgressiveCutover;", "yield* other;"],
	["yield* runCutover.start", "if (event.to) yield* runCutover.start"],
	["routeId: source.id,", "routeId: source.id, routeId: other,"],
	[
		"proposalVersion: envelope.seq,",
		"proposalVersion: envelope.seq, ...other,",
	],
	["proposalVersion: envelope.seq,", "proposalVersion: envelope.seq + 1,"],
	["rampPlan: DEFAULT_RAMP_PLAN,", "rampPlan: [],"],
	["to: event.to,", "to: event.from,"],
	[
		"yield* runCutover.start",
		"yield* runCutover.start(key, input); yield* runCutover.start",
	],
] as const) {
	ok(source.includes(from), from);
	throws(
		() => policy(source.replace(from, to)),
		{ code: "ERR_ASSERTION" },
		from,
	);
}
const width = capture.get("$width");
ok(width && ts.isNumericLiteral(width));
const digits = Number(width.text);
strictEqual(digits, 16);
function run(key: string, places = digits) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input: read("SagaKey.smt2")
			.replace("@key", key)
			.replace("@bound", String(10n ** BigInt(places))),
	}).trim();
}
const key = '(str.++ seq "/" route)';
strictEqual(run(key), "sat\nunsat\nsat\nsat\nunsat");
for (const field of ["seq", "route"])
	strictEqual(run(field).split("\n")[1], "sat");
strictEqual(run(key, 15).split("\n").at(-1), "sat");
console.log(
	"Saga keys distinguish event sequences and route identities under replay",
);
let bound = 0;
function receiver(node: ts.Node) {
	if (ts.isCallExpression(node) && node.expression.getText() === "Effect.fn") {
		const fn = node.arguments[0];
		ok(fn && ts.isFunctionExpression(fn));
		const payload = fn.parameters[0]?.name;
		ok(payload && ts.isObjectBindingPattern(payload));
		const declaration = parse(
			"const { routeId: key, proposalVersion, to, rampPlan, lowTtlSeconds, previousTtlSeconds, proposedAtMs, } = input;",
		).statements[0];
		ok(declaration && ts.isVariableStatement(declaration));
		const pattern = declaration.declarationList.declarations[0]?.name;
		ok(pattern);
		matcher().match(pattern, payload);
		strictEqual(fn.parameters.length, 1);
		ok(!fn.parameters[0]?.initializer);
		bound++;
	}
	ts.forEachChild(node, receiver);
}
receiver(parse(read("../dist/domain/stations/ProgressiveCutover.saga.js")));
strictEqual(bound, 1);
