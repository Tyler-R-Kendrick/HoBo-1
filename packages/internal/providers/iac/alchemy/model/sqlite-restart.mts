import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const emitted = read("../dist/host/sqlite/domain-platform-durable.js");
function compile(code: string) {
	const file = parse(code);
	const { match, capture } = matcher();
	const methods = parse(`const methods={
 register:(workflow,execute)=>Effect.gen(function*(){
 yield* inner.register(workflow, (input, executionId) => execute(input, executionId).pipe(Effect.updateService(WorkflowEngine.WorkflowEngine, (current) => ({ ...current, activityExecute: engine.activityExecute, }))));
 const services=yield* Effect.context();
 completed.set(workflow._tag,(id)=>inner.poll(workflow,id).pipe(Effect.provide(services),Effect.map((status)=>Option.isSome(status)&&status.value._tag==="Complete")));
 for(const row of listPendingStmt.all(modelName,workflow._tag)){
 const executionId=asText(row.execution_id,"execution_id");
 const payload=restorePayload(workflow,asText(row.payload_json,"payload_json"));
 yield* inner.execute(workflow,{executionId,payload,discard:true}).pipe(Effect.orDie);
 }
 }),
 execute:(workflow,options)=>Effect.gen(function*(){
 const active=completed.has(workflow._tag);
 if(!active&&!options.discard) throw new DomainPersistenceError("domain_workflow_executions.unregistered",0);
 const inserted=insertExecutionStmt.run(modelName,workflow._tag,options.executionId,JSON.stringify(options.payload),null);
 if(!active)return options.executionId;
 if($fresh)return yield* inner.execute(workflow,options);
 const row=loadExecutionStmt.get(modelName,workflow._tag,options.executionId);
 if(!row)throw new DomainPersistenceError("domain_workflow_executions.reload",0);
 if($skip)return options.executionId;
 const payload=restorePayload(workflow,asText(row.payload_json,"payload_json"));
 return yield* inner.execute(workflow,{...options,payload});
 }),
 enqueue:(run,key)=>Effect.gen(function*(){
 const row=resolveRunStmt.get(modelName,key);
 if(!row)return;
 const poll=completed.get(asText(row.workflow_name,"workflow_name"));
 if(!poll)return;
 const id=asText(row.execution_id,"execution_id");
 if(yield* poll(id))return;
 insertPendingStmt.run(modelName,key);
 const wrappedRun=Effect.gen(function*(){
 yield* run;
 if(yield* poll(id))deletePendingStmt.run(modelName,key);
 });
 yield* host.enqueue(wrappedRun,key);
 })
};`).statements[0];
	ok(methods && ts.isVariableStatement(methods));
	const object = methods.declarationList.declarations[0]?.initializer;
	ok(object && ts.isObjectLiteralExpression(object));
	const pending = new Map(object.properties.map((p) => [p.name?.getText(), p]));
	const sql = new Map<string, string>();
	function visit(n: ts.Node) {
		if (ts.isPropertyAssignment(n) && pending.has(n.name.getText())) {
			const want = pending.get(n.name.getText());
			ok(want);
			match(want, n);
			pending.delete(n.name.getText());
		}
		if (
			ts.isVariableDeclaration(n) &&
			n.initializer &&
			ts.isCallExpression(n.initializer) &&
			n.initializer.expression.getText() === "driver.prepare"
		) {
			const arg = n.initializer.arguments[0];
			ok(arg && ts.isStringLiteralLike(arg));
			sql.set(n.name.getText(), arg.text.replace(/\s+/g, " "));
		}
		ts.forEachChild(n, visit);
	}
	const fn = file.statements.find(
		(n) =>
			ts.isFunctionDeclaration(n) &&
			n.name?.text === "createSqliteBackedWorkflowEngine",
	);
	ok(fn);
	visit(fn);
	strictEqual(pending.size, 0);
	strictEqual(
		sql.get("insertExecutionStmt"),
		"INSERT INTO domain_workflow_executions (model_name, workflow_name, execution_id, payload_json, parent_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(model_name, workflow_name, execution_id) DO NOTHING",
	);
	strictEqual(
		sql.get("listPendingStmt"),
		"SELECT e.execution_id, e.payload_json FROM domain_workflow_executions AS e JOIN domain_workflow_pending_runs AS p ON p.model_name = e.model_name AND p.run_key = (e.workflow_name || '/' || e.execution_id) WHERE e.model_name = ? AND e.workflow_name = ?",
	);
	strictEqual(
		sql.get("loadExecutionStmt"),
		"SELECT e.payload_json, EXISTS(SELECT 1 FROM domain_workflow_pending_runs p WHERE p.model_name = e.model_name AND p.run_key = (e.workflow_name || '/' || e.execution_id)) AS pending FROM domain_workflow_executions e WHERE e.model_name = ? AND e.workflow_name = ? AND e.execution_id = ?",
	);
	strictEqual(
		sql.get("resolveRunStmt"),
		"SELECT workflow_name, execution_id FROM domain_workflow_executions WHERE model_name = ? AND (workflow_name || '/' || execution_id) = ?",
	);
	strictEqual(
		sql.get("deletePendingStmt"),
		"DELETE FROM domain_workflow_pending_runs WHERE model_name = ? AND run_key = ?",
	);
	strictEqual(
		sql.get("insertPendingStmt"),
		"INSERT OR IGNORE INTO domain_workflow_pending_runs (model_name, run_key) VALUES (?, ?)",
	);
	const normalized = code.replace(/\s+/g, " ");
	ok(
		normalized.includes(
			"CREATE UNIQUE INDEX IF NOT EXISTS domain_workflow_run_address ON domain_workflow_executions (model_name, workflow_name || '/' || execution_id);",
		),
	);
	ok(
		normalized.includes(
			"CREATE TRIGGER IF NOT EXISTS domain_workflow_schedule_insert AFTER INSERT ON domain_workflow_executions BEGIN INSERT OR IGNORE INTO domain_workflow_pending_runs (model_name, run_key) VALUES (NEW.model_name, NEW.workflow_name || '/' || NEW.execution_id); END;",
		),
	);
	ok(
		normalized.includes(
			'function restorePayload(workflow, json) { const payload = JSON.parse(json); if (!Schema.is(workflow.payloadSchema)(payload)) throw new DomainPersistenceError("domain_workflow_executions.payload", 0); return payload; }',
		),
	);
	const emit = translator(
		new Map([
			["inserted.changes", "(ite (= stored 0) 1 0)"],
			["1", "1"],
			["options.discard", "discard"],
			['asNumber(row.pending, "pending")', "(ite pendingRun 1 0)"],
			["0", "0"],
		]),
	);
	return read("SqliteRestart.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const node = capture.get("$" + key);
		ok(node, key);
		return emit(node);
	});
}
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
const proof = compile(emitted);
strictEqual(check(proof), "unsat" + "\nsat".repeat(6) + "\nunsat\nsat");
for (const [from, to] of [
	["(ite inserted offered stored)", "(ite submit offered stored)"],
	["(and register pendingRun workflowMatches)", "(and register pendingRun)"],
	["(or inserted (and pendingRun", "(or false (and pendingRun"],
	["(ite enqueue disk cached)", "(ite enqueue offered cached)"],
	["(not complete)", "false"],
	["(= cached 0)))", "true))"],
	["(ite pendingRun 1 0)", "0"],
	["(ite (= stored 0) 1 0)", "1"],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
}
for (const from of [
	"activityExecute: engine.activityExecute",
	"DO NOTHING",
	"NEW.workflow_name",
	'status.value._tag === "Complete"',
	"e.workflow_name = ?",
	"Schema.is(workflow.payloadSchema)",
]) {
	ok(emitted.includes(from), from);
	throws(() => compile(emitted.replace(from, "false")), {
		code: "ERR_ASSERTION",
	});
}
console.log(
	"SQLite registration recovers pending workflow inputs and suppresses completed duplicate starts",
);
