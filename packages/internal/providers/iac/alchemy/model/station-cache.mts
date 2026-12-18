import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { read } from "./routing-syntax.mts";

const root = "../node_modules/@alchemy.run/domain/";
for (const [folder, extension] of [
	["lib", "js"],
	["src", "ts"],
] as const) {
	const content = read(`${root}${folder}/InMemoryWorkflows.${extension}`);
	const file = ts.createSourceFile(
		"cache.ts",
		content,
		ts.ScriptTarget.Latest,
		true,
	);
	let methods = 0,
		keys = 0,
		stores = 0;
	function inspect(n: ts.Node) {
		if (ts.isVariableDeclaration(n) && n.name.getText() === "activities") {
			const init = n.initializer;
			ok(init && ts.isNewExpression(init));
			strictEqual(init.expression.getText(), "Map");
			strictEqual(init.arguments?.length, 0);
			stores++;
		}
		if (ts.isVariableDeclaration(n) && n.name.getText() === "keyOf") {
			const init = n.initializer;
			ok(init && ts.isArrowFunction(init));
			strictEqual(
				init.parameters.map((x) => x.name.getText()).join(","),
				"workflowName,executionId",
			);
			strictEqual(init.body.getText(), "`${workflowName}/${executionId}`");
			keys++;
		}
		if (ts.isPropertyAssignment(n) && n.name.getText() === "activityExecute") {
			methods++;
			const fn = n.initializer;
			ok(ts.isArrowFunction(fn) && ts.isCallExpression(fn.body));
			strictEqual(
				fn.parameters.map((x) => x.name.getText()).join(","),
				"activity,attempt",
			);
			const gen = fn.body.arguments[0];
			ok(gen && ts.isFunctionExpression(gen) && gen.asteriskToken);
			const body = gen.body.statements.map((s) =>
				s.getText().replace(/\s+/g, ""),
			);
			strictEqual(body.length, 11);
			const key = gen.body.statements[1];
			ok(key && ts.isVariableStatement(key));
			strictEqual(
				key.declarationList.declarations[0]?.initializer?.getText(),
				"`${keyOf(instance.workflow._tag, instance.executionId)}/${activity.name}/${attempt}`",
			);
			strictEqual(
				body[0],
				"constinstance=yield*WorkflowEngine.WorkflowInstance;",
			);
			strictEqual(body[2], "conststored=activities.get(key);");
			strictEqual(
				body[3],
				"if(stored)returnnewWorkflow.Complete({exit:stored});",
			);
			ok(
				body[8]?.startsWith(
					"constresult=yield*activity.executeEncoded.pipe(Workflow.intoResult,",
				),
			);
			strictEqual(
				body[9],
				'if(result._tag==="Complete")activities.set(key,result.exit);',
			);
			strictEqual(body[10], "returnresult;");
		}
		ts.forEachChild(n, inspect);
	}
	inspect(file);
	strictEqual(methods, 1);
	strictEqual(keys, 1);
	strictEqual(stores, 1);
	strictEqual(content.match(/\bactivities\s*\./g)?.length, 2);
}
const proof = read("ActivityCache.smt2");
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "unsat\nunsat\nsat\nsat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(not hit) complete", "complete"],
	["(and (not hit) complete)", "(not hit)"],
	["store cache slot", "store cache probe"],
	["ite hit old", "ite hit receipt"],
] as const)
	strictEqual(run(proof.replace(from, to)).split("\n")[4], "sat", from);
const delimiter =
	proof.slice(0, proof.indexOf("(check-sat)")) +
	'(assert (= p "route/id"))(assert (= i 9))(check-sat)';
strictEqual(
	run(
		delimiter
			.replace('(str.++ s "/" t)', '(str.++ s "" t)')
			.replace("(check-sat)", '(assert (= a "x"))(check-sat)'),
	),
	"sat",
);
strictEqual(
	run(
		delimiter
			.replace("(clean a (- i (str.len p) 1))", "true")
			.replace("(check-sat)", '(assert (= a "/"))(check-sat)'),
	),
	"sat",
);
console.log(
	"Alchemy in-memory completed activity replay preserves unrelated slots and reuses stored exits",
);
