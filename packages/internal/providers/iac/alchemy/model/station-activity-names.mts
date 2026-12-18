import { receipts } from "./station-schemas.mts";
import "./station-ramp.mts";
import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { parse, read } from "./routing-syntax.mts";

const source = read("../dist/domain/stations/ProgressiveCutover.saga.js");
function inventory(program: string) {
	const file = parse(program),
		schemas = receipts(file);
	const names = new Set<string>();
	let activities = 0;
	function register(name: string) {
		ok(name.length > 0 && !names.has(name), name);
		names.add(name);
	}
	function inspect(node: ts.Node, repeating = false) {
		if (ts.isForOfStatement(node)) {
			ok(!repeating);
			strictEqual(node.initializer.getText(), "const weightPercent");
			strictEqual(node.expression.getText(), "rampPlan");
			repeating = true;
		} else
			ok(
				!ts.isForStatement(node) &&
					!ts.isWhileStatement(node) &&
					!ts.isDoStatement(node) &&
					!ts.isForInStatement(node),
			);
		if (
			ts.isCallExpression(node) &&
			node.expression.getText() === "Activity.make"
		) {
			activities++;
			const config = node.arguments[0];
			ok(
				config &&
					ts.isObjectLiteralExpression(config) &&
					node.arguments.length === 1,
			);
			const fields = new Map<string, ts.Expression>();
			for (const property of config.properties) {
				ok(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name));
				ok(!fields.has(property.name.text));
				fields.set(property.name.text, property.initializer);
			}
			schemas.check(fields);
			const name = fields.get("name");
			ok(name);
			if (ts.isStringLiteral(name)) {
				if (repeating) {
					const block = node.parent.parent.parent;
					ok(ts.isBlock(block) && ts.isIfStatement(block.parent));
					strictEqual(
						block.parent.expression.getText(),
						"weightPercent === 100",
					);
					strictEqual(name.text, "complete-cutover");
				}
				register(name.text);
			} else {
				ok(
					repeating &&
						ts.isTemplateExpression(name) &&
						name.templateSpans.length === 1,
				);
				const part = name.templateSpans[0];
				ok(part && ts.isIdentifier(part.expression));
				strictEqual(part.expression.text, "weightPercent");
				for (let weight = 1; weight <= 100; weight++)
					register(name.head.text + String(weight) + part.literal.text);
			}
		}
		ts.forEachChild(node, (child) => inspect(child, repeating));
	}
	inspect(file);
	schemas.finish();
	strictEqual(activities, 23);
	return names.size;
}
const size = inventory(source);
strictEqual(size, 1409);
for (const [from, to] of [
	["apply-weight-", "record-ramp-"],
	["record-ttl-lowered", "apply-weight-100"],
	["observe-health-${weightPercent}", "observe-health"],
	["restore-ttl-${weightPercent}", "restore-ttl-${expectedVersion}"],
] as const)
	throws(() => inventory(source.replace(from, to)));
console.log(
	size,
	"distinct replay names for the compiled cutover activities across all ramp weights",
);
for (const [from, to] of [
	[
		"RampWeightPercent, TrafficRouteId,",
		"TtlSeconds as RampWeightPercent, TrafficRouteId,",
	],
	[
		"Schema.Struct({ appliedWeightPercent: RampWeightPercent })",
		"Schema.Struct({ appliedWeightPercent: Schema.Int })",
	],
	["error: RoutingMutationAmbiguous,", "error: Schema.String,"],
	["waitedSeconds: Schema.Int,", "waitedSeconds: Schema.Number,"],
	["observedAtMs: EpochMs,", "observedAtMs: Schema.String,"],
	[
		"error: Schema.Union([CutoverNotInProgress, CutoverPreconditionRefused])",
		"error: Schema.Union([CutoverNotInProgress])",
	],
	["success: Schema.Int,", "success: Schema.Boolean,"],
] as const) {
	ok(source.includes(from));
	throws(() => inventory(source.replace(from, to)), from);
}
