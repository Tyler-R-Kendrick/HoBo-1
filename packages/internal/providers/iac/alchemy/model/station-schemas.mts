import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import {
	contract,
	members,
	properties,
	receiptFields,
	schemaValue,
} from "./domain-schema.mts";
import { parse, read } from "./routing-syntax.mts";

const aggregate = parse(
	read("../dist/domain/stations/TrafficRoute.aggregate.js"),
);
const results = new Map([
	[
		"lowerTtl",
		{ appliedTtlSeconds: "TtlSeconds", waitedSeconds: "Schema.Int" },
	],
	["applyWeight", { appliedWeightPercent: "RampWeightPercent" }],
	[
		"observeHealth",
		{
			healthy: "Schema.Boolean",
			observedAtMs: "EpochMs",
			summary: "NonEmptyReason",
		},
	],
	["restoreIncumbent", { restored: "Schema.Boolean" }],
	["restoreTtl", { restoredAtMs: "EpochMs", appliedTtlSeconds: "TtlSeconds" }],
] as const);
export function receipts(file: ts.SourceFile) {
	imports(file);
	const backend = contract(
		file,
		"TrafficRoutingBackend",
		"Domain.ExternalSystem",
	);
	const pending = new Set<string>();
	for (const [op, fields] of results) {
		const operation = properties(backend.get(op));
		deepStrictEqual(
			receiptFields(operation.get("success")),
			new Map(Object.entries(fields)),
		);
		deepStrictEqual(members(operation.get("error")), [
			"RoutingMutationAmbiguous",
		]);
		pending.add(`backend.${op}`);
	}
	const commands = new Set([
		"RecordTtlLowered",
		"RecordRampStep",
		"RollbackTrafficCutover",
		"CompleteTrafficCutover",
	]);
	const refused = "CutoverPreconditionRefused";
	deepStrictEqual(
		members(
			contract(aggregate, "FlagCutoverReconciliation", "Domain.Command").get(
				"rejects",
			),
		),
		[refused],
	);
	function check(fields: Map<string, ts.Expression>) {
		const execute = fields.get("execute"),
			success = fields.get("success"),
			error = fields.get("error");
		ok(execute && ts.isCallExpression(execute));
		const call = execute.expression.getText();
		if (pending.delete(call)) {
			const expected = properties(backend.get(call.slice("backend.".length)));
			ok(
				success &&
					ts.isCallExpression(success) &&
					success.expression.getText() === "Schema.Struct",
			);
			strictEqual(success.arguments.length, 1);
			deepStrictEqual(
				receiptFields(success.arguments[0]),
				receiptFields(expected.get("success")),
			);
			deepStrictEqual([error?.getText()], members(expected.get("error")));
			return;
		}
		if (call === "flagReconciliation") {
			strictEqual(success, undefined);
			strictEqual(error, undefined);
			return;
		}
		const pipe = execute.expression;
		ok(
			ts.isPropertyAccessExpression(pipe) &&
				pipe.name.text === "pipe" &&
				ts.isCallExpression(pipe.expression),
		);
		const dispatch = pipe.expression;
		const operation = dispatch.expression;
		ok(ts.isPropertyAccessExpression(operation));
		if (
			operation.expression.getText() === "backend" &&
			operation.name.text === "restoreTtl"
		) {
			strictEqual(success, undefined);
			strictEqual(error, undefined);
			return;
		}
		strictEqual(operation.expression.getText(), "routes");
		strictEqual(operation.name.text, "send");
		const sent = dispatch.arguments[0];
		ok(sent && ts.isNewExpression(sent));
		const command = sent.expression.getText();
		if (command && commands.delete(command)) {
			strictEqual(success, undefined);
			ok(
				error &&
					ts.isCallExpression(error) &&
					error.expression.getText() === "Schema.Union",
			);
			strictEqual(error.arguments.length, 1);
			const rejects = members(
				contract(aggregate, command, "Domain.Command").get("rejects"),
			);
			deepStrictEqual(rejects, ["CutoverNotInProgress", refused]);
			deepStrictEqual(members(error.arguments[0]), rejects);
			return;
		}
		strictEqual(error, undefined);
		strictEqual(command, "FlagCutoverReconciliation");
		strictEqual(success?.getText(), "Schema.Int");
	}
	function finish() {
		strictEqual(pending.size + commands.size, 0);
	}
	return { check, finish };
}
const origins = new Map([
	["effect/Schema", ["Schema"]],
	[
		"./ids.js",
		["TtlSeconds", "RampWeightPercent", "EpochMs", "NonEmptyReason"],
	],
	[
		"./TrafficRoute.aggregate.js",
		["CutoverNotInProgress", "CutoverPreconditionRefused"],
	],
] as const);
function imports(file: ts.SourceFile) {
	for (const [source, names] of origins) {
		const statements = file.statements.filter(
			(s): s is ts.ImportDeclaration =>
				ts.isImportDeclaration(s) &&
				s.moduleSpecifier.getText() === JSON.stringify(source),
		);
		strictEqual(statements.length, 1);
		const binding = statements[0]?.importClause?.namedBindings;
		ok(binding);
		if (source === "effect/Schema") {
			ok(ts.isNamespaceImport(binding) && binding.name.text === "Schema");
		} else {
			ok(ts.isNamedImports(binding));
			for (const name of names)
				strictEqual(
					binding.elements.filter((element) => element.getText() === name)
						.length,
					1,
					name,
				);
		}
	}
}
const stateNames = [
	"Unregistered",
	"Steady",
	"TtlLowering",
	"Ramping",
	"RolledBack",
	"ReconciliationRequired",
];
export function verifyStationOutputs(file: ts.SourceFile, ids: ts.SourceFile) {
	const states = stateNames.map((tag) => {
		const expr = schemaValue(file, `${tag}RouteState`);
		strictEqual(expr.expression.getText(), "Schema.TaggedStruct");
		strictEqual(expr.arguments[0]?.getText(), JSON.stringify(tag));
		return receiptFields(expr.arguments[1]);
	});
	const union = schemaValue(file, "TrafficRouteState");
	strictEqual(union.expression.getText(), "Schema.Union");
	deepStrictEqual(
		members(union.arguments[0]),
		stateNames.map((tag) => `${tag}RouteState`),
	);
	function literals(name: string) {
		const values = schemaValue(ids, name);
		strictEqual(values.expression.getText(), "Schema.Literals");
		return members(values.arguments[0]);
	}
	deepStrictEqual(
		literals("CutoverPhase"),
		stateNames.map((n) => JSON.stringify(n)),
	);
	const reasons = new Set(literals("CutoverRefusalReason"));
	const used = new Set<string>();
	const ttl = schemaValue(ids, "TtlObservation");
	strictEqual(ttl.expression.getText(), "Schema.Struct");
	const observation = receiptFields(ttl.arguments[0]);
	const policy = schemaValue(ids, "StabilityPolicy");
	strictEqual(policy.expression.getText(), "Schema.Struct");
	const stable = receiptFields(policy.arguments[0]);
	strictEqual(stable.get("maxSwapsPerWindow"), "PositiveSwapLimit");
	const schemas = new Map([
		["state._tag", "CutoverPhase"],
		[
			"state.policy.maxSwapsPerWindow",
			"StabilityPolicy.fields.maxSwapsPerWindow",
		],
		["nextWindow.swapsInWindow", "NonNegativeCount"],
		["windowed.swapsInWindow", "NonNegativeCount"],
		[
			"decodeEpochMs(state.lastCompletedAtMs + state.policy.cooldownMs)",
			"EpochMs",
		],
		[
			"decodeEpochMs(state.lastRollbackAtMs + state.policy.rollbackCooldownMs)",
			"EpochMs",
		],
	]);
	const accepted = new Map<string, number[]>([
		["RegisterTrafficIncumbent", [0]],
		["ProposeBudgetMigration", [1, 4]],
		["RecordTtlLowered", [2]],
		["RecordRampStep", [3]],
		["CompleteTrafficCutover", [3]],
		["RollbackTrafficCutover", [2, 3]],
		["FlagCutoverReconciliation", [1, 2, 3, 4, 5]],
		["ResolveTrafficCutoverReconciliation", [5]],
	]);
	let fields = 0;
	const inputs = new Map<string, Map<string, string>>();
	function inspect(node: ts.Node) {
		if (!(ts.isPropertyAssignment(node) && node.name.getText() === "decide")) {
			ts.forEachChild(node, inspect);
			return;
		}
		for (const [command, handler] of properties(node.initializer)) {
			const phases = accepted.get(command);
			ok(phases, command);
			const declaration = contract(file, command, "Domain.Command");
			const input = receiptFields(declaration.get("input"));
			inputs.set(command, input);
			const events = new Set(members(declaration.get("events")));
			const errors = new Set(members(declaration.get("rejects")));
			const sent = new Set<string>(),
				raised = new Set<string>();
			function visit(term: ts.Node) {
				if (!ts.isNewExpression(term)) {
					ts.forEachChild(term, visit);
					return;
				}
				const name = term.expression.getText();
				const event = ts.isArrayLiteralExpression(term.parent);
				(event ? sent : raised).add(name);
				const output = contract(
					file,
					name,
					event ? "Domain.Event" : "Domain.Rejection",
				);
				strictEqual(term.arguments?.length, 1);
				const payload = properties(term.arguments?.[0]);
				deepStrictEqual(new Set(payload.keys()), new Set(output.keys()));
				for (const [key, value] of payload) {
					const expr = value.getText();
					const target = output.get(key)?.getText();
					ok(target);
					let origin = schemas.get(expr);
					if (ts.isStringLiteral(value)) {
						ok(reasons.has(expr), expr);
						used.add(expr);
						origin = "CutoverRefusalReason";
					} else if (expr.startsWith("cmd.evidence.")) {
						strictEqual(input.get("evidence"), "TtlObservation");
						origin = observation.get(expr.slice("cmd.evidence.".length));
					} else if (expr.startsWith("cmd.")) origin = input.get(expr.slice(4));
					else if (!origin && expr.startsWith("state.")) {
						ok(event);
						ok(phases);
						for (const phase of phases)
							strictEqual(states[phase]?.get(expr.slice(6)), target, expr);
						fields++;
						continue;
					}
					strictEqual(origin, target, `${command} -> ${name}.${key}`);
					fields++;
				}
			}
			visit(handler);
			deepStrictEqual(sent, events);
			deepStrictEqual(raised, errors);
		}
	}
	inspect(file);
	deepStrictEqual(used, reasons);
	return { fields, accepted, inputs, states, stable, observation };
}
