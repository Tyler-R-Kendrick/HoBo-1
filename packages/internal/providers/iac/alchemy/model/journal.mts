import "./stream-version.mts";
import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";

import { matcher, parse, read, translator } from "./routing-syntax.mts";

const { capture, match } = matcher();
const folder = "../dist/domain/backend-routing/";
match(
	parse(`import * as Effect from "effect/Effect";
import { EpochNumber, FleetId } from "./ids.js";
import { ObservationSecond, RoutingEvidence, RoutingSignalsApi, } from "./RoutingSignal.aggregate.js";
export const routingJournal=Effect.gen(function*(){
const client=yield* RoutingSignalsApi.clientInProcess;
const run=Effect.runPromiseWith(yield* Effect.context());
return(key)=>{
const aggregateId=FleetId.make(key);
return async(message)=>{
const revision=EpochNumber.make(message.revision);
if(message.kind==="settle"){
await run(client.SettleRoute({aggregateId,revision,evidence:RoutingEvidence.make(message.evidence),success:message.success,}));
return;
}
const observed=ObservationSecond.make(message.observed);
if(message.kind==="hold"){await run(client.HoldRoute({aggregateId,revision,observed}));return;}
await run(client.ReserveRoute({aggregateId,revision,observed,evidence:RoutingEvidence.make(message.evidence),}));
};
};
});`),
	parse(read(`${folder}journal.js`)),
);
const schema = parse(`import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { EpochNumber, FleetId } from "./ids.js";
export const ObservationSecond = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("ObservationSecond"));
export const RoutingEvidence = Schema.NonEmptyString.pipe(Schema.brand("RoutingEvidence"));
const stamp = {revision:EpochNumber, observed:ObservationSecond};
const ticket = {...stamp, evidence:RoutingEvidence};
export const RoutingState = Schema.Union([
Schema.TaggedStruct("Idle", {}),
Schema.TaggedStruct("Held", stamp),
Schema.TaggedStruct("Pending", ticket),
Schema.TaggedStruct("Applied", ticket),
]);
export class SignalRefused extends Domain.Rejection("SignalRefused",{revision:EpochNumber,}) {}
export class RouteReserved extends Domain.Event("RouteReserved",ticket) {}
export class RouteHeld extends Domain.Event("RouteHeld",stamp) {}
export class RouteApplied extends Domain.Event("RouteApplied",ticket) {}
export class ReserveRoute extends Domain.Command("ReserveRoute",{
input:{aggregateId:FleetId,...ticket},events:[RouteReserved],rejects:[SignalRefused],}) {}
export class HoldRoute extends Domain.Command("HoldRoute",{
input:{aggregateId:FleetId,...stamp},events:[RouteHeld],rejects:[SignalRefused],}) {}
export class SettleRoute extends Domain.Command("SettleRoute",{
input:{aggregateId:FleetId,revision:EpochNumber,evidence:RoutingEvidence,success:Schema.Boolean,},
events:[RouteHeld,RouteApplied],rejects:[SignalRefused],}) {}
const initial = {_tag:"Idle"};
export class RoutingSignal extends Domain.Aggregate("RoutingSignal",{
id:FleetId,state:RoutingState,initial,
keyOf:$keyOf,commands:[ReserveRoute,HoldRoute,SettleRoute],
invariants:$invariants,transitions:$transitions,decide:$decide,evolve:$evolve,
}) {}
export class RoutingSignals extends Domain.Model("RoutingSignals",{aggregates:[RoutingSignal],}) {}
export class RoutingSignalsApi extends Domain.Api("RoutingSignalsApi",{
model:RoutingSignals,commands:["ReserveRoute","HoldRoute","SettleRoute"],}) {}`);
function bind(source: string) {
	const binding = matcher();
	binding.match(schema, parse(source));
	strictEqual(binding.capture.size, 5);
	return binding.capture;
}
const source = read(`${folder}RoutingSignal.aggregate.js`);
const fields = bind(source);
function property(name: string) {
	const node = fields.get("$" + name);
	ok(
		node &&
			ts.isPropertyAssignment(node.parent) &&
			node.parent.initializer === node,
	);
	return node.parent;
}
for (const [from, to] of [
	['"./ids.js"', '"./other.js"'],
	['"Pending", ticket', '"Pending", stamp'],
	['"RouteReserved", ticket', '"RouteReserved", stamp'],
	["[RouteHeld, RouteApplied]", "[RouteApplied]"],
	["success: Schema.Boolean", "success: Schema.Int"],
	['commands: ["ReserveRoute",', "commands: ["],
	["aggregates: [RoutingSignal]", "aggregates: []"],
	["state: RoutingState", "state: RoutingEvidence"],
] as const) {
	const mutant = source.replace(from, to);
	ok(mutant !== source);
	throws(() => bind(mutant), { code: "ERR_ASSERTION" });
}
const expected = parse(`const contract={
keyOf:(cmd)=>cmd.aggregateId,
decide:{
ReserveRoute:(s,c,ctx)=>{
if($reserve)return new SignalRefused({revision:c.revision});
return [new RouteReserved({revision:c.revision,observed:c.observed,evidence:c.evidence,}),];
},
HoldRoute:(s,c,ctx)=>{
if($hold)return new SignalRefused({revision:c.revision});
return [new RouteHeld({revision:c.revision,observed:c.observed})];
},
SettleRoute:(s,c,ctx)=>{
if($settle)return new SignalRefused({revision:c.revision});
if($failure)return [new RouteHeld({revision:s.revision,observed:s.observed})];
return [new RouteApplied({revision:s.revision,observed:s.observed,evidence:s.evidence,}),];
},
},
evolve:{
RouteReserved:(_,e)=>({_tag:"Pending",revision:e.revision,observed:e.observed,evidence:e.evidence,}),
RouteHeld:(_,e)=>({_tag:"Held",revision:e.revision,observed:e.observed,}),
RouteApplied:(_,e)=>({_tag:"Applied",revision:e.revision,observed:e.observed,evidence:e.evidence,}),
},
};`);
const statement = expected.statements[0];
ok(statement && ts.isVariableStatement(statement));
const contract = statement.declarationList.declarations[0]?.initializer;
ok(contract && ts.isObjectLiteralExpression(contract));
for (const field of contract.properties) {
	ok(ts.isPropertyAssignment(field));
	match(field, property(field.name.getText()));
}
const atoms = new Map(
	Object.entries({
		"s._tag": "phase",
		"ctx.version": "stream",
		"9007199254740991": "capacity",
		"1": "1",
		'"Pending"': "2",
		'"Idle"': "0",
		"s.revision": "revision",
		"s.observed": "observed",
		"c.revision": "incoming",
		"c.observed": "stamp",
		"s.evidence": "ticket",
		"c.evidence": "receipt",
		"c.success": "success",
		"0": "0",
	}),
);
const emit = translator(atoms);
const definitions = [...capture]
	.map(
		([key, node]) => `(define-fun guard${key.slice(1)} () Bool ${emit(node)})`,
	)
	.join("\n");
const engine = read("../../../../../engine/model/Journal.smt2");
const call = engine.match(
	/\(assert (\(ite observe [\s\S]+?\))\)\n\(define-fun add/,
);
ok(call?.[1]);
const admission = read("JournalAdmission.smt2")
	.replace("; predicates", definitions)
	.replace("@precondition", call[1]);
const script = engine
	.replace(call[0], `${admission}\n(define-fun add`)
	.replace(
		"(and (not observe) success) sent",
		"(and (not observe) (not guardfailure)) sent",
	);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(script), "unsat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat");
for (const guard of ["reserve", "hold", "settle", "failure"]) {
	const pattern = new RegExp(`guard${guard} \\(\\) Bool .*`);
	strictEqual(
		check(script.replace(pattern, `guard${guard} () Bool false)`)).split(
			"\n",
		)[1],
		"sat",
		guard,
	);
}
console.log(
	"Emitted Alchemy commands, refusal guards and event replay refine engine journal induction",
);
function checkBinding(source: ts.SourceFile, name: string, body: string) {
	const declarations = source.statements
		.filter(ts.isVariableStatement)
		.filter((s) =>
			s.declarationList.declarations.some((d) => d.name.getText() === name),
		);
	strictEqual(declarations.length, 1);
	const pattern = parse(body).statements[0],
		actual = declarations[0];
	ok(pattern && actual);
	match(pattern, actual);
}
const ids = parse(read(`${folder}ids.js`));
const schemaImport = ids.statements[0];
const expectedImport = parse('import * as Schema from "effect/Schema";')
	.statements[0];
ok(schemaImport && expectedImport);
match(expectedImport, schemaImport);
checkBinding(
	ids,
	"FleetId",
	'export const FleetId = Schema.NonEmptyString.check(Schema.isPattern(/^[^\\uD800-\\uDFFF]+$/u)).pipe(Schema.brand("FleetId"));',
);
checkBinding(
	ids,
	"EpochNumber",
	'export const EpochNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("EpochNumber"));',
);
const prefix = script.lastIndexOf("(assert (not (and");
ok(prefix > 0);
const history = script.slice(0, prefix);
const tokens = history + read("TicketHistory.smt2");
const totals =
	history + read("../../../../../engine/model/JournalCardinality.smt2");
const before = "unsat\nunsat\nsat\nsat\nsat\nsat\nsat\n";
strictEqual(check(tokens), `${before}unsat\nunsat\nsat\nsat\nsat`);
strictEqual(check(totals), `${before}unsat\nunsat\nunsat\nsat\nsat`);
for (const [from, to] of [
	["(store tokens incoming proposed)", "(store tokens revision proposed)"],
	["(store dates incoming stamp)", "(store dates incoming observed)"],
	["(ite add proposed ticket)", "ticket"],
	["(bound (or pending applied)", "(bound applied"],
	[
		"(assert accepted)",
		"(assert (or accepted (and pending (not observe) (= incoming revision))))",
	],
] as const)
	strictEqual(check(tokens.replace(from, to)).split("\n")[8], "sat", from);
const boundary = history.indexOf("(assert accepted)");
ok(boundary > 0);
const replay =
	history.slice(0, boundary).replace("QF_AUFLIA", "ALL") +
	read("JournalReplay.smt2");
strictEqual(
	check(replay),
	"unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(updated replay key event)", "replay"],
	["(row 3 revision observed ticket)", "(row 3 revision stamp ticket)"],
	["(row 2 incoming stamp receipt)", "(row 2 incoming stamp ticket)"],
	["(row 1 revision observed 0)", "(row 1 revision observed ticket)"],
	["(updated journal key expectedEntry)", "(updated journal foreignKey event)"],
	["(distinct foreignKey key)", "true"],
	["(ite accepted incoming revision)", "incoming"],
	["(ite (and accepted observe) stamp observed)", "stamp"],
	["(ite reserve 2 1)", "1"],
	["(ite guardfailure 1 3)", "2"],
	["(or obs (< r latest) (distinct tag 2))", "true"],
] as const)
	strictEqual(check(replay.replace(from, to)).split("\n")[3], "sat", from);
for (const [from, to] of [
	["(ite reserve receipt 0)", "ticket"],
	["(ite success ticket 0)", "0"],
	[
		"(updated replay key event) replay",
		"(updated replay key event) (store replay key event)",
	],
	[
		"(updated replay key event)",
		"(updated (store replay foreignKey event) key event)",
	],
	[
		"(updated replay key event)",
		"(updated replay key (row 1 incoming stamp ticket))",
	],
	["(and pending (= evidence ticket))", "false"],
	["(updated replay foreignKey concurrent)", "replay"],
] as const)
	strictEqual(check(replay.replace(from, to)).split("\n")[8], "sat", from);
strictEqual(
	check(replay.replace("(row 0 0 0 0)", "(row 0 0 1 0)")).split("\n")[7],
	"sat",
);

const signal = read("RoutingSignals.tla").replace(/\s+/g, " ").trim();
const signalTransitions = String.raw`---- MODULE RoutingSignals ----
EXTENDS Naturals, FiniteSets
CONSTANTS MaxRevision, MaxObserved
VARIABLES phase, revision, observed, issued, settled
vars == <<phase,revision,observed,issued,settled>>
Revisions == 1..MaxRevision
Init == /\ phase = "Idle" /\ revision = 0 /\ observed = 0 /\ issued = {} /\ settled = {}
Observe(r,t,optimal) ==
 /\ phase @pending "Pending" /\ r @newer revision /\ t @recent observed
 /\ revision' = r /\ observed' = t
 /\ phase' = IF optimal THEN @issued ELSE @held
 /\ issued' = IF @authorize THEN issued \cup {r} ELSE issued
 /\ UNCHANGED settled
Resolve(r,success) ==
 /\ phase @active "Pending" /\ r @same revision
 /\ phase' = IF success THEN @applied ELSE @failed
 /\ settled' = settled \cup {r}
 /\ UNCHANGED <<revision,observed,issued>>
Next == \/ \E r \in Revisions,t \in 0..MaxObserved,b \in BOOLEAN : Observe(r,t,b)
        \/ \E r \in Revisions,b \in BOOLEAN : Resolve(r,b)
Spec == Init /\ [][Next]_vars`.split(/\s+/);
const transition = signal
	.slice(0, signal.indexOf(" SingleFlight =="))
	.split(" ");
strictEqual(transition.length, signalTransitions.length);
const vocabulary = new Map(
	Object.entries({
		"#": "distinct",
		"=": "=",
		">": ">",
		">=": ">=",
		'"Pending"': "2",
		'"Held"': "1",
		'"Applied"': "3",
		optimal: "reserve",
	}),
);
const bindings = new Map<string, string>();
for (const [i, pattern] of signalTransitions.entries()) {
	const token = transition[i];
	ok(token);
	if (!pattern.startsWith("@")) {
		strictEqual(token, pattern);
		continue;
	}
	const translated = vocabulary.get(token);
	ok(translated, token);
	bindings.set(pattern, translated);
}
const clauses = new Map(
	Object.entries({
		observe:
			"(and (@pending phase 2) (@newer incoming revision) (@recent stamp observed))",
		resolve: "(and (@active phase 2) (@same incoming revision))",
		observePhase: "(ite reserve @issued @held)",
		resolvePhase: "(ite success @applied @failed)",
		authorize: "@authorize",
	}),
);
const relation = read("JournalInterference.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const clause = clauses.get(key);
		ok(clause, key);
		return clause.replace(/@\w+/g, (token) => {
			const term = bindings.get(token);
			ok(term, token);
			return term;
		});
	},
);
const roomProof =
	replay.slice(0, replay.indexOf("(define-fun retired")) +
	read("JournalCapacity.smt2");
strictEqual(check(roomProof), "unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(+ stream 1)", "stream"],
	[
		"(+ holds (ite (and accepted observe (not reserve))",
		"(+ holds (ite (and observe (not reserve))",
	],
	[
		"(+ settlements (ite (and accepted (not observe))",
		"(+ settlements (ite (and success accepted (not observe))",
	],
	["(>= stream (- capacity 1))", "(>= stream capacity)"],
	["(< n capacity)", "(< n (- capacity 1))"],
	["(= finalPhase 2)", "pending"],
] as const)
	strictEqual(check(roomProof.replace(from, to)).split("\n")[3], "sat", from);
const updates = engine.slice(
	engine.indexOf("(define-fun add"),
	engine.indexOf("(define-fun time"),
);
const interference =
	replay.slice(0, replay.indexOf("(define-fun retired")) + updates + relation;
strictEqual(
	check(interference),
	"unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(and enabled room", "(and enabled true"],
	["(distinct phase 2) (> incoming revision)", "true (> incoming revision)"],
	["(>= stamp observed)))", "(> stamp observed)))"],
	["(ite reserve 2 1) (ite success 3 1)", "1 (ite success 3 1)"],
	["(ite reserve 2 1) (ite success 3 1)", "(ite reserve 2 1) 1"],
	[
		"(and observe reserve) (store issued incoming true)",
		"observe (store issued incoming true)",
	],
	["(ite observe settled (store settled incoming true))", "settled"],
	["(ite accepted (token event) ticket)", "(token event)"],
	[
		"(= receipt ticket)))\n(define-fun unchanged",
		"true))\n(define-fun unchanged",
	],
] as const)
	strictEqual(
		check(interference.replace(from, to)).split("\n")[3],
		"sat",
		from,
	);
console.log(
	"Journal command interference refines TLA+ steps or stuttering at arbitrary trace bounds",
);
ok(
	signal.endsWith(
		String.raw`Respond == \E b \in BOOLEAN : Resolve(revision,b) FairSettlement == WF_vars(Respond) => (\A r \in Revisions : (r \in issued) ~> (r \in settled)) ====`,
	),
);
ok(/^PROPERTIES .*\bFairSettlement\b/m.test(read("RoutingSignals.cfg")));
const progress =
	interference.slice(
		0,
		interference.indexOf(
			"(check-sat)",
			interference.indexOf("(define-fun unchanged"),
		),
	) + read("JournalProgress.smt2");
strictEqual(check(progress), "unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite accepted (token event) ticket)", "(token event)"],
	["(store settled incoming true)", "settled"],
	[
		"(and (not observe) (= incoming k) (= receipt ticket))",
		"(and (not observe) (= incoming k))",
	],
	["(>= stream (- capacity 1))", "(>= stream capacity)"],
	["(ite accepted (+ stream 1) stream)", "(+ stream 1)"],
] as const)
	strictEqual(check(progress.replace(from, to)).split("\n")[3], "sat", from);
console.log(
	"Every unsettled revision remains serviceable until a matching response settles it",
);
const port = read("../../../../../engine/model/JournalPort.smt2").replaceAll(
	/\b(row|phase|position|rev|stamp|token)\b/g,
	"port_$1",
);
const handoff =
	replay.slice(0, replay.indexOf("(define-fun retired")) +
	port +
	read("PortRefinement.smt2");
strictEqual(check(handoff), "unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(distinct (port_phase s) 2)", "true"],
	["(> r (port_rev s))", "true"],
	["(>= t (port_stamp s))", "true"],
	["(= r (port_rev s))", "true"],
	["(= e (port_token s))", "true"],
	["(ite (and observe issue) 2 1)", "1"],
	["(ite (ite observe issue ok) e 0)", "0"],
	["(ite observe t (port_stamp s))", "t"],
	["(+ (port_position s) 1)", "(port_position s)"],
	["(ite ok 3 1)", "3"],
] as const)
	strictEqual(check(handoff.replace(from, to)).split("\n")[3], "sat", from);
console.log(
	"Compiled routing journal refines actor port admission and every stored field on acceptance and refusal",
);
const terms = new Map(
	Object.entries({
		"before._tag": "phase",
		"after._tag": "(port_phase nextPort)",
		"s._tag": "(port_phase nextPort)",
		"before.revision": "revision",
		"after.revision": "(port_rev nextPort)",
		"s.revision": "(port_rev nextPort)",
		"before.observed": "observed",
		"after.observed": "(port_stamp nextPort)",
		"before.evidence": "ticket",
		"after.evidence": "(port_token nextPort)",
		"command._tag": "kind",
		"command.evidence": "receipt",
		"command.revision": "incoming",
		"command.observed": "stamp",
		"command.success": "success",
		'"Idle"': "0",
		'"Held"': "1",
		'"Pending"': "2",
		'"Applied"': "3",
		'"ReserveRoute"': "1",
		'"HoldRoute"': "2",
		'"SettleRoute"': "3",
		"0": "0",
	}),
);
const expression = translator(terms);
const reads = new Map(
	Object.entries({
		"before.revision": "(distinct phase 0)",
		"before.observed": "(distinct phase 0)",
		"before.evidence": "(activeToken phase)",
		"after.revision": "(distinct (port_phase nextPort) 0)",
		"s.revision": "(distinct (port_phase nextPort) 0)",
		"after.observed": "(distinct (port_phase nextPort) 0)",
		"after.evidence": "(activeToken (port_phase nextPort))",
		"command.observed": "observe",
		"command.success": "(not observe)",
		"command.evidence": "(distinct kind 2)",
	}),
);
type Sort = "truth" | "number" | "phase" | "command" | "token";
function sortOf(node: ts.Node, scope: readonly string[]): Sort {
	if (ts.isParenthesizedExpression(node)) return sortOf(node.expression, scope);
	if (ts.isPrefixUnaryExpression(node)) {
		strictEqual(node.operator, ts.SyntaxKind.ExclamationToken);
		strictEqual(sortOf(node.operand, scope), "truth");
		return "truth";
	}
	if (ts.isConditionalExpression(node)) {
		strictEqual(sortOf(node.condition, scope), "truth");
		const left = sortOf(node.whenTrue, scope);
		strictEqual(sortOf(node.whenFalse, scope), left);
		return left;
	}
	if (ts.isBinaryExpression(node)) {
		const left = sortOf(node.left, scope);
		strictEqual(sortOf(node.right, scope), left);
		const op = node.operatorToken.getText();
		if (op === "-" && node.getText() === "9007199254740991 - 1")
			return "number";
		if (op === "&&" || op === "||") strictEqual(left, "truth");
		else if (["<", ">", ">=", "<="].includes(op)) strictEqual(left, "number");
		else ok(op === "===" || op === "!==", node.getText());
		return "truth";
	}
	if (ts.isNumericLiteral(node)) {
		ok(Number.isSafeInteger(Number(node.text)));
		return "number";
	}
	if (ts.isStringLiteral(node)) {
		if (["Idle", "Held", "Pending", "Applied"].includes(node.text))
			return "phase";
		ok(["ReserveRoute", "HoldRoute", "SettleRoute"].includes(node.text));
		return "command";
	}
	ok(
		ts.isPropertyAccessExpression(node) &&
			scope.includes(node.expression.getText()),
		node.getText(),
	);
	switch (node.name.text) {
		case "_tag":
			return node.expression.getText() === "command" ? "command" : "phase";
		case "evidence":
			return "token";
		case "success":
			return "truth";
		case "revision":
		case "observed":
		case "version":
			return "number";
		default:
			throw new Error(node.getText());
	}
}
for (const bad of [
	"s._tag===0",
	"s.evidence<c.evidence",
	"s.evidence===s._tag",
	"s.revision+1>0",
	"before.revision===0",
	's._tag==="HoldRoute"',
	"c.success||c.revision",
]) {
	const stmt = parse(bad).statements[0];
	ok(stmt && ts.isExpressionStatement(stmt));
	throws(() => sortOf(stmt.expression, ["s", "c"]), { code: "ERR_ASSERTION" });
}
function defined(
	root: ts.Node,
	terms: Map<string, string>,
	reads: Map<string, string>,
): string {
	const expression = translator(terms);
	return visit(root);
	function visit(n: ts.Node): string {
		if (ts.isParenthesizedExpression(n)) return visit(n.expression);
		if (ts.isConditionalExpression(n))
			return `(and ${visit(n.condition)} (ite ${expression(n.condition)} ${visit(n.whenTrue)} ${visit(n.whenFalse)}))`;
		if (ts.isPrefixUnaryExpression(n)) return visit(n.operand);
		if (ts.isBinaryExpression(n)) {
			const op = n.operatorToken.getText();
			const right = visit(n.right);
			const left = expression(n.left);
			const next =
				op === "&&"
					? `(=> ${left} ${right})`
					: op === "||"
						? `(=> (not ${left}) ${right})`
						: right;
			return `(and ${visit(n.left)} ${next})`;
		}
		ok(terms.has(n.getText()), n.getText());
		return reads.get(n.getText()) ?? "true";
	}
}
const guardReads = new Map(
	Object.entries({
		"s.revision": "hasState",
		"s.observed": "hasState",
		"s.evidence": "(or (= phase 2) (= phase 3))",
		"c.observed": "observe",
		"c.evidence": "(distinct kind 2)",
		"c.success": "(= kind 3)",
	}),
);
const accessProof =
	history.slice(0, boundary) +
	read("JournalAccess.smt2").replace(/@(\w+)/g, (_, name: string) => {
		const expr = capture.get("$" + name);
		ok(expr);
		strictEqual(sortOf(expr, ["s", "c", "ctx"]), "truth");
		return defined(expr, atoms, guardReads);
	});
strictEqual(
	check(accessProof),
	"unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(=> (distinct phase 0)", "(=> (= phase 0)"],
	["(or (= phase 2) (= phase 3))", "false"],
	["(distinct kind 2)", "false"],
	["(=> (= kind 3) (and", "(=> (= kind 2) (and"],
	["(=> (and accepted (= kind 3))", "(=> (= kind 3)"],
] as const)
	strictEqual(
		check(
			history.slice(0, boundary) +
				accessProof.slice(boundary).replaceAll(from, to),
		).split("\n")[3],
		"sat",
		from,
	);
console.log(
	"Typed routing guards access only present fields on accepted and rejected commands",
);
const rules = new Map<string, string>();
const access: string[] = [];
for (const section of ["invariants", "transitions"]) {
	const body = property(section).initializer;
	ok(ts.isObjectLiteralExpression(body));
	for (const rule of body.properties) {
		ok(ts.isPropertyAssignment(rule) && ts.isArrowFunction(rule.initializer));
		const parameters = rule.initializer.parameters.map((p) =>
			p.getText().replaceAll(" ", ""),
		);
		strictEqual(parameters.length, 1);
		ok(
			section === "invariants"
				? parameters[0] === "s"
				: parameters[0] === "{before,after}" ||
						parameters[0] === "{before,after,command}",
		);
		const id = rule.name.getText();
		ok(!rules.has(id));
		rules.set(id, expression(rule.initializer.body));
		strictEqual(
			sortOf(
				rule.initializer.body,
				section === "invariants"
					? ["s"]
					: parameters[0] === "{before,after}"
						? ["before", "after"]
						: ["before", "after", "command"],
			),
			"truth",
		);
		access.push(defined(rule.initializer.body, terms, reads));
	}
}
rules.set("safe", `(and ${access.join(" ")})`);
const portDomain = handoff.slice(
	0,
	handoff.indexOf("(check-sat)", handoff.indexOf("(define-fun projection")),
);
const assertions = read("JournalRules.smt2").replace(
	/@(\w+)/g,
	(_, id: string) => {
		const value = rules.get(id);
		ok(value, id);
		rules.delete(id);
		return value;
	},
);
strictEqual(rules.size, 0);
const journalRules = portDomain + assertions;
strictEqual(
	check(journalRules),
	"unsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat",
);
for (const [before, after] of [
	["(=> (not (= phase 0))", "(=> (= phase 0)"],
	["(port_stamp nextPort)", "(+ 1 (port_stamp nextPort))"],
	["(port_token nextPort)", "(+ 1 (port_token nextPort))"],
	["(port_rev nextPort)", "0"],
	["(activeToken phase)", "false"],
	["(distinct kind 2)", "false"],
	["(not observe)", "false"],
] as const)
	strictEqual(
		check(portDomain + assertions.replaceAll(before, after)).split("\n")[3],
		"sat",
		before,
	);
console.log(
	"Compiled signal invariant and all six transition rules hold on the actor journal projection with guarded field reads",
);
