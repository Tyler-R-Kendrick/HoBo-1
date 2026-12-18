import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";

const transitions = [
	[
		"FleetAssignmentInitialized",
		"Unassigned",
		"Active",
		"event",
		"event",
		"decidedAtMs",
	],
	[
		"FleetSwitchSealed",
		"Active",
		"SwitchSealed",
		"state",
		"state",
		"decidedAtMs",
	],
	[
		"FleetSwitchCompleted",
		"SwitchSealed",
		"Active",
		"event",
		"state",
		"completedAtMs",
	],
	[
		"FleetSwitchAborted",
		"SwitchSealed",
		"Active",
		"state",
		"state",
		"decidedAtMs",
	],
	[
		"FleetFailoverPromoted",
		"Active",
		"Active",
		"event",
		"state",
		"promotedAtMs",
	],
] as const;
function schema(view: boolean) {
	const initial = view ? "INITIAL_VIEW_STATE" : "INITIAL_FLEET_STATE";
	const project = transitions.map(
		([name, before, after, origin, roster, at]) => {
			const fields = [
				`_tag:"${after}"`,
				`epoch:${origin}.epoch`,
				`active:${origin}.active`,
				...(after === "SwitchSealed" ? ["target:event.target"] : []),
				...(view ? [] : [`members:${roster}.members`, `marks:${roster}.marks`]),
				`decidedAtMs:${origin}.${at}`,
				...(after === "SwitchSealed"
					? ["sealedAtMs:event.sealedAtMs", "reason:event.reason"]
					: []),
			];
			if (view) fields.splice(1, 0, "sourceVersion:envelope.seq");
			const args = view
				? name === "FleetSwitchAborted"
					? "state,_event,{envelope}"
					: "state,event,{envelope}"
				: name === "FleetSwitchAborted"
					? "state"
					: "state,event";
			const gate = view
				? "requireNextSequence(state.sourceVersion,envelope.seq);"
				: "";
			return `${name}:(${args})=>{${gate}if(state._tag!=="${before}"){return state;}return {${fields.join(",")},};}`;
		},
	);
	const statement = parse(`const replay={${project.join(",")},}`).statements[0];
	ok(statement && ts.isVariableStatement(statement));
	const expected = statement.declarationList.declarations[0]?.initializer;
	ok(expected);
	return (source: string) => {
		const constants = new Map([
			[
				initial,
				view ? '{_tag:"Unassigned",sourceVersion:0,}' : '{_tag:"Unassigned",}',
			],
		]);
		if (!view) constants.set("EPOCH_ONE", "decodeEpochNumber(1)");
		const props = new Map([["initial", initial]]);
		if (view) {
			props.set("from", "[FleetAssignment]");
			props.set("key", "FleetAssignment");
		} else props.set("keyOf", "(command)=>command.aggregateId");
		const matched: string[] = [];
		function visit(n: ts.Node) {
			if (ts.isVariableDeclaration(n) && constants.has(n.name.getText())) {
				strictEqual(
					n.initializer?.getText().replaceAll(/\s/g, ""),
					constants.get(n.name.getText()),
				);
				constants.delete(n.name.getText());
			}
			if (ts.isPropertyAssignment(n) && n.name.getText() === "evolve") {
				ok(ts.isObjectLiteralExpression(n.parent) && expected);
				for (const item of n.parent.properties) {
					ok(ts.isPropertyAssignment(item));
					const key = item.name.getText();
					if (props.has(key)) {
						strictEqual(
							item.initializer.getText().replaceAll(/\s/g, ""),
							props.get(key),
						);
						props.delete(key);
					}
				}
				matcher().match(expected, n.initializer);
				matched.push(n.name.getText());
			}
			ts.forEachChild(n, visit);
		}
		visit(parse(source));
		deepStrictEqual(matched, ["evolve"]);
		strictEqual(constants.size + props.size, 0);
	};
}
for (const view of [true, false]) {
	const verify = schema(view);
	const source = read(
		`../dist/domain/backend-routing/${view ? "model" : "FleetAssignment.aggregate"}.js`,
	);
	verify(source);
	for (const [before, after] of [
		["epoch: state.epoch", "epoch: event.epoch"],
		["active: event.active", "active: state.active"],
		["target: event.target", "target: state.active"],
		["event.completedAtMs", "state.decidedAtMs"],
		["event.promotedAtMs", "event.completedAtMs"],
		['state._tag !== "SwitchSealed"', 'state._tag !== "Active"'],
		["reason: event.reason", "reason: state.reason"],
		['_tag: "Unassigned"', '_tag: "Active"'],
	] as const) {
		let changed = 0;
		for (const match of source.matchAll(
			new RegExp(before.replaceAll(".", "\\."), "g"),
		)) {
			if (
				match.index < source.indexOf("evolve:") &&
				!before.includes("Unassigned")
			)
				continue;
			changed++;
			throws(
				() =>
					verify(
						source.slice(0, match.index) +
							after +
							source.slice(match.index + before.length),
					),
				before,
			);
		}
		ok(changed, before);
	}
}
console.log(
	"All five fleet reducers commute with view projection for arbitrary records and reject wrong-phase events",
);
