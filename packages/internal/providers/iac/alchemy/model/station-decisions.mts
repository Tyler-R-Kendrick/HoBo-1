import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";
import { verifySubmission } from "./station-port.mts";
import { stationReads } from "./station-reads.mts";
import { verifyStationOutputs } from "./station-schemas.mts";
import { verifySteps } from "./station-step.mts";

const phases = [
	"Unregistered",
	"Steady",
	"TtlLowering",
	"Ramping",
	"RolledBack",
	"ReconciliationRequired",
];
const bindings = new Map(
	Object.entries({
		"ctx.version": "version",
		"cmd.expectedVersion": "wanted",
		"9007199254740991": "cap",
		"1": "1",
		"104": "104",
		"5": "5",
		"100": "100",
		"state._tag": "phase",
		"sameTarget(state.incumbent, cmd.to)": "same",
		"cmd.preconditionsMet": "ready",
		"cmd.expectedIncumbent": "supplied",
		"sameTarget(state.incumbent, cmd.expectedIncumbent)": "incumbent",
		"state.lastCompletedAtMs !== null": "hasCompletion",
		"state.lastRollbackAtMs !== null": "hasRollback",
		"state.lastCompletedAtMs": "lastEnd",
		"state.lastRollbackAtMs": "lastUndo",
		"state.policy.cooldownMs": "delay",
		"state.policy.rollbackCooldownMs": "retry",
		"windowed.swapsInWindow": "swaps",
		"state.policy.maxSwapsPerWindow": "quota",
		"state.ttlSeconds": "ttl",
		"state.registeredTtlSeconds": "ttl",
		"cmd.evidence.previousTtlSeconds": "previous",
		"cmd.evidence.waitedSeconds": "waited",
		"cmd.evidence.loweredTtlSeconds": "low",
		"requestedTtl(state.registeredTtlSeconds)": "request",
		"cmd.targetWeightPercent": "next",
		"state.targetWeightPercent": "weight",
		"state.proposedAtMs": "start",
		"cmd.nowMs": "stamp",
		"cmd.rolledBackAtMs": "stamp",
		"cmd.completedAtMs": "stamp",
		"staleResolution(state, cmd.resolvedAtMs)": "prior",
	}),
);
for (const [i, tag] of phases.entries())
	bindings.set(JSON.stringify(tag), String(i));
const emit = translator(bindings);
const spec = read("StationDecisions.smt2");
const emitted = parse(
	read("../dist/domain/stations/TrafficRoute.aggregate.js"),
);
const commands = new Map(
	Object.entries({
		RegisterTrafficIncumbent: ["registerSpec", "registered"],
		ProposeBudgetMigration: ["proposeSpec", "proposed"],
		RecordTtlLowered: ["lowerSpec", "lowered"],
		RecordRampStep: ["rampSpec", "advanced"],
		CompleteTrafficCutover: ["completeSpec", "completed"],
		RollbackTrafficCutover: ["rollbackSpec", "restored"],
		FlagCutoverReconciliation: ["flagSpec", "flagged"],
		ResolveTrafficCutoverReconciliation: ["resolveSpec", "resolved"],
	}),
);
const refusals = new Map(
	Object.entries({
		"reconciliation-pending": "pending",
		"incumbent-already-registered": "already",
		"cutover-already-in-progress": "running",
		"preconditions-failed": "failed",
		"incumbent-not-registered": "absent",
		"target-matches-incumbent": "unchanged",
		"ttl-not-lowered": "notLowered",
		"ttl-wait-insufficient": "waitMore",
		"ramp-not-monotonic": "regressed",
		"ramp-incomplete": "partial",
		"not-awaiting-reconciliation": "notPending",
	}),
);
const patterns = new Map(
	Object.entries({
		registered:
			"[new TrafficIncumbentRegistered({incumbent:cmd.incumbent,ttlSeconds:cmd.ttlSeconds,policy:cmd.policy,}),]",
		proposed:
			"[new BudgetMigrationProposed({from:state.incumbent,to:cmd.to,reason:cmd.reason,proposedAtMs:cmd.nowMs,swapsInWindow:windowed.swapsInWindow,previousTtlSeconds:state.ttlSeconds,}),]",
		lowered:
			"[new CutoverTtlLowered({ttlSeconds:cmd.evidence.loweredTtlSeconds,}),]",
		advanced:
			"[new CutoverRampAdvanced({targetWeightPercent:cmd.targetWeightPercent,to:state.challenger,}),]",
		completed:
			"[new CutoverCompleted({incumbent:state.challenger,completedAtMs:cmd.completedAtMs,swapsInWindow:nextWindow.swapsInWindow,}),]",
		restored:
			"[new CutoverRolledBack({restored:state.incumbent,reason:cmd.reason,rolledBackAtMs:cmd.rolledBackAtMs,restoredTtlSeconds:state.registeredTtlSeconds,}),]",
		flagged: "[new CutoverReconciliationRequired({reason:cmd.reason})]",
		resolved:
			"[new CutoverReconciliationResolved({incumbent:state.incumbent,ttlSeconds:state.ttlSeconds,policy:state.policy,resolvedAtMs:cmd.resolvedAtMs,}),]",
		inactive: "new CutoverNotInProgress({phase:state._tag})",
		exceeded:
			"new CutoverFlipLimitExceeded({swapsInWindow:windowed.swapsInWindow,maxSwapsPerWindow:state.policy.maxSwapsPerWindow,})",
		completionDelay:
			"new CutoverCooldownActive({nextAllowedAtMs:decodeEpochMs(state.lastCompletedAtMs+state.policy.cooldownMs),nowMs:cmd.nowMs,})",
		rollbackDelay:
			"new CutoverCooldownActive({nextAllowedAtMs:decodeEpochMs(state.lastRollbackAtMs+state.policy.rollbackCooldownMs),nowMs:cmd.nowMs,})",
	}),
);
for (const [reason, result] of refusals)
	patterns.set(result, `new CutoverPreconditionRefused({reason:"${reason}",})`);
const outputs = new Set<string>();
const tests: string[] = [];
const mutations: string[] = [];
function guarded(condition: string) {
	const marker = `(= 0 ${mutations.length + 1})`;
	mutations.push(marker);
	return `(xor ${marker} ${condition})`;
}
function outcome(node: ts.ReturnStatement) {
	for (const [id, text] of patterns) {
		const pattern = parse(`return ${text};`).statements[0];
		ok(pattern);
		try {
			matcher().match(pattern, node);
		} catch (error) {
			if (error instanceof Error && error.name === "AssertionError") continue;
			throw error;
		}
		outputs.add(id);
		return id;
	}
	throw new Error(node.getText());
}
function branch(node: ts.Statement): string {
	if (ts.isBlock(node)) return sequence(node.statements);
	ok(ts.isReturnStatement(node), node.getText());
	return outcome(node);
}
function sequence(statements: readonly ts.Statement[]): string {
	let result = "fallthrough";
	for (const item of [...statements].reverse()) {
		if (ts.isIfStatement(item)) {
			ok(!item.elseStatement);
			result = `(ite ${guarded(emit(item.expression))} ${branch(item.thenStatement)} ${result})`;
		} else if (ts.isVariableStatement(item)) {
			const name = item.declarationList.declarations[0]?.name.getText();
			ok(name === "windowed" || name === "nextWindow");
			const call =
				name === "windowed" ? "decayFlipWindow" : "swapsAfterCompletion";
			const time = name === "windowed" ? "nowMs" : "completedAtMs";
			const pattern = parse(
				`const ${name}=${call}({swapsInWindow:state.swapsInWindow,flipWindowStartMs:state.flipWindowStartMs,policy:state.policy,},cmd.${time});`,
			).statements[0];
			ok(pattern);
			matcher().match(pattern, item);
		} else if (ts.isSwitchStatement(item)) {
			strictEqual(item.expression.getText(), "state._tag");
			strictEqual(result, "fallthrough");
			const tags = new Set(phases);
			let arm = "fallthrough";
			for (const clause of [...item.caseBlock.clauses].reverse()) {
				ok(
					ts.isCaseClause(clause) &&
						ts.isStringLiteral(clause.expression) &&
						tags.delete(clause.expression.text),
				);
				if (clause.statements.length) arm = sequence(clause.statements);
				result = `(ite ${guarded(`(= phase ${emit(clause.expression)})`)} ${arm} ${result})`;
			}
			strictEqual(tags.size, 0);
		} else {
			strictEqual(result, "fallthrough");
			result = branch(item);
		}
	}
	return result;
}
function collect(node: ts.Node) {
	if (ts.isPropertyAssignment(node) && node.name.getText() === "decide") {
		ok(ts.isObjectLiteralExpression(node.initializer));
		for (const entry of node.initializer.properties) {
			ok(
				ts.isPropertyAssignment(entry) &&
					ts.isArrowFunction(entry.initializer) &&
					ts.isBlock(entry.initializer.body),
			);
			const name = entry.name.getText();
			const contract = commands.get(name);
			ok(contract, name);
			commands.delete(name);
			const [expected, accepted] = contract;
			ok(expected && accepted);
			deepStrictEqual(
				entry.initializer.parameters.map((p) => p.getText()),
				accepted === "registered" ? ["state", "cmd"] : ["state", "cmd", "ctx"],
			);
			const actual = sequence(entry.initializer.body.statements);
			tests.push(`(define-fun ${name} () Result ${actual})
 (push)(assert (distinct ${name} ${expected}))(check-sat)(pop)
 (push)(assert (= ${name} ${accepted}))(check-sat)(pop)
 (push)(assert (= ${name} fallthrough))(check-sat)(pop)`);
		}
	} else ts.forEachChild(node, collect);
}
collect(emitted);
strictEqual(commands.size, 0);
deepStrictEqual(outputs, new Set(patterns.keys()));
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input,
		encoding: "utf8",
	}).trim();
const program = `${spec}\n${tests.join("\n")}`;
strictEqual(run(program), "unsat\nsat\nunsat\n".repeat(8).trim());
for (const id of outputs) {
	const changed = tests
		.join("\n")
		.replaceAll(new RegExp(`\\b${id}\\b`, "g"), "fallthrough");
	ok(
		run(`${spec}\n${changed}`)
			.split("\n")
			.some((x, i) => i % 3 === 0 && x === "sat"),
		id,
	);
}
console.log(
	"Eight compiled station decisions preserve first refusal, event payload and exhaustive phase coverage",
);
for (const marker of mutations) {
	ok(
		run(program.replaceAll(marker, "true"))
			.split("\n")
			.some((v, i) => i % 3 === 0 && v === "sat"),
		marker,
	);
}
let fields = 0;
for (const text of patterns.values()) {
	const statement = parse(`return ${text};`).statements[0];
	ok(statement);
	function corrupt(node: ts.Node) {
		if (ts.isPropertyAssignment(node)) {
			const code = statement?.getText();
			ok(code);
			const changed = parse(
				code.slice(0, node.initializer.getStart()) +
					"unexpected" +
					code.slice(node.initializer.end),
			).statements[0];
			ok(changed && ts.isReturnStatement(changed));
			throws(() => outcome(changed));
			fields++;
		}
		ts.forEachChild(node, corrupt);
	}
	corrupt(statement);
}
console.log(
	mutations.length,
	"guard inversions and",
	fields,
	"changed event and refusal fields detected",
);
const identifier = emitted.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "sameTarget",
);
const signature = parse("function sameTarget(left,right){return $test;}")
	.statements[0];
const targetCheck = matcher();
ok(identifier && signature);
targetCheck.match(signature, identifier);
const rulePattern = parse(
	"const rules={migrationBinding:({before,command,after})=>$rule};",
).statements[0];
ok(rulePattern && ts.isVariableStatement(rulePattern));
const properties = rulePattern.declarationList.declarations[0]?.initializer;
ok(properties && ts.isObjectLiteralExpression(properties));
const label = properties.properties[0];
ok(label);
function inspect(node: ts.Node) {
	if (
		ts.isPropertyAssignment(node) &&
		node.name.getText() === "migrationBinding"
	) {
		ok(label);
		targetCheck.match(label, node);
	}
	ts.forEachChild(node, inspect);
}
inspect(emitted);
const tagList = parse(read("../dist/domain/stations/ids.js")).statements.find(
	(n) =>
		ts.isVariableStatement(n) &&
		n.declarationList.declarations[0]?.name.getText() === "CutoverPhase",
);
const tags = parse(
	`export const CutoverPhase=Schema.Literals([${phases.map((tag) => JSON.stringify(tag)).join(",")},]);`,
).statements[0];
ok(tags && tagList);
targetCheck.match(tags, tagList);
for (const [expr, name] of Object.entries({
	"left.provider": "(provider left)",
	"right.provider": "(provider right)",
	"left.backendId": "(backend left)",
	"right.backendId": "(backend right)",
	'command._tag !== "ProposeBudgetMigration"': "(not proposedCommand)",
	"before._tag": "phase",
	"after._tag": "afterPhase",
	"command.preconditionsMet": "ready",
	"command.expectedIncumbent": "supplied",
	"sameTarget(before.incumbent, command.expectedIncumbent)":
		"(identical current expected)",
	"sameTarget(after.challenger, command.to)": "(identical after destination)",
	"sameTarget(before.incumbent, command.to)": "(identical current destination)",
}))
	bindings.set(expr, name);
const decision = tests
	.find((s) => s.startsWith("(define-fun ProposeBudgetMigration "))
	?.split("(push)")[0];
ok(decision);
const targets =
	`${spec}\n${decision}` +
	read("StationTargets.smt2").replace(/@(\w+)/g, (_, id: string) => {
		const node = targetCheck.capture.get(`$${id}`);
		ok(node);
		return emit(node);
	});
strictEqual(run(targets), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= (backend left) (backend right))", "true"],
	["(= (provider left) (provider right))", "true"],
	["(identical after destination)", "true"],
	["(not supplied)", "true"],
	["(= afterPhase 2)", "true"],
	["(not (identical current destination))", "true"],
] as const)
	strictEqual(run(targets.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Migration binding preserves both provider and backend identity for every accepted proposal",
);
const schemas = read("../dist/domain/stations/ids.js");
const outputCheck = verifyStationOutputs(emitted, parse(schemas));
const reachability = tests.map((t) => t.split("(push)")[0]).join("\n");
verifySubmission(spec + "\n" + reachability, targets);
const checks: string[] = [];
const answers: string[] = [];
for (const [name, allowed] of outputCheck.accepted) {
	for (const [index] of phases.entries()) {
		checks.push(
			`(push)(assert (and (= phase ${index}) (or ${["registered", "proposed", "lowered", "advanced", "completed", "restored", "flagged", "resolved"].map((tag) => `(= ${name} ${tag})`).join(" ")})))(check-sat)(pop)`,
		);
		answers.push(allowed.includes(index) ? "sat" : "unsat");
	}
}
strictEqual(
	run([spec, reachability, ...checks].join("\n")),
	answers.join("\n"),
);
const body = emitted.getFullText();
for (const [from, to] of [
	["incumbent: CloudBackendTarget,", "incumbent: NonEmptyReason,"],
	["ttlSeconds: TtlSeconds,", "ttlSeconds: EpochMs,"],
	["events: [TrafficIncumbentRegistered]", "events: [BudgetMigrationProposed]"],
	["rejects: [CutoverPreconditionRefused]", "rejects: []"],
	["phase: CutoverPhase", "phase: NonEmptyReason"],
	["reason: CutoverRefusalReason", "reason: NonEmptyReason"],
] as const)
	throws(() =>
		verifyStationOutputs(parse(body.replace(from, to)), parse(schemas)),
	);
throws(() =>
	verifyStationOutputs(
		emitted,
		parse(schemas.replace('"ramp-incomplete"', '"unexpected"')),
	),
);
console.log(
	outputCheck.fields,
	"station payload fields checked against event and refusal declarations in every admissible phase",
);
const access = stationReads(emitted, outputCheck, emit);
strictEqual(run(spec + access.assertion), "unsat");
for (const [from, to] of [
	[
		"state.lastCompletedAtMs !== null &&",
		"state.lastCompletedAtMs !== null ||",
	],
	["cmd.expectedIncumbent &&", "!cmd.expectedIncumbent &&"],
	['state._tag !== "Ramping"', 'state._tag === "Ramping"'],
	[
		"ctx.version > 9007199254740991 - 104",
		"state.proposedAtMs > 9007199254740991 - 104",
	],
	[
		"state.lastCompletedAtMs > 9007199254740991 - state.policy.cooldownMs",
		"state.lastCompletedAtMs > 9007199254740991",
	],
] as const) {
	const start = body.indexOf("decide: {");
	ok(start > 0);
	const mutated = body.slice(0, start) + body.slice(start).replace(from, to);
	ok(mutated !== body, from);
	strictEqual(
		run(spec + stationReads(parse(mutated), outputCheck, emit).assertion),
		"sat",
		from,
	);
}
console.log(
	access.count,
	"compiled station field, nullable value and exact arithmetic obligations checked",
);

for (const local of ["windowed", "nextWindow"]) {
	const mutated = body.replace("const " + local + " =", "const other =");
	ok(mutated !== body);
	throws(() => stationReads(parse(mutated), outputCheck, emit), {
		code: "ERR_ASSERTION",
	});
}
const identity = targetCheck.capture.get("$test");
ok(identity);
verifySteps(
	emitted,
	spec + reachability,
	emit(identity),
	phases,
	patterns,
	run,
);
