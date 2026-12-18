import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import { read, translator } from "./routing-syntax.mts";
import { stationProjection } from "./station-view.mts";

export function verifySteps(
	file: ts.SourceFile,
	program: string,
	identity: string,
	phases: string[],
	patterns: Map<string, string>,
	run: (s: string) => string,
) {
	const pairs = [
		["RegisterTrafficIncumbent", "registered", "TrafficIncumbentRegistered"],
		["ProposeBudgetMigration", "proposed", "BudgetMigrationProposed"],
		["RecordTtlLowered", "lowered", "CutoverTtlLowered"],
		["RecordRampStep", "advanced", "CutoverRampAdvanced"],
		["CompleteTrafficCutover", "completed", "CutoverCompleted"],
		["RollbackTrafficCutover", "restored", "CutoverRolledBack"],
		["FlagCutoverReconciliation", "flagged", "CutoverReconciliationRequired"],
		[
			"ResolveTrafficCutoverReconciliation",
			"resolved",
			"CutoverReconciliationResolved",
		],
	] as const;
	const rules = new Map<string, ts.ConciseBody>();
	function collect(n: ts.Node) {
		if (
			ts.isPropertyAssignment(n) &&
			["transitions", "invariants"].includes(n.name.getText())
		) {
			ok(ts.isObjectLiteralExpression(n.initializer));
			for (const field of n.initializer.properties) {
				ok(
					ts.isPropertyAssignment(field) &&
						ts.isArrowFunction(field.initializer),
				);
				const name = field.name.getText();
				ok(!rules.has(name));
				strictEqual(field.initializer.parameters.length, 1);
				const param = field.initializer.parameters[0]
					?.getText()
					.replaceAll(" ", "");
				ok(
					name === "swapCapacity"
						? param === "state"
						: param === "{before,after,command}" ||
								param === "{before,command,after}",
				);
				rules.set(name, field.initializer.body);
			}
		}
		ts.forEachChild(n, collect);
	}
	collect(file);
	strictEqual(rules.size, 10);
	const base =
		program + "\n" + read("StationStep.smt2").replace("@identity", identity);
	const inputs = new Map(
		Object.entries({
			"before._tag": "phase",
			"before.targetWeightPercent": "weight",
			"before.registeredTtlSeconds": "ttl",
			"before.proposedAtMs": "start",
			"before.lastRollbackAtMs": "oldRollback",
			"before.incumbent": "(distinct phase 0)",
			"command.evidence.previousTtlSeconds": "previous",
			"command.evidence.waitedSeconds": "waited",
			"command.evidence.loweredTtlSeconds": "low",
			"requestedTtl(before.registeredTtlSeconds)": "request",
			"command.nowMs": "stamp",
			"command.resolvedAtMs": "stamp",
			"command.completedAtMs": "stamp",
			"command.rolledBackAtMs": "stamp",
			"command.targetWeightPercent": "next",
			"command.preconditionsMet": "ready",
			"command.expectedIncumbent": "supplied",
			"sameTarget(before.incumbent, command.expectedIncumbent)": "incumbent",
			"sameTarget(before.incumbent, command.to)": "same",
			"staleResolution(before, command.resolvedAtMs)": "prior",
			"state.policy.maxSwapsPerWindow": "quota",
			"after.incumbent": "true",
			"0": "0",
			"100": "100",
			null: "false",
			true: "true",
		}),
	);
	for (const [i, tag] of phases.entries())
		inputs.set(JSON.stringify(tag), String(i));
	for (const [i, [command]] of pairs.entries())
		inputs.set(JSON.stringify(command), String(10 + i));
	const checks: string[] = [];
	for (const [i, [command, accepted, event]] of pairs.entries()) {
		ok(patterns.get(accepted)?.startsWith("[new " + event + "("), event);
		const { guard, fields } = stationProjection(event);
		const corrupt = [
			"incumbent",
			"challenger",
			"ttlSeconds",
			"targetWeightPercent",
			"incumbent",
			"ttlSeconds",
			"incumbent",
			"lastCompletedAtMs",
		][i];
		ok(corrupt && fields.has(corrupt));
		const missing = new Set<string>();
		for (const key of [
			"targetWeightPercent",
			"ttlSeconds",
			"proposedAtMs",
			"lastCompletedAtMs",
			"lastRollbackAtMs",
			"swapsInWindow",
			"challenger",
			"incumbent",
		])
			if (!fields.has(key)) {
				missing.add("after." + key);
				missing.add("state." + key);
			}

		const substitutions = new Map(
			Object.entries({
				incoming: i === 0 ? "registration" : "challenger",
				restored: "current",
				to: "destination",
				incumbent: "current",
				challenger: "challenger",
				incomingProposal: "stamp",
				proposedAtMs: "start",
				completed: "stamp",
				resolved: "stamp",
				rolledBack: "stamp",
				lastRollbackAtMs: "oldRollback",
				lastCompletedAtMs: "(ite hasCompletion lastEnd (- 1))",
				weight: "next",
				targetWeightPercent: "weight",
				ttl: i === 0 ? "registerTtl" : "low",
				ttlSeconds: "ttl",
				restoredTtl: "ttl",
				count: i === 1 ? "swaps" : "countAfter",
				swapsInWindow: "countBefore",
			}),
		);
		function field(key: string, otherwise = "0") {
			const value = fields.get(key);
			if (!value) return otherwise;
			const exact = value.replace(
				/[a-zA-Z]+/g,
				(x) => substitutions.get(x) ?? x,
			);
			if (key !== corrupt) return exact;
			return `(ite broken ${key === "incumbent" || key === "challenger" ? "wrongTarget" : "wrongNumber"} ${exact})`;
		}
		const atoms = new Map(inputs);
		atoms.set("command._tag", String(10 + i));
		for (const key of [
			"_tag",
			"targetWeightPercent",
			"ttlSeconds",
			"proposedAtMs",
			"lastCompletedAtMs",
			"lastRollbackAtMs",
			"swapsInWindow",
		]) {
			atoms.set("after." + key, field(key));
			atoms.set("state." + key, field(key));
		}
		const proposed = field("challenger", "challenger");
		atoms.set(
			"sameTarget(after.challenger, command.to)",
			`(identical ${proposed} destination)`,
		);
		for (const [name, target] of Object.entries({
			"before.incumbent": "current",
			"before.challenger": "challenger",
			"command.incumbent": "registration",
			"command.to": "destination",
			"after.incumbent": field("incumbent"),
			"after.challenger": proposed,
		})) {
			atoms.set(name + ".provider", `(provider ${target})`);
			atoms.set(name + ".backendId", `(backend ${target})`);
		}
		const emit = translator(atoms);
		function available(n: ts.Node): string {
			if (ts.isBinaryExpression(n)) {
				const op = n.operatorToken.getText();
				const right = available(n.right);
				const rest =
					op === "&&"
						? `(=> ${emit(n.left)} ${right})`
						: op === "||"
							? `(=> (not ${emit(n.left)}) ${right})`
							: right;
				return `(and ${available(n.left)} ${rest})`;
			}
			if (ts.isConditionalExpression(n))
				return `(and ${available(n.condition)} (ite ${emit(n.condition)} ${available(n.whenTrue)} ${available(n.whenFalse)}))`;
			if (missing.has(n.getText())) return "false";
			const children: string[] = [];
			ts.forEachChild(n, (child) => {
				children.push(available(child));
			});
			return children.length ? `(and ${children.join(" ")})` : "true";
		}
		function safe(n: ts.ConciseBody) {
			if (!ts.isBlock(n)) return available(n);
			let result = "false";
			for (const s of [...n.statements].reverse()) {
				if (ts.isReturnStatement(s) && s.expression)
					result = available(s.expression);
				else {
					ok(
						ts.isIfStatement(s) &&
							ts.isReturnStatement(s.thenStatement) &&
							s.thenStatement.expression,
					);
					result = `(and ${available(s.expression)} (ite ${emit(s.expression)} ${available(s.thenStatement.expression)} ${result}))`;
				}
			}
			return result;
		}
		function expression(node: ts.Node): string {
			if (!ts.isBlock(node)) return emit(node);
			let result = "";
			for (const statement of [...node.statements].reverse()) {
				if (ts.isReturnStatement(statement)) {
					ok(!result && statement.expression);
					result = emit(statement.expression);
				} else {
					ok(ts.isIfStatement(statement) && !statement.elseStatement && result);
					const arm = statement.thenStatement;
					ok(ts.isReturnStatement(arm) && arm.expression);
					result = `(ite ${emit(statement.expression)} ${emit(arm.expression)} ${result})`;
				}
			}
			ok(result);
			return result;
		}
		const rulesHold = [...rules.values()].flatMap((body) => [
			expression(body),
			safe(body),
		]);
		checks.push(`(push)(assert (= ${command} ${accepted}))(check-sat)
 (push)(assert (or ${guard} (not (and ${rulesHold.join(" ")}))))
 (check-sat-assuming ((not broken)))(check-sat-assuming (broken))(pop)
 (assert (distinct phase replayPhase))
 (assert (let ((phase replayPhase)) ${guard}))(check-sat)(pop)`);
	}
	const script = base + "\n" + checks.join("\n");
	strictEqual(run(script), "sat\nunsat\nsat\nsat\n".repeat(8).trim());
	console.log(
		"Each accepted station decision enters its aggregate reducer and preserves the invariant and all nine registered transitions",
	);
}
