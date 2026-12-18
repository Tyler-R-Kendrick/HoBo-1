import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import {
	contract,
	members,
	properties,
	receiptFields,
	schemaValue,
} from "./domain-schema.mts";
import { parse, read } from "./routing-syntax.mts";

const phases = ["Unassigned", "Active", "SwitchSealed"];
const commands = [
	"InitializeFleetAssignment",
	"ProposeBudgetSwitch",
	"CompleteSealedSwitch",
	"AbortSealedSwitch",
	"PromoteFailoverStandby",
];
const requiredFields = new Map([
	["InitializeFleetAssignment", "active members marks nowMs"],
	[
		"ProposeBudgetSwitch",
		"expectedVersion target cause reason observedUtilization nowMs",
	],
	["CompleteSealedSwitch", "expectedVersion completedAtMs"],
	["AbortSealedSwitch", "expectedVersion reason"],
	[
		"PromoteFailoverStandby",
		"expectedVersion target failingForMs lossWindowMs reason nowMs",
	],
]);
const inputs = {
	aggregateId: "FleetId",
	expectedVersion: "EpochNumber",
	active: "FleetMemberName",
	target: "FleetMemberName",
	members: "Schema.Array(FleetMemberName)",
	marks: "RoutingHysteresisMarks",
	nowMs: "EpochMs",
	completedAtMs: "EpochMs",
	cause: "SwitchCause",
	reason: "NonEmptyReason",
	observedUtilization: "Schema.NullOr(UnitFraction)",
	failingForMs: "NonNegativeMs",
	lossWindowMs: "Schema.NullOr(NonNegativeMs)",
};
const inputTypes = new Map(Object.entries(inputs));
const common = {
	epoch: "EpochNumber",
	active: "FleetMemberName",
	decidedAtMs: "EpochMs",
};
const seal = {
	target: "FleetMemberName",
	sealedAtMs: "EpochMs",
	reason: "NonEmptyReason",
};
function variants(file: ts.SourceFile, view: boolean) {
	const suffix = view ? "FleetView" : "FleetState";
	const union = schemaValue(
		file,
		view ? "FleetAssignmentViewState" : "FleetAssignmentState",
	);
	strictEqual(union.expression.getText(), "Schema.Union");
	deepStrictEqual(
		members(union.arguments[0]),
		phases.map((tag) => tag + suffix),
	);
	return phases.map((tag) => {
		const expr = schemaValue(file, tag + suffix);
		strictEqual(expr.expression.getText(), "Schema.TaggedStruct");
		strictEqual(expr.arguments[0]?.getText(), JSON.stringify(tag));
		const fields = receiptFields(expr.arguments[1]);
		const expected = new Map<string, string>();
		if (view) expected.set("sourceVersion", "Schema.Int");
		if (tag !== "Unassigned") {
			for (const [key, type] of Object.entries(common)) expected.set(key, type);
			if (!view) {
				expected.set("members", inputs.members);
				expected.set("marks", inputs.marks);
			}
			if (tag === "SwitchSealed")
				for (const [key, type] of Object.entries(seal)) expected.set(key, type);
		}
		deepStrictEqual(fields, expected);
		return fields;
	});
}
function verify(source: string, projection: string) {
	const file = parse(source),
		view = parse(projection);
	const states = variants(file, false);
	variants(view, true);
	const aggregate = contract(file, "FleetAssignment", "Domain.Aggregate");
	strictEqual(aggregate.get("id")?.getText(), "FleetId");
	strictEqual(aggregate.get("state")?.getText(), "FleetAssignmentState");
	deepStrictEqual(members(aggregate.get("commands")), commands);
	const model = contract(view, "BackendRouting", "Domain.Model");
	deepStrictEqual(members(model.get("aggregates")), ["FleetAssignment"]);
	deepStrictEqual(members(model.get("views")), ["FleetAssignmentView"]);
	strictEqual(
		contract(view, "FleetAssignmentView", "Domain.View")
			.get("state")
			?.getText(),
		"FleetAssignmentViewState",
	);
	const api = contract(view, "BackendRoutingApi", "Domain.Api");
	strictEqual(api.get("model")?.getText(), "BackendRouting");
	deepStrictEqual(
		members(api.get("commands")),
		commands.map((c) => JSON.stringify(c)),
	);
	deepStrictEqual(members(api.get("views")), ['"FleetAssignmentView"']);
	const handlers = properties(aggregate.get("decide"));
	deepStrictEqual([...handlers.keys()], commands);
	const all = new Set<string>();
	let count = 0;
	for (const [name, handler] of handlers) {
		const schema = contract(file, name, "Domain.Command");
		const input = receiptFields(schema.get("input"));
		const required = requiredFields.get(name);
		ok(required);
		deepStrictEqual(
			new Set(input.keys()),
			new Set(["aggregateId", ...required.split(" ")]),
		);
		for (const [key, type] of input)
			strictEqual(type, inputTypes.get(key), `${name}.${key}`);
		strictEqual(input.get("aggregateId"), "FleetId");
		const emitted = new Set<string>(),
			refused = new Set<string>();
		function inspect(node: ts.Node, possible: number[]) {
			ok(possible.length);
			if (ts.isBlock(node)) {
				let rest = possible;
				for (const stmt of node.statements) {
					if (ts.isIfStatement(stmt)) {
						const test = stmt.expression
							.getText()
							.match(/^state\._tag (===|!==) "([^"]+)"$/);
						if (test) {
							ok(
								!stmt.elseStatement &&
									ts.isBlock(stmt.thenStatement) &&
									stmt.thenStatement.statements.length === 1 &&
									stmt.thenStatement.statements[0] &&
									ts.isReturnStatement(stmt.thenStatement.statements[0]),
							);
							const selected = (i: number) =>
								(phases[i] === test[2]) === (test[1] === "===");
							inspect(stmt.thenStatement, rest.filter(selected));
							rest = rest.filter((i) => !selected(i));
							continue;
						}
					}
					inspect(stmt, rest);
				}
				return;
			}
			const typeOf = (expr: string) => {
				if (expr.startsWith("cmd.")) {
					const value = input.get(expr.slice(4));
					ok(value, expr);
					return value;
				}
				if (expr.startsWith("state.") && expr !== "state._tag") {
					const [, key, mark] = expr.split(".");
					ok(key);
					const types = new Set(possible.map((i) => states[i]?.get(key)));
					strictEqual(types.size, 1, expr);
					const value = [...types][0];
					ok(value, expr);
					if (!mark) return value;
					strictEqual(value, "RoutingHysteresisMarks");
					ok(
						[
							"switchAt",
							"switchBackBelow",
							"minDwellMs",
							"failoverAfterMs",
						].includes(mark),
					);
					return mark.endsWith("Ms") ? "NonNegativeMs" : "UnitFraction";
				}
				if (expr === "id") return "FleetId";
				if (
					expr === "EPOCH_ONE" ||
					expr === "decodeEpochNumber(state.epoch + 1)"
				)
					return "EpochNumber";
				if (
					expr === "decodeEpochMs(state.decidedAtMs + state.marks.minDwellMs)"
				)
					return "EpochMs";
				return undefined;
			};
			if (
				ts.isPropertyAccessExpression(node) &&
				/^(cmd|state)\./.test(node.getText()) &&
				node.getText() !== "state._tag"
			)
				ok(typeOf(node.getText()));
			if (ts.isNewExpression(node)) {
				const tag = node.expression.getText(),
					event = ts.isArrayLiteralExpression(node.parent);
				(event ? emitted : refused).add(tag);
				all.add(tag);
				const expected = contract(
					file,
					tag,
					event ? "Domain.Event" : "Domain.Rejection",
				);
				strictEqual(node.arguments?.length, 1);
				const actual = properties(node.arguments?.[0]);
				deepStrictEqual(new Set(actual.keys()), new Set(expected.keys()));
				for (const [key, expr] of actual) {
					strictEqual(
						typeOf(expr.getText()),
						expected.get(key)?.getText(),
						`${tag}.${key}`,
					);
					count++;
				}
			}
			ts.forEachChild(node, (n) => inspect(n, possible));
		}
		inspect(handler, [0, 1, 2]);
		deepStrictEqual([...emitted], members(schema.get("events")));
		deepStrictEqual(refused, new Set(members(schema.get("rejects"))));
	}
	strictEqual(all.size, 16);
	return count;
}
const source = read(
		"../dist/domain/backend-routing/FleetAssignment.aggregate.js",
	),
	view = read("../dist/domain/backend-routing/model.js");
const checked = verify(source, view);
for (const [from, to] of [
	['Domain.Event("FleetSwitchCompleted"', 'Domain.Event("FleetSwitchSealed"'],
	["requiredUtilization: UnitFraction", "requiredUtilization: EpochMs"],
	["active: state.active", "active: state.target"],
	["nowMs: EpochMs", "nowMs: FleetId"],
	["target: FleetMemberName", "target: EpochNumber"],
	["events: [FleetSwitchAborted]", "events: [FleetSwitchCompleted]"],
	["FleetCommandStale, NoSwitchInFlight", "NoSwitchInFlight"],
	['if (state._tag !== "Unassigned")', 'if (state._tag === "Unassigned")'],
] as const) {
	ok(source.includes(from));
	throws(() => verify(source.replace(from, to), view));
}
for (const [from, to] of [
	['"AbortSealedSwitch"', '"CompleteSealedSwitch"'],
	["sealedAtMs: EpochMs", "sealedAtMs: EpochNumber"],
	["aggregates: [FleetAssignment]", "aggregates: []"],
] as const)
	throws(() => verify(source, view.replace(from, to)));
console.log("Fleet schemas and phase-safe constructor fields", checked);
