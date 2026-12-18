import "./station-cache.mts";
import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";

const refusal =
	"Schema.Union([CutoverNotInProgress,CutoverPreconditionRefused,])";
const contracts = [
	["flag-aborted-cutover"],
	["compensate-restore-ttl-after-record"],
	[
		"lower-dns-ttl",
		"lowered",
		"{appliedTtlSeconds:TtlSeconds,waitedSeconds:Schema.Int,}",
	],
	["flag-ttl-reconciliation"],
	["flag-ttl-wait-reconciliation"],
	["flag-ttl-level-reconciliation"],
	["flag-ttl-mismatch-before-ramp"],
	[
		"record-ttl-lowered",
		"",
		"Schema.Union([CutoverNotInProgress,CutoverPreconditionRefused])",
	],
	["apply-weight-", "applied", "{appliedWeightPercent:RampWeightPercent}"],
	["flag-weight-reconciliation-"],
	["flag-weight-mismatch-"],
	["record-ramp-", "", refusal],
	[
		"observe-health-",
		"health",
		"{healthy:Schema.Boolean,observedAtMs:EpochMs,summary:NonEmptyReason,}",
	],
	["flag-health-reconciliation-"],
	["flag-health-time-"],
	["restore-incumbent-", "restored", "{restored:Schema.Boolean}"],
	["flag-restore-reconciliation-"],
	[
		"restore-ttl-",
		"ttlRestored",
		"{appliedTtlSeconds:TtlSeconds,restoredAtMs:EpochMs,}",
	],
	["flag-ttl-restore-reconciliation-"],
	["flag-ttl-mismatch-"],
	["flag-restore-time-"],
	["record-rollback-", "", refusal],
	["complete-cutover", "", refusal],
] as const;

function fields(node: ts.Node) {
	ok(ts.isObjectLiteralExpression(node));
	const values = new Map<string, ts.Expression>();
	for (const prop of node.properties) {
		ok(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name));
		ok(!values.has(prop.name.text));
		values.set(prop.name.text, prop.initializer);
	}
	return values;
}
function backend(file: ts.SourceFile) {
	const declaration = file.statements.find(
		(n) => ts.isClassDeclaration(n) && n.name?.text === "TrafficRoutingBackend",
	);
	ok(declaration && ts.isClassDeclaration(declaration));
	const call = declaration.heritageClauses?.[0]?.types[0]?.expression;
	ok(
		call &&
			ts.isCallExpression(call) &&
			call.expression.getText() === "Domain.ExternalSystem",
	);
	strictEqual(call.arguments.length, 2);
	strictEqual(call.arguments[0]?.getText(), '"TrafficRoutingBackend"');
	const schema = call.arguments[1];
	ok(schema);
	const methods = fields(schema);
	strictEqual(methods.size, 5);
	return methods;
}
const inputTypes = new Map([
	["routeId", "TrafficRouteId"],
	["ttlSeconds", "TtlSeconds"],
	["previousTtlSeconds", "TtlSeconds"],
	["weightPercent", "RampWeightPercent"],
	["reason", "NonEmptyReason"],
	["to", "CloudBackendTarget"],
]);
function replaySchema(
	methods: ReturnType<typeof backend>,
	operation: ts.Node,
	site: ts.CallExpression,
) {
	ok(
		ts.isCallExpression(operation) &&
			ts.isPropertyAccessExpression(operation.expression),
	);
	strictEqual(operation.expression.expression.getText(), "backend");
	const key = operation.expression.name.text;
	const method = methods.get(key);
	ok(method);
	methods.delete(key);
	const contract = fields(method);
	strictEqual(contract.size, 3);
	strictEqual(contract.get("error")?.getText(), "[RoutingMutationAmbiguous]");
	const args = contract.get("args"),
		sent = operation.arguments[0];
	ok(args && sent);
	strictEqual(operation.arguments.length, 1);
	const input = fields(args);
	for (const [name, type] of input)
		strictEqual(type.getText(), inputTypes.get(name), name);
	ok(ts.isObjectLiteralExpression(sent));
	strictEqual(sent.properties.length, input.size);
	for (const p of sent.properties) {
		ok(
			(ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)) &&
				ts.isIdentifier(p.name) &&
				input.delete(p.name.text),
		);
	}
	const success = contract.get("success"),
		config = site.arguments[0];
	ok(success && config);
	const schema = fields(config).get("success");
	ok(schema && ts.isCallExpression(schema));
	const stored = schema.arguments[0];
	ok(stored);
	const expected = fields(success),
		recorded = fields(stored);
	strictEqual(expected.size, recorded.size);
	for (const [field, declared] of expected) {
		const actual = recorded.get(field);
		ok(actual);
		matcher().match(declared, actual);
	}
}
function verify(source: string) {
	const sites: { statement: ts.Statement; call: ts.CallExpression }[] = [];
	function visit(node: ts.Node) {
		if (
			ts.isCallExpression(node) &&
			node.expression.getText() === "Activity.make"
		) {
			let statement: ts.Node = node;
			while (!ts.isStatement(statement)) statement = statement.parent;
			sites.push({ statement, call: node });
		}
		ts.forEachChild(node, visit);
	}
	const file = parse(source);
	visit(file);
	const methods = backend(file);
	strictEqual(sites.length, contracts.length);
	const keys = new Set<string>();
	for (const [index, [name, result, schema]] of contracts.entries()) {
		const weighted = name.endsWith("-");
		const identity = weighted
			? "`" + name + "${weightPercent}`"
			: JSON.stringify(name);
		const fields =
			name === "flag-aborted-cutover"
				? "success:Schema.Int,"
				: result
					? "success:Schema.Struct(" +
						schema +
						"),error:RoutingMutationAmbiguous,"
					: schema
						? "error:" + schema + ","
						: "";
		const expression =
			"yield* Activity.make({name:" +
			identity +
			"," +
			fields +
			"execute:$operation,})";
		const line =
			name === "flag-aborted-cutover"
				? "const flaggedAt=" + expression + ";"
				: result
					? "const " + result + "=" + expression + ".pipe(Effect.result);"
					: expression + ";";
		const template = parse("function* expected(){" + line + "}").statements[0];
		ok(template && ts.isFunctionDeclaration(template));
		const pattern = template.body?.statements[0],
			actual = sites[index];
		ok(pattern && actual);
		const m = matcher();
		m.match(pattern, actual.statement);
		if (result) {
			const op = m.capture.get("$operation");
			ok(op);
			replaySchema(methods, op, actual.call);
		}
		for (let weight = 1; weight <= (weighted ? 100 : 1); weight++) {
			const key = weighted ? name + weight : name;
			ok(!key.includes("/") && !keys.has(key), key);
			keys.add(key);
		}
	}
	strictEqual(methods.size, 0);
	return keys.size;
}
const source = read("../dist/domain/stations/ProgressiveCutover.saga.js");
const count = verify(source);
for (const [before, after] of [
	["lower-dns-ttl", "record-ttl-lowered"],
	["apply-weight-${weightPercent}", "apply-weight-50"],
	["apply-weight-", "apply/weight-"],
	["record-ramp-${weightPercent}", "observe-health-${weightPercent}"],
	["const lowered =", "const stale ="],
	[".pipe(Effect.result);", ";"],
	[".pipe(Effect.result);", ".pipe(Effect.result,Effect.asVoid);"],
	["success: Schema.Int,", "success: Schema.Number,"],
	["waitedSeconds: Schema.Int", "waitedSeconds: Schema.Number"],
	[
		"success: Schema.Struct({ restored: Schema.Boolean })",
		"success: Schema.Struct({ restored: Schema.Int })",
	],
	["weightPercent: RampWeightPercent", "weightPercent: Schema.Number"],
	["previousTtlSeconds: TtlSeconds", "missingTtlSeconds: TtlSeconds"],
	["error: RoutingMutationAmbiguous,", "error: Schema.Unknown,"],
	['name: "lower-dns-ttl",', 'name: "lower-dns-ttl", ...other,'],
] as const) {
	ok(source.includes(before), before);
	throws(
		() => verify(source.replace(before, after)),
		{ code: "ERR_ASSERTION" },
		before,
	);
}
console.log(
	contracts.length +
		" emitted activity contracts and " +
		count +
		" disjoint replay keys verified",
);
