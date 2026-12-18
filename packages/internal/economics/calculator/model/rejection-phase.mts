import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { firstFailure } from "./commercial-admission.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const visitor = parse(read("visits.mts")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "searchError",
);
ok(visitor && ts.isFunctionDeclaration(visitor) && visitor.body);
const tail = parse(`
if(error instanceof CueConstraintError)return error.definition==="Amount";
if(!(error instanceof RangeError))return false;
return (error.message===$ref||error.message===$value||$messages.includes(error.message));`);
const guards = new Map<string, ts.Node>();
strictEqual(visitor.body.statements.length, tail.statements.length + 1);
for (const [i, pattern] of tail.statements.entries()) {
	const actual = visitor.body.statements[i + 1];
	ok(actual);
	bind(pattern, actual, guards);
}
function literal(node: ts.Node | undefined) {
	ok(node && ts.isStringLiteral(node));
	ok(/^[a-zA-Z ,0-9:.-]+$/.test(node.text));
	return node.getText();
}
const messages = guards.get("$messages");
ok(messages && ts.isArrayLiteralExpression(messages));
const categories = ["$ref", "$value"].map(
	(key) => `(= message ${literal(guards.get(key))})`,
);
const match = (text: string) => `(= message ${text})`;
const accepted = messages.elements.map((node) => match(literal(node)));
const compiled = new Set<string>(),
	admission = new Set<string>(),
	internal = new Set<string>(),
	dynamic = new Set<string>();
const invariants = new Set([
	"missing scenario",
	"missing dispatch rule",
	"missing plan",
	"invalid package size",
	"undefined quantity ratio",
	"invalid cash conversion",
	"invalid scenario cost",
	"undefined risk ratio",
	"empty distribution",
	"commercial score precision exceeded",
	"unit comparison requires positive outcomes",
	"invalid configuration limit",
	"invalid configuration branch",
	"configuration prefix changed during replay",
]);
const searchSites = new Set([
	"journal:empty grant window",
	"journal:empty reference",
	"journal:expected a named base tariff without adjustments",
	"journal:negative metered usage",
	"journal:baseline requires a tariff",
	"journal:nonpositive denominator",
	"journal:inverted valuation limits",
	"journal:invalid posting direction, lifetime or currency exchange",
	"rates:invalid nonnegative amount",
	"rates:unit price needs an exact decimal representation",
	"rates:expected positive rate basis and first band at zero",
	"rates:package requires a single price",
	"rates:bands must be strictly increasing",
	"measurement:rounding requires a multiple",
	"measurement:invalid rounding multiple",
	"measurement:commercial arithmetic precision exceeded",
]);
const preflight = new Set([
	"empty pricing window",
	"duplicate commercial identifier",
	"scenarios require a common decision clock",
	"scenario probabilities must sum to 10000",
	"breach risk requires a budget",
	"unit objective requires an outcome measure",
	"invalid repeating window",
	"percentile requires a rank and only applies to percentile meters",
	"missing identity for unique meter",
	"empty percentile sample",
	"frames must be strictly chronological",
]);
const fields: string[] = [];
const detailed = new Set<string>();
const identifiers = new Map([
	["name", "name"],
	["ref", "ref"],
	["spec.source", "source"],
]);
for (const file of [
	"commercial",
	"risk",
	"measurement",
	"journal",
	"rates",
	"interpreter",
	"decimal",
	"configuration-search",
	"funding",
]) {
	function collect(node: ts.Node) {
		if (ts.isThrowStatement(node)) {
			const error = node.expression;
			ok(
				ts.isNewExpression(error) &&
					error.arguments &&
					[1, 2].includes(error.arguments.length),
			);

			const text = error.arguments[0];
			ok(text);
			strictEqual(
				error.expression.getText(),
				ts.isStringLiteral(text) &&
					text.text === "configuration prefix changed during replay"
					? "Error"
					: "RangeError",
			);
			if (error.arguments.length === 2) {
				ok(ts.isStringLiteral(text));
				const source = error.arguments[1];
				ok(
					source &&
						ts.isObjectLiteralExpression(source) &&
						source.properties.length === 1,
				);
				const property = source.properties[0];
				ok(property && ts.isPropertyAssignment(property));
				strictEqual(property.name.getText(), "cause");
				const actual = property.initializer.getText();
				const field = identifiers.get(actual);
				ok(field, actual);
				const category = literal(text);
				const key = match(category);
				(file === "measurement" ? admission : dynamic).add(key);
				detailed.add(key);
				fields.push(`(=> ${key} (= detail ${field}))`);
				return;
			}
			ok(ts.isStringLiteral(text));
			const term = match(literal(text));
			if (invariants.delete(text.text)) internal.add(term);
			else if (preflight.has(text.text)) admission.add(term);
			else {
				ok(searchSites.delete(`${file}:${text.text}`), text.text);
				compiled.add(term);
			}
			return;
		}
		ts.forEachChild(node, collect);
	}
	const source = parse(read(`../dist/${file}.js`));
	if (file === "funding") {
		const active = source.statements.find(
			(n) => ts.isFunctionDeclaration(n) && n.name?.text === "active",
		);
		ok(active);
		collect(active);
	} else collect(source);
}
strictEqual(invariants.size, 0);
strictEqual(searchSites.size, 0);
strictEqual(admission.size, preflight.size + 1);
strictEqual(dynamic.size, 2);
strictEqual(accepted.length, compiled.size);
const admissionModule = parse(read("commercial-admission.mts")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certifyAdmission",
);
ok(
	admissionModule &&
		ts.isFunctionDeclaration(admissionModule) &&
		admissionModule.body,
);
const rejection = admissionModule.body.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "reject",
);
const rejectionPattern =
	parse(`function reject(message:string,condition:string,source?:string){
 const id=message===reason && source===detail?"1":"2";
 result=p.term(firstFailure(result,condition,id),"Int");
}`).statements[0];
ok(rejection && rejectionPattern);
bind(rejectionPattern, rejection, new Map());

const certifier = parse(read("verify-commercial.mts")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certifyCommercial",
);
ok(certifier && ts.isFunctionDeclaration(certifier) && certifier.body);
const [parseInput, actual, attempt] = certifier.body.statements;
ok(parseInput && actual && attempt);
const expectedTry = parse(`try {
 actual = optimizeCommercialPlan(r);
} catch (error) {
 if (supplied !== undefined || !(error instanceof Error)) throw error;
 const detail = $hasDetail ? {detail:error.cause} : {};
 if(searchError(error,r)){
  const admission=certifyAdmission(r);
  const {visits,checks}=replayVisits(r,error);
  return {checks:admission+checks+certifyMeters(r).checks,report:{status:"rejected",reason:error.message,...detail,visits,} as const,};
 }
 if(!(error instanceof RangeError)) throw error;
 const checks=certifyAdmission(r,error.message,error.cause);
 return {checks,report:{status:"rejected",reason:error.message,...detail,visits:0,} as const,};
}`).statements[0];
ok(expectedTry);
const reportFields = new Map<string, ts.Node>();
bind(expectedTry, attempt, reportFields);
const condition = reportFields.get("$hasDetail");
ok(condition && ts.isBinaryExpression(condition));
strictEqual(condition.left.getText(), "error instanceof RangeError");
strictEqual(
	condition.operatorToken.kind,
	ts.SyntaxKind.AmpersandAmpersandToken,
);
strictEqual(condition.right.getText(), "error.cause !== undefined");
const causeGuard = "(and range (distinct suppliedCause absent))";
const proof = read("RejectionPhase.smt2")
	.replace("@detailed", [...detailed].join(" "))
	.replace("@causeGuard", causeGuard)
	.replace("@after", firstFailure("prior", "bad", "code"))
	.replace("@fields", fields.join(" "))
	.replace("@compiled", [...compiled].join(" "))
	.replace("@dynamic", [...dynamic].join(" "))
	.replace("@admission", [...admission].join(" "))
	.replace("@guards", [...internal].join(" "))
	.replace("@categories", categories.join(" "))
	.replace("@messages", accepted.join(" "));
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(proof), `unsat${"\nsat".repeat(8)}`);
for (const term of [...categories, ...accepted]) {
	const boundary = proof.indexOf("(define-fun recognized");
	const mutated =
		proof.slice(0, boundary) + proof.slice(boundary).replace(term, "false");
	const sample = term.match(/"[^"]+"/)?.[0];
	ok(sample);
	strictEqual(
		check(
			`${mutated.split("(pop)")[0]?.split("(check-sat)")[0]}(assert (= message ${sample}))(check-sat)`,
		),
		"sat",
		term,
	);
}
console.log(
	compiled.size,
	"compiled search messages and both reference categories agree with replay and exclude admission and invariant failures",
);

for (const field of fields)
	strictEqual(check(proof.replace(field, "true")).split("\n")[0], "sat", field);

for (const [from, to] of [
	[
		"(ite (and (= observedName requiredName) (= observedDetail requiredDetail))",
		"(ite (= observedName requiredName)",
	],
	[
		"(ite (and (= observedName requiredName) (= observedDetail requiredDetail))",
		"(ite (= observedDetail requiredDetail)",
	],
	[firstFailure("prior", "bad", "code"), "(ite bad code prior)"],
] as const)
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);

for (const [from, to] of [
	[causeGuard, "range"],
	["(ite included suppliedCause absent)", "absent"],
	["(ite detailed (provided detail) absent)", "(provided detail)"],
	[
		"(ite detailed (provided detail) absent)",
		"(ite detailed (provided message) absent)",
	],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
}
