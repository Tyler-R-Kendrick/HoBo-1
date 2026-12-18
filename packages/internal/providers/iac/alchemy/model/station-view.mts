import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse, read, translator } from "./routing-syntax.mts";

import { stationWindow } from "./station-arithmetic.mts";

const phases = [
	"Unregistered",
	"Steady",
	"TtlLowering",
	"Ramping",
	"RolledBack",
	"ReconciliationRequired",
];
const names = new Map<string, string>(
	phases.map((phase, i) => [JSON.stringify(phase), String(i)]),
);
names.set("state._tag", "phase");
for (const zero of ["ZERO_WEIGHT", "ZERO_SWAPS", "ZERO_COUNT"])
	names.set(zero, "0");
names.set("null", "(- 1)");
const inputs = [
	"phase",
	"incumbent",
	"challenger",
	"ttlSeconds",
	"swapsInWindow",
	"targetWeightPercent",
	"reason",
	"incoming",
	"restored",
	"to",
	"weight",
	"restoredTtl",
	"ttl",
	"why",
	"count",
	"lastCompletedAtMs",
	"lastRollbackAtMs",
	"proposedAtMs",
	"incomingProposal",
	"completed",
	"rolledBack",
	"resolved",
	"stale",
];
for (const clock of ["lastCompletedAtMs", "lastRollbackAtMs", "proposedAtMs"])
	names.set(`state.${clock}`, clock);
names.set("staleResolution(state, event.resolvedAtMs)", "(= stale 1)");
for (const key of inputs.slice(1, 7)) names.set(`state.${key}`, key);
names.set("state.swapsCompleted", "swapsInWindow");
for (const [key, term] of Object.entries({
	proposedAtMs: "incomingProposal",
	completedAtMs: "completed",
	rolledBackAtMs: "rolledBack",
	resolvedAtMs: "resolved",
	incumbent: "incoming",
	restored: "restored",
	to: "to",
	targetWeightPercent: "weight",
	restoredTtlSeconds: "restoredTtl",
	ttlSeconds: "ttl",
	reason: "why",
	swapsInWindow: "count",
}))
	names.set(`event.${key}`, term);
for (const [source, symbol] of Object.entries({
	"state.policy": "policy",
	"event.policy": "newPolicy",
	"state.registeredTtlSeconds": "originalTtl",
	"event.previousTtlSeconds": "priorTtl",
	"state.flipWindowStartMs": "windowStart",
	"windowed.flipWindowStartMs": "decayedStart",
	"nextWindow.flipWindowStartMs": "completedStart",
})) {
	names.set(source, symbol);
	inputs.push(symbol);
}
names.set("windowed.swapsInWindow", "proposalReplay");
names.set("nextWindow.swapsInWindow", "completionReplay");
const emit = translator(names);

function fields(obj: ts.Expression) {
	ok(ts.isObjectLiteralExpression(obj));
	const values = new Map<string, ts.Expression>();
	for (const item of obj.properties) {
		ok(ts.isPropertyAssignment(item));
		const name = item.name.getText();
		ok(!values.has(name));
		values.set(name, item.initializer);
	}
	return values;
}
function stateFields(phase: string, view: boolean) {
	const expected = new Map<string, string>();
	if (view) expected.set("sourceVersion", "Schema.Int");
	if (phase === "Unregistered") return expected;
	const migrating = phase === "TtlLowering" || phase === "Ramping";
	const reconciling = phase === "ReconciliationRequired";
	expected.set("incumbent", "CloudBackendTarget");
	expected.set("ttlSeconds", "TtlSeconds");
	expected.set("lastCompletedAtMs", "Schema.NullOr(EpochMs)");
	expected.set(view ? "swapsCompleted" : "swapsInWindow", "NonNegativeCount");
	if (!view) {
		expected.set("policy", "StabilityPolicy");
		expected.set("flipWindowStartMs", "Schema.NullOr(EpochMs)");
		if (migrating) expected.set("registeredTtlSeconds", "TtlSeconds");
	}
	if (migrating) {
		expected.set("challenger", "CloudBackendTarget");
		expected.set("proposedAtMs", "EpochMs");
	} else expected.set("lastRollbackAtMs", "Schema.NullOr(EpochMs)");
	if (reconciling) expected.set("proposedAtMs", "Schema.NullOr(EpochMs)");
	if (phase === "Ramping")
		expected.set("targetWeightPercent", "RampWeightPercent");
	if (phase === "RolledBack" || reconciling)
		expected.set("reason", "NonEmptyReason");
	return expected;
}
function checkStationFields(values: Map<string, ts.Expression>, view: boolean) {
	const tag = values.get("_tag");
	ok(tag && ts.isStringLiteral(tag) && phases.includes(tag.text));
	deepStrictEqual(
		[...values.keys()].sort(),
		["_tag", ...stateFields(tag.text, view).keys()].sort(),
		tag.text,
	);
}
function reducers(file: string) {
	let table: ReturnType<typeof fields> | undefined;
	const isView = file === "model";
	const union = isView ? "TrafficRoutingViewState" : "TrafficRouteState";
	const variants = new Map(
		phases.map((phase) => [`${phase}Route${isView ? "View" : "State"}`, phase]),
	);
	const variantNames = [...variants.keys()];
	let checkedUnion = false;
	const initial = isView ? "INITIAL_VIEW_STATE" : "INITIAL_TRAFFIC_ROUTE_STATE";
	const required = new Map([
		[
			initial,
			isView
				? '{_tag:"Unregistered",sourceVersion:0,}'
				: '{_tag:"Unregistered",}',
		],
		[isView ? "ZERO_SWAPS" : "ZERO_COUNT", "decodeNonNegativeCount(0)"],
		[
			"ZERO_WEIGHT",
			isView
				? "decodeRampWeightPercent(0)"
				: "Schema.decodeSync(RampWeightPercent)(0)",
		],
	]);
	function walk(node: ts.Node) {
		if (ts.isVariableDeclaration(node)) {
			const key = node.name.getText();
			const phase = variants.get(key);
			if (phase || key === union) {
				const call = node.initializer;
				ok(call && ts.isCallExpression(call) && !call.questionDotToken);
				if (phase) {
					strictEqual(call.expression.getText(), "Schema.TaggedStruct");
					const [name, definition] = call.arguments;
					strictEqual(call.arguments.length, 2);
					ok(
						name &&
							ts.isStringLiteral(name) &&
							name.text === phase &&
							definition,
					);
					const actual = new Map(
						Array.from(fields(definition), ([field, value]) => [
							field,
							value.getText(),
						]),
					);
					deepStrictEqual(actual, stateFields(phase, isView), key);
					variants.delete(key);
				} else {
					strictEqual(call.expression.getText(), "Schema.Union");
					const [args] = call.arguments;
					ok(
						args &&
							ts.isArrayLiteralExpression(args) &&
							call.arguments.length === 1 &&
							!checkedUnion,
					);
					deepStrictEqual(
						args.elements.map((e) => e.getText()),
						variantNames,
					);
					checkedUnion = true;
				}
			}
		}
		if (ts.isVariableDeclaration(node) && required.has(node.name.getText())) {
			strictEqual(
				node.initializer?.getText().replaceAll(/\s/g, ""),
				required.get(node.name.getText()),
			);
			required.delete(node.name.getText());
		}
		if (ts.isPropertyAssignment(node) && node.name.getText() === "evolve") {
			ok(ts.isObjectLiteralExpression(node.parent));
			const config = fields(node.parent);
			strictEqual(config.get("initial")?.getText(), initial);
			strictEqual(config.get("state")?.getText(), union);
			if (isView) {
				strictEqual(config.get("key")?.getText(), "TrafficRoute");
				strictEqual(config.get("from")?.getText(), "[TrafficRoute]");
			} else
				strictEqual(
					config.get("keyOf")?.getText(),
					"(command) => command.aggregateId",
				);
			ok(!table);
			table = fields(node.initializer);
		}
		ts.forEachChild(node, walk);
	}
	walk(parse(read(`../dist/domain/stations/${file}.js`)));
	strictEqual(required.size + variants.size, 0);
	ok(checkedUnion);
	ok(table);
	return table;
}
function transition(fn: ts.Expression, projected = false) {
	ok(ts.isArrowFunction(fn));
	deepStrictEqual(
		fn.parameters.map((x) => x.getText()),
		projected ? ["state", "event", "{ envelope }"] : ["state", "event"],
	);
	let guard = "false";
	let value = fn.body;
	if (ts.isBlock(value)) {
		const statements = [...value.statements];
		if (projected)
			strictEqual(
				statements.shift()?.getText(),
				"requireNextSequence(state.sourceVersion, envelope.seq);",
			);
		const first = statements[0];
		ok(first && ts.isIfStatement(first) && !first.elseStatement);
		guard = emit(first.expression);
		ok(
			ts.isBlock(first.thenStatement) &&
				first.thenStatement.statements.length === 1,
		);
		const skip = first.thenStatement.statements[0];
		ok(
			skip &&
				ts.isReturnStatement(skip) &&
				skip.expression?.getText() === "state",
		);
		const last = statements.at(-1);
		ok(last && ts.isReturnStatement(last) && last.expression);
		for (const middle of statements.slice(1, -1))
			ok(
				ts.isVariableStatement(middle) &&
					/^(const windowed = decayFlipWindow|const nextWindow = swapsAfterCompletion)/.test(
						middle.getText(),
					),
			);
		value = last.expression;
	}
	if (ts.isParenthesizedExpression(value)) value = value.expression;
	return { guard, values: fields(value) };
}
const aggregate = reducers("TrafficRoute.aggregate");
const view = reducers("model");
deepStrictEqual([...view.keys()].sort(), [...aggregate.keys()].sort());
strictEqual(view.size, 8);
ok(
	view.has("TrafficIncumbentRegistered") &&
		view.has("CutoverReconciliationRequired"),
);
const header = [
	"(set-logic QF_LIA)",
	...inputs.map((x) => `(declare-const ${x} Int)`),
	stationWindow,
	"(assert (and (>= phase 0) (< phase 6)))",
].join("\n");
function check(predicate: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input: `${header}\n(assert ${predicate})(check-sat)`,
		encoding: "utf8",
	}).trim();
}
const moving = "(or (= phase 2) (= phase 3))";
const idle = "(or (= phase 1) (= phase 4))";
const replays = new Map<string, [string, string, Record<string, string>]>([
	[
		"TrafficIncumbentRegistered",
		[
			"(= phase 0)",
			"Steady",
			{
				incumbent: "incoming",
				policy: "newPolicy",
				ttlSeconds: "ttl",
				swapsInWindow: "0",
				flipWindowStartMs: "(- 1)",
				lastCompletedAtMs: "(- 1)",
				lastRollbackAtMs: "(- 1)",
			},
		],
	],
	[
		"BudgetMigrationProposed",
		[
			idle,
			"TtlLowering",
			{
				challenger: "to",
				registeredTtlSeconds: "priorTtl",
				proposedAtMs: "incomingProposal",
				swapsInWindow:
					"(ite (and opened (> incomingProposal (+ start span))) 0 swapsInWindow)",
				flipWindowStartMs: "decayedStart",
			},
		],
	],
	[
		"CutoverTtlLowered",
		[
			"(= phase 2)",
			"Ramping",
			{
				ttlSeconds: "ttl",
				targetWeightPercent: "0",
			},
		],
	],
	[
		"CutoverRampAdvanced",
		["(= phase 3)", "Ramping", { targetWeightPercent: "weight" }],
	],
	[
		"CutoverCompleted",
		[
			"(= phase 3)",
			"Steady",
			{
				incumbent: "incoming",
				swapsInWindow:
					"(ite (and opened (<= completed (+ start span))) (+ swapsInWindow 1) 1)",
				flipWindowStartMs: "completedStart",
				lastCompletedAtMs: "completed",
				lastRollbackAtMs: "(- 1)",
			},
		],
	],
	[
		"CutoverRolledBack",
		[
			moving,
			"RolledBack",
			{
				incumbent: "restored",
				ttlSeconds: "restoredTtl",
				lastRollbackAtMs: "rolledBack",
				reason: "why",
			},
		],
	],
	[
		"CutoverReconciliationRequired",
		[
			"(> phase 0)",
			"ReconciliationRequired",
			{
				lastRollbackAtMs: `(ite ${moving} (- 1) lastRollbackAtMs)`,
				proposedAtMs: `(ite ${idle} (- 1) proposedAtMs)`,
				reason: "why",
			},
		],
	],
	[
		"CutoverReconciliationResolved",
		[
			"(and (= phase 5) (distinct stale 1))",
			"Steady",
			{ lastCompletedAtMs: "resolved" },
		],
	],
]);
let checkedFields = 0;
for (const [name, fn] of view) {
	const source = aggregate.get(name);
	ok(source);
	const a = transition(source),
		v = transition(fn, true);
	for (const [record, isView] of [
		[a.values, false],
		[v.values, true],
	] as const) {
		checkStationFields(record, isView);
		for (const key of record.keys()) {
			const missing = new Map(record);
			missing.delete(key);
			throws(() => checkStationFields(missing, isView), {
				name: "AssertionError",
			});
		}
	}
	strictEqual(v.values.get("sourceVersion")?.getText(), "envelope.seq");
	v.values.delete("sourceVersion");
	const rule = replays.get(name);
	ok(rule, name);
	const [enabled, destination, updates] = rule;
	const obligations = [`(= (not ${a.guard}) ${enabled})`];
	strictEqual(check(enabled), "sat", name);
	for (const [key, value] of a.values) {
		const term =
			key === "_tag"
				? String(phases.indexOf(destination))
				: (updates[key] ?? names.get(`state.${key}`));
		ok(term, `${name}.${key}`);
		obligations.push(`(=> ${enabled} (= ${emit(value)} ${term}))`);
		checkedFields++;
	}
	strictEqual(check(`(not (and ${obligations.join(" ")}))`), "unsat", name);
	const tag = a.values.get("_tag");
	ok(tag);
	const after = `(ite ${a.guard} phase ${emit(tag)})`;
	const staysRegistered = `(and (> ${after} 0) (< ${after} 6))`;
	strictEqual(
		check(`(and (> phase 0) (not ${staysRegistered}))`),
		"unsat",
		name,
	);
	if (name === "TrafficIncumbentRegistered")
		strictEqual(check(`(and (= phase 0) (distinct ${after} 1))`), "unsat");
	if (name === "CutoverReconciliationRequired")
		strictEqual(check(`(and (> phase 0) (distinct ${after} 5))`), "unsat");
	const equal = [`(= ${a.guard} ${v.guard})`];
	const keys = [
		"_tag",
		"incumbent",
		"challenger",
		"ttlSeconds",
		"targetWeightPercent",
		"reason",
		"swapsCompleted",
		"lastCompletedAtMs",
		"lastRollbackAtMs",
		"proposedAtMs",
	];
	for (const field of v.values.keys()) ok(keys.includes(field), field);
	for (const key of keys) {
		const left = a.values.get(key === "swapsCompleted" ? "swapsInWindow" : key);
		const right = v.values.get(key);
		if (!left && !right) continue;
		ok(left && right, `${name}.${key}`);
		equal.push(`(=> (not ${a.guard}) (= ${emit(left)} ${emit(right)}))`);
	}
	let emitted = "true";
	if (name === "BudgetMigrationProposed" || name === "CutoverCompleted") {
		const proposal = name === "BudgetMigrationProposed";
		const record = proposal ? "proposalRecord" : "completionRecord";
		const replay = proposal ? "proposalReplay" : "completionReplay";
		const expected = proposal ? "expectedProposal" : "expectedCompletion";
		const clock = proposal ? "incomingProposal" : "completed";
		emitted = `(and (= ${clock} commandTime) (= count ${record}))`;
		const valid = `(and (= count ${expected}) (= ${replay} ${expected}))`;
		const replayClock = `(= ${clock} commandTime)`;
		strictEqual(
			check(`(and ${replayClock} (distinct ${replay} ${expected}))`),
			"unsat",
			name,
		);
		strictEqual(
			check(`(and ${replayClock} (not ${a.guard}) (distinct count ${replay}))`),
			"sat",
			name,
		);
		equal.push(valid);
		for (const example of [
			"(and opened (= commandTime (+ start span)))",
			"(and opened (= commandTime (+ start span 1)) (= swapsInWindow 2))",
			"(and (not opened) (= swapsInWindow 0))",
		])
			strictEqual(
				check(`(and ${emitted} (not ${a.guard}) ${example} ${valid})`),
				"sat",
				name,
			);
		for (const change of [
			emitted.replace(record, "swapsInWindow"),
			emitted.replace("commandTime", "(+ commandTime 1)"),
			emitted.replace(record, `(+ ${record} 1)`),
		])
			strictEqual(
				check(`(and ${change} (not ${a.guard}) (not ${valid}))`),
				"sat",
				name,
			);
	}
	const mismatch = `(and ${emitted} (not (and ${equal.join(" ")})))`;
	strictEqual(check(mismatch), "unsat", name);
	strictEqual(
		check(mismatch.replace(/(\(=> \(not .*?\) \(= \d+ )\d+\)/, "$1(- 1))")),
		"sat",
		name,
	);
}
console.log(
	checkedFields,
	"station fields preserve the six tagged schemas and all eight view projections",
);

export function verifyTtlHistory(
	floor: string,
	target: string,
	blocked: string,
) {
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:12"], {
			input,
			encoding: "utf8",
		}).trim();
	const base = read("StationTtlHistory.smt2")
		.replace("@floor", floor)
		.replace("@target", target)
		.replace("@blocked", blocked);
	const mutations = new Map<string, [string, string]>([
		[
			"TrafficIncumbentRegistered",
			["nextTtl () Int ttl)", "nextTtl () Int 31)"],
		],
		[
			"BudgetMigrationProposed",
			["nextOriginal () Int priorTtl)", "nextOriginal () Int 5)"],
		],
		[
			"CutoverTtlLowered",
			["nextTtl () Int ttl)", "nextTtl () Int ttlSeconds)"],
		],
		[
			"CutoverRampAdvanced",
			["nextOriginal () Int originalTtl)", "nextOriginal () Int ttlSeconds)"],
		],
		[
			"CutoverCompleted",
			["nextTtl () Int ttlSeconds)", "nextTtl () Int originalTtl)"],
		],
		[
			"CutoverRolledBack",
			["nextTtl () Int restoredTtl)", "nextTtl () Int 31)"],
		],
		[
			"CutoverReconciliationRequired",
			["nextTtl () Int ttlSeconds)", "nextTtl () Int 31)"],
		],
		[
			"CutoverReconciliationResolved",
			["nextTtl () Int ttlSeconds)", "nextTtl () Int 31)"],
		],
	]);
	for (const [name, fn] of aggregate) {
		const { values, guard } = transition(fn);
		const tag = values.get("_tag"),
			live = values.get("ttlSeconds"),
			saved = values.get("registeredTtlSeconds");
		ok(tag && live);
		const program = base
			.replace("@skip", guard)
			.replace(
				"@allowed",
				name === "BudgetMigrationProposed"
					? "(not (blocked ttlSeconds))"
					: "true",
			)
			.replace("@tag", emit(tag))
			.replace("@ttl", emit(live))
			.replace("@saved", saved ? emit(saved) : "0")
			.replace(
				"@completed",
				name === "CutoverCompleted" ? "(+ count 1)" : "count",
			);
		strictEqual(run(program), "sat\nunsat", name);
		const change = mutations.get(name);
		ok(change);
		strictEqual(run(program.replace(...change)), "sat\nsat", name);
		mutations.delete(name);
		if (name === "CutoverCompleted") {
			strictEqual(
				run(program + "\n(assert (= count 25))(check-sat)"),
				"sat\nunsat\nsat",
			);
			strictEqual(
				run(program.replace("(<= completed 26)", "(<= completed 25)")),
				"sat\nsat",
			);
		}
	}
	strictEqual(mutations.size, 0);
	console.log(
		"All eight station reducers preserve the TTL bound of 26 successful migrations per registration",
	);
}
export function stationProjection(event: string) {
	const fn = aggregate.get(event);
	ok(fn, event);
	const step = transition(fn);
	return {
		guard: step.guard,
		fields: new Map([...step.values].map(([key, value]) => [key, emit(value)])),
	};
}
