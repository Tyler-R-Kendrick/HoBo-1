import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const emit = translator(
	new Map(
		Object.entries({
			'"Failure"': "0",
			"lowered._tag": "lowerStatus",
			"lowered.success.waitedSeconds": "waited",
			"lowered.success.appliedTtlSeconds": "lowered",
			previousTtlSeconds: "previous",
			"health._tag": "healthStatus",
			"health.success.healthy": "healthy",
			lastObserved: "lastTime",
			"BigInt(health.success.observedAtMs)": "healthTime",
			"BigInt(proposedAtMs)": "proposed",
			"BigInt(lowered.success.waitedSeconds)": "waited",
			"1000n": "1000",
			"100": "100",
			lowTtlSeconds: "target",
			"applied._tag": "weightStatus",
			"applied.success.appliedWeightPercent": "actual",
			weightPercent: "requested",
			"restored._tag": "restoreStatus",
			"restored.success.restored": "restored",
			"ttlRestored.success.restoredAtMs": "restorationTime",
			"health.success.observedAtMs": "healthTime",
			"ttlRestored._tag": "ttlStatus",
			"ttlRestored.success.appliedTtlSeconds": "ttl",
		}),
	),
);
const checks = new Map<string, string>();
const flags: ts.IfStatement[] = [];
function reconciliation(branch: ts.Block) {
	const gate = branch.parent;
	ok(
		ts.isIfStatement(gate) &&
			gate.thenStatement === branch &&
			!gate.elseStatement,
	);
	flags.push(gate);
}
function checkFlags() {
	const expected: string[] = [];
	function flag(test: string, label: string, reason: string, setup = "") {
		const name = test.startsWith("lowered.")
			? JSON.stringify("flag-" + label)
			: "`flag-" + label + "-${weightPercent}`";
		expected.push(`if (${test}) {
 ${setup}
 yield* Activity.make({name:${name}, execute:flagReconciliation(${reason}),});
 return;
 }`);
	}
	flag(
		'lowered._tag === "Failure"',
		"ttl-reconciliation",
		"lowered.failure.reason",
	);
	flag(
		"lowered.success.waitedSeconds < previousTtlSeconds",
		"ttl-wait-reconciliation",
		'NonEmptyReason.make("ttl-wait-insufficient")',
	);
	flag(
		"lowered.success.appliedTtlSeconds >= previousTtlSeconds",
		"ttl-level-reconciliation",
		'NonEmptyReason.make("ttl-not-lowered")',
	);
	flag(
		"lowered.success.appliedTtlSeconds !== lowTtlSeconds",
		"ttl-mismatch-before-ramp",
		'NonEmptyReason.make("lowered-ttl-mismatch")',
	);
	flag(
		'applied._tag === "Failure"',
		"weight-reconciliation",
		"applied.failure.reason",
	);
	flag(
		"applied.success.appliedWeightPercent !== weightPercent",
		"weight-mismatch",
		'NonEmptyReason.make("weight-mismatch")',
	);
	flag(
		'health._tag === "Failure"',
		"health-reconciliation",
		"health.failure.reason",
	);
	flag(
		"health.success.observedAtMs < lastObserved || BigInt(health.success.observedAtMs) - BigInt(proposedAtMs) < BigInt(lowered.success.waitedSeconds) * 1000n",
		"health-time",
		'NonEmptyReason.make("invalid-health-time")',
	);
	flag(
		'restored._tag === "Failure" || !restored.success.restored',
		"restore-reconciliation",
		"reason",
		'const reason = restored._tag === "Failure" ? restored.failure.reason : NonEmptyReason.make(`incumbent-restoration-unconfirmed:${health.success.summary}`);',
	);
	flag(
		'ttlRestored._tag === "Failure"',
		"ttl-restore-reconciliation",
		"ttlRestored.failure.reason",
	);
	flag(
		"ttlRestored.success.appliedTtlSeconds !== previousTtlSeconds",
		"ttl-mismatch",
		'NonEmptyReason.make("restored-ttl-mismatch")',
	);
	flag(
		"ttlRestored.success.restoredAtMs < health.success.observedAtMs",
		"restore-time",
		'NonEmptyReason.make("invalid-restore-time")',
	);
	strictEqual(flags.length, expected.length);
	flags.sort((a, b) => a.pos - b.pos);
	for (const [i, source] of expected.entries()) {
		const pattern = parse("function* proof(){" + source + "}").statements[0];
		ok(pattern && ts.isFunctionDeclaration(pattern));
		const gate = pattern.body?.statements[0],
			actual = flags[i];
		ok(gate && actual);
		matcher().match(gate, actual);
	}
}
function activity(statement: ts.Statement | undefined, call: string) {
	ok(statement);
	let expression: ts.Expression | undefined;
	if (ts.isVariableStatement(statement)) {
		strictEqual(statement.declarationList.declarations.length, 1);
		expression = statement.declarationList.declarations[0]?.initializer;
	} else {
		ok(ts.isExpressionStatement(statement));
		expression = statement.expression;
	}
	ok(
		expression && ts.isYieldExpression(expression) && expression.asteriskToken,
	);
	let make = expression.expression;
	ok(make && ts.isCallExpression(make));
	if (ts.isPropertyAccessExpression(make.expression)) {
		if (make.expression.name.text === "pipe") {
			if (ts.isVariableStatement(statement))
				strictEqual(make.arguments[0]?.getText(), "Effect.result");
			make = make.expression.expression;
		}
	}
	ok(
		ts.isCallExpression(make) && make.expression.getText() === "Activity.make",
	);
	const config = make.arguments[0];
	ok(config && ts.isObjectLiteralExpression(config));
	const execute = config.properties.find(
		(x) => x.name?.getText() === "execute",
	);
	ok(execute && ts.isPropertyAssignment(execute));
	const expected = parse(call).statements[0];
	ok(expected && ts.isExpressionStatement(expected));
	matcher().match(expected.expression, execute.initializer);
}
function flow(loop: ts.ForOfStatement) {
	ok(ts.isBlock(loop.parent) && ts.isBlock(loop.statement));
	const outer = loop.parent.statements;
	strictEqual(outer.length, 13);
	strictEqual(outer[12], loop);
	strictEqual(loop.expression.getText(), "rampPlan");
	strictEqual(loop.initializer.getText(), "const weightPercent");
	activity(
		outer[3],
		"backend.lowerTtl({routeId:key,ttlSeconds:lowTtlSeconds,previousTtlSeconds,})",
	);
	activity(
		outer[8],
		"routes.send(new RecordTtlLowered({aggregateId:key,expectedVersion:proposalVersion,evidence:decodeLoweredTtlEvidence({previousTtlSeconds,loweredTtlSeconds:lowered.success.appliedTtlSeconds,waitedSeconds:decodeNonNegativeSeconds(lowered.success.waitedSeconds),}),})).pipe(Effect.asVoid)",
	);
	strictEqual(outer[11]?.getText(), "let lastObserved = proposedAtMs;");
	const body = loop.statement.statements;
	strictEqual(body.length, 11);
	activity(body[0], "backend.applyWeight({routeId:key,to,weightPercent,})");
	activity(
		body[3],
		"routes.send(new RecordRampStep({aggregateId:key,expectedVersion,targetWeightPercent:applied.success.appliedWeightPercent,})).pipe(Effect.asVoid)",
	);
	activity(body[5], "backend.observeHealth({routeId:key,to,weightPercent,})");
	strictEqual(
		outer[10]?.getText(),
		"let expectedVersion = proposalVersion + 1;",
	);
	strictEqual(body[4]?.getText(), "expectedVersion = expectedVersion + 1;");
	const guards = [];
	for (const gate of body.slice(6, 8)) {
		ok(
			ts.isIfStatement(gate) &&
				!gate.elseStatement &&
				ts.isBlock(gate.thenStatement),
		);
		reconciliation(gate.thenStatement);
		guards.push(emit(gate.expression));
	}
	checks.set("probe", `(not (or ${guards.join(" ")}))`);
	strictEqual(
		body[8]?.getText(),
		"lastObserved = health.success.observedAtMs;",
	);
	for (const [key, index] of [
		["unhealthy", 9],
		["complete", 10],
	] as const) {
		const branch = body[index];
		ok(
			branch &&
				ts.isIfStatement(branch) &&
				!branch.elseStatement &&
				ts.isBlock(branch.thenStatement),
		);
		const steps = branch.thenStatement.statements;
		strictEqual(steps.length, key === "complete" ? 2 : 8);
		const last = steps.at(-1);
		ok(last && ts.isReturnStatement(last) && !last.expression);
		if (key === "complete") {
			activity(
				steps[0],
				"routes.send(new CompleteTrafficCutover({aggregateId:key,expectedVersion,completedAtMs:health.success.observedAtMs,})).pipe(Effect.asVoid)",
			);
		} else {
			activity(
				steps[0],
				"backend.restoreIncumbent({routeId:key,reason:health.success.summary,})",
			);
			activity(
				steps[2],
				"backend.restoreTtl({routeId:key,ttlSeconds:previousTtlSeconds,})",
			);
			activity(
				steps[6],
				"routes.send(new RollbackTrafficCutover({aggregateId:key,expectedVersion,reason:health.success.summary,rolledBackAtMs:ttlRestored.success.restoredAtMs,})).pipe(Effect.asVoid)",
			);
		}
		checks.set(key, emit(branch.expression));
	}
}
function visit(node: ts.Node) {
	if (ts.isForOfStatement(node)) flow(node);
	if (ts.isVariableStatement(node) && ts.isBlock(node.parent)) {
		const key = node.declarationList.declarations[0]?.name.getText();
		if (
			key &&
			["lowered", "applied", "restored", "ttlRestored"].includes(key)
		) {
			ok(!checks.has(key));
			const guards: string[] = [];
			const following = node.parent.statements.slice(
				node.parent.statements.indexOf(node) + 1,
			);
			const next = following.find((statement) => !ts.isIfStatement(statement));
			ok(next);
			const expected = new Map([
				["lowered", "record-ttl-lowered"],
				["applied", "record-ramp-"],
				["restored", "restore-ttl-"],
				["ttlRestored", "record-rollback-"],
			]);
			const label = expected.get(key);
			ok(label && next.getText().includes(label));
			for (const stmt of following) {
				if (stmt === next) break;
				ok(
					ts.isIfStatement(stmt) &&
						!stmt.elseStatement &&
						ts.isBlock(stmt.thenStatement),
				);
				reconciliation(stmt.thenStatement);
				guards.push(emit(stmt.expression));
			}
			checks.set(key, `(not (or false ${guards.join(" ")}))`);
		}
	}
	ts.forEachChild(node, visit);
}
visit(parse(read("../dist/domain/stations/ProgressiveCutover.saga.js")));
strictEqual(checks.size, 7);
checkFlags();
function script(fault?: string) {
	return read("StationReceipts.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const guard = checks.get(key);
		ok(guard);
		return fault ? guard.replace(fault, "false") : guard;
	});
}
function run(body: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input: body,
		encoding: "utf8",
	}).trim();
}
strictEqual(
	run(script()),
	"sat\nunsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat",
);
for (const term of [
	"(< restorationTime healthTime)",
	"(< waited previous)",
	"(>= lowered previous)",
	"(distinct lowered target)",
	"(distinct actual requested)",
	"(not restored)",
	"(distinct ttl previous)",
	"(= lowerStatus 0)",
	"(= weightStatus 0)",
	"(= restoreStatus 0)",
	"(= ttlStatus 0)",
]) {
	strictEqual(run(script(term)).split("\n")[1], "sat", term);
}
console.log(
	"Compiled cutover receipt gates prove TTL, weight and rollback evidence",
);

for (const term of [
	"(= healthStatus 0)",
	"(< healthTime lastTime)",
	"(< (- healthTime proposed) (* waited 1000))",
	"(not healthy)",
	"(= requested 100)",
]) {
	strictEqual(run(script(term)).split("\n")[6], "sat", term);
}
console.log(
	"Ramp continuation, completion, restoration and reconciliation partition all provider outcomes",
);
