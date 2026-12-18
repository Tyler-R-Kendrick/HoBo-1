import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import type { verifyStationOutputs } from "./station-schemas.mts";

export function stationReads(
	file: ts.SourceFile,
	schemas: ReturnType<typeof verifyStationOutputs>,
	emit: (node: ts.Node) => string,
) {
	const checks: string[] = [];
	const commands = new Set(schemas.inputs.keys());
	function handler(name: string, body: ts.Block) {
		const input = schemas.inputs.get(name);
		ok(input && commands.delete(name));
		function inspect(n: ts.Node, when: string) {
			function requireTerm(condition: string) {
				checks.push(`(=> ${when} ${condition})`);
			}
			const text = n.getText();
			if (ts.isBinaryExpression(n)) {
				const op = n.operatorToken.getText();
				inspect(n.left, when);
				if (op === "||" || op === "&&") {
					const gate = emit(n.left);
					inspect(
						n.right,
						`(and ${when} ${op === "&&" ? gate : `(not ${gate})`})`,
					);
				} else inspect(n.right, when);
				if (op === "+" || op === "-" || op === "*")
					requireTerm(`(<= (- cap) ${emit(n)} cap)`);
				return;
			}
			if (ts.isConditionalExpression(n)) {
				const gate = emit(n.condition);
				inspect(n.condition, when);
				inspect(n.whenTrue, `(and ${when} ${gate})`);
				inspect(n.whenFalse, `(and ${when} (not ${gate}))`);
				return;
			}
			if (ts.isPropertyAccessExpression(n)) {
				const parent = n.expression.getText();
				const key = n.name.text;
				if (parent === "state" && key !== "_tag") {
					const phases = schemas.states.flatMap((s, i) =>
						s.has(key) ? [`(= phase ${i})`] : [],
					);
					ok(phases.length, text);
					requireTerm(`(or ${phases.join(" ")})`);
					if (key === "lastCompletedAtMs" || key === "lastRollbackAtMs") {
						if (
							!(
								ts.isBinaryExpression(n.parent) &&
								n.parent.left === n &&
								n.parent.right.kind === ts.SyntaxKind.NullKeyword
							)
						)
							requireTerm(
								key === "lastCompletedAtMs" ? "hasCompletion" : "hasRollback",
							);
					}
				}
				if (parent === "windowed" || parent === "nextWindow") {
					const sites: ts.VariableStatement[] = [];
					for (
						let scope: ts.Node = n;
						scope !== body.parent;
						scope = scope.parent
					) {
						if (ts.isBlock(scope))
							for (const item of scope.statements) {
								if (
									ts.isVariableStatement(item) &&
									item.end <= n.getStart() &&
									item.declarationList.declarations[0]?.name.getText() ===
										parent
								)
									sites.push(item);
							}
					}
					strictEqual(sites.length, 1, text);
					strictEqual(key, "swapsInWindow");
				}
				if (parent === "ctx")
					ok(name !== "RegisterTrafficIncumbent" && key === "version");
				if (parent === "cmd") ok(input?.has(key), text);
				if (parent === "state.policy") ok(schemas.stable.has(key), text);
				if (parent === "cmd.evidence") ok(schemas.observation.has(key), text);
			}
			if (ts.isCallExpression(n)) {
				if (text === "sameTarget(state.incumbent, cmd.expectedIncumbent)")
					requireTerm("supplied");
				if (n.expression.getText() === "staleResolution")
					requireTerm("(= phase 5)");
				if (n.expression.getText() === "decodeEpochMs") {
					const argument = n.arguments[0];
					ok(argument);
					requireTerm(`(<= 0 ${emit(argument)} cap)`);
				}
			}
			ts.forEachChild(n, (child) => inspect(child, when));
		}
		function branch(item: ts.Statement, when: string) {
			if (ts.isBlock(item)) return sequence(item.statements, when);
			ok(ts.isReturnStatement(item));
			inspect(item, when);
		}
		function sequence(
			statements: readonly ts.Statement[],
			start: string,
		): void {
			let when = start;
			for (const statement of statements) {
				if (ts.isIfStatement(statement)) {
					inspect(statement.expression, when);
					const guard = emit(statement.expression);
					branch(statement.thenStatement, `(and ${when} ${guard})`);
					when = `(and ${when} (not ${guard}))`;
				} else if (ts.isSwitchStatement(statement)) {
					strictEqual(statement.expression.getText(), "state._tag");
					const pending: string[] = [];
					for (const arm of statement.caseBlock.clauses) {
						ok(ts.isCaseClause(arm));
						pending.push(`(= phase ${emit(arm.expression)})`);
						if (arm.statements.length) {
							sequence(
								arm.statements,
								`(and ${when} (or ${pending.join(" ")}))`,
							);
							pending.length = 0;
						}
					}
					strictEqual(pending.length, 0);
				} else if (ts.isVariableStatement(statement)) inspect(statement, when);
				else branch(statement, when);
			}
		}
		sequence(body.statements, "true");
	}
	function visit(node: ts.Node) {
		if (ts.isPropertyAssignment(node) && node.name.getText() === "decide") {
			ok(ts.isObjectLiteralExpression(node.initializer));
			for (const entry of node.initializer.properties) {
				ok(
					ts.isPropertyAssignment(entry) &&
						ts.isArrowFunction(entry.initializer) &&
						ts.isBlock(entry.initializer.body),
				);
				handler(entry.name.getText(), entry.initializer.body);
			}
		} else ts.forEachChild(node, visit);
	}
	visit(file);
	strictEqual(commands.size, 0);
	ok(checks.length > 0);
	return {
		count: checks.length,
		assertion: `(assert (not (and ${checks.join("\n")})))(check-sat)`,
	};
}
