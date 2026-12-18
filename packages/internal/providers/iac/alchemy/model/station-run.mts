import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, read } from "./routing-syntax.mts";

const ast = (text: string) =>
	ts.createSourceFile("replay.ts", text, ts.ScriptTarget.Latest, true);
function method(file: ts.SourceFile, id: string, expected: string) {
	let found = 0;
	function visit(node: ts.Node) {
		if (ts.isPropertyAssignment(node) && node.name.getText() === id) {
			found++;
			const value = node.initializer;
			ok(ts.isArrowFunction(value));
			strictEqual(
				value.parameters.map((p) => p.name.getText()).join(","),
				id === "start" ? "key,input" : "workflow,options",
			);
			const body = ts.isAsExpression(value.body)
				? value.body.expression
				: value.body;
			const expression = ast(expected).statements[0];
			ok(expression && ts.isExpressionStatement(expression));
			matcher().match(expression.expression, body);
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
	strictEqual(found, 1, id);
}
for (const [dir, ext] of [
	["src", "ts"],
	["lib", "js"],
] as const) {
	const dependency = (file: string) =>
		read(`../node_modules/@alchemy.run/domain/${dir}/${file}.${ext}`);
	const saga = dependency("Saga");
	const aggregate = dependency("Aggregate");
	ok(
		aggregate.includes("targetId as internalTargetId") &&
			aggregate.includes("export const targetId = internalTargetId;"),
	);
	const declarations = ast(dependency("internal"))
		.statements.filter(ts.isVariableStatement)
		.flatMap((statement) => [...statement.declarationList.declarations])
		.filter((d) => d.name.getText() === "targetId");
	strictEqual(declarations.length, 1);
	const identity = declarations[0]?.initializer;
	ok(
		identity &&
			ts.isArrowFunction(identity) &&
			ts.isConditionalExpression(identity.body),
	);
	strictEqual(identity.parameters[0]?.name.getText(), "target");
	strictEqual(
		identity.body.condition.getText(),
		'typeof target === "object" && target !== null && "id" in target',
	);
	strictEqual(identity.body.whenFalse.getText(), "String(target)");
	ok(
		saga.includes(
			"execute: (workflow, options) => engine.execute(rename(workflow), options)",
		),
	);
	method(
		ast(saga),
		"start",
		`Effect.gen(function*(){
 const executionId=targetId(key);
 const trace=yield* Telemetry.currentTrace;
 const correlation=yield* Telemetry.correlationFor(executionId);
 yield* engine.execute(workflow,{
 executionId,
 payload:{
 ...${dir === "src" ? "(input as object)" : "input"},
 key:executionId,
 [CAUSE]:{correlationId:correlation,...(trace?{trace}:{})},
 },
 discard:true,
 });
 return get(executionId);
 })`,
	);
	const memory = dependency("InMemoryWorkflows");
	method(
		ast(memory),
		"execute",
		`Effect.gen(function*(){
 const key=keyOf(workflow._tag,options.executionId);
 let execution=executions.get(key);
 if(!execution){
 execution={
 workflow,
 payload:options.payload,
 parent:options.parent?{workflow:options.parent.workflow,executionId:options.parent.executionId}:undefined,
 interrupted:false,
 result:undefined,
 };
 executions.set(key,execution);
 yield* wake(key);
 }
 if(options.discard)return undefined;
 return execution.result??Workflow.Suspended.make({});
 })`,
	);
	strictEqual(memory.match(/executions\.(set|delete|clear)\(/g)?.length, 1);
	ok(
		memory.includes(
			"const executionId = key.slice(execution.workflow._tag.length + 1);",
		),
	);
	ok(memory.includes("return execute(execution.payload, executionId).pipe("));
}
const proof = read("SagaRun.smt2");
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "unsat\nsat\nsat\nunsat\nsat\nsat");
strictEqual(
	run(proof.replace("(str.len tag) 1", "(str.len tag) 0")).split("\n")[0],
	"sat",
);
for (const [from, to] of [
	["ite first (store", "ite true (store"],
	["(store stored execution", "(store stored probe"],
	["(ite first 1 0)", "1"],
	["select next execution", "select stored execution"],
] as const)
	strictEqual(run(proof.replace(from, to)).split("\n")[3], "sat", from);
console.log(
	"Repeated Alchemy starts retain the first proposal payload and recover its execution identifier",
);
