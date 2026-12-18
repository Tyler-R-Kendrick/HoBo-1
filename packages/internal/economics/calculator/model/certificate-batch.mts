import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind } from "./bind.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const parse = (body: string) =>
	ts.createSourceFile(
		"verify-manifest.mts",
		body,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.TS,
	);
const fields = new Map<string, ts.Node>();
bind(
	parse(`import {readFileSync} from "node:fs";
import {parseCommercialRequest,parseComparisonRequest,} from "../dist/index.js";
import {certifyCommercial} from "./verify-commercial.mts";
import {certifyComparison} from "./verify-comparison.mts";
const [kind,...paths]=process.argv.slice(2);
if(!paths.length||(kind!=="commercial"&&kind!=="comparison")) throw new Error($usage,);
for(const path of paths){
const input:unknown=JSON.parse(readFileSync(path,"utf8"));
if(kind==="commercial"){
const {checks,report}=certifyCommercial(parseCommercialRequest(input));
console.log(JSON.stringify({path,checks,status:report.status,visits:report.visits,reason:report.status==="rejected"?report.reason:undefined,}),);
if($reject)process.exitCode=$rejectCode;
if($plan&&process.exitCode!==$priority)process.exitCode=$commercialCode;
}else{
const certificate=certifyComparison(parseComparisonRequest(input));
if("rejection" in certificate){
console.log(JSON.stringify({path,checks:certificate.checks,...certificate.rejection,}),);
process.exitCode=$refusedCode;
continue;
}
const {checks,report}=certificate;
const offers=report.map(({id,status})=>({id,status}));
console.log(JSON.stringify({path,checks,offers}));
if(process.exitCode!==$offerPriority&&offers.some((o)=>$offer))process.exitCode=$comparisonCode;
}
}`),
	parse(read("verify-manifest.mts")),
	fields,
);
const usage = fields.get("$usage");
ok(usage && ts.isStringLiteral(usage));
function guard(
	name: string,
	subject: string,
	symbol: string,
	status = "incomplete",
) {
	const node = fields.get(name);
	ok(node && ts.isBinaryExpression(node));
	strictEqual(node.left.getText(), `${subject}.status`);
	ok(ts.isStringLiteral(node.right));
	strictEqual(node.right.text, status);
	const op = node.operatorToken.getText();
	ok(op === "===" || op === "!==");
	return op === "===" ? symbol : `(not ${symbol})`;
}
function code(name: string) {
	const node = fields.get(name);
	ok(node && ts.isNumericLiteral(node) && /^[0-9]$/.test(node.text));
	return node.text;
}
const proof = read("CertificateBatch.smt2")
	.replace("@refusedCode", code("$refusedCode"))
	.replace("@offerPriority", code("$offerPriority"))
	.replace("@rejectCode", code("$rejectCode"))
	.replace("@priority", code("$priority"))
	.replace("@reject", guard("$reject", "report", "rejected", "rejected"))
	.replace("@plan", guard("$plan", "report", "partialPlan"))
	.replace("@offer", guard("$offer", "o", "partial"))
	.replace("@commercialCode", code("$commercialCode"))
	.replace("@comparisonCode", code("$comparisonCode"));
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(proof), "sat\nunsat" + "\nsat".repeat(10));
for (const [from, to] of [
	["(or seen partial)", "partial"],
	["(or seen partial)", "seen"],
	["commercial partialPlan offerAfter", "commercial false offerAfter"],
	["commercial partialPlan offerAfter", "commercial partialPlan false"],
	["(ite commercial 2 2)", "(ite commercial 0 2)"],
	["(ite commercial 2 2)", "(ite commercial 2 0)"],
	["2 2) marked", "2 2) 0"],
	["(distinct marked 1)", "true"],
	["(distinct exitCode 1)", "true"],
	["(and (not commercial) rejected) 1", "(and (not commercial) rejected) 2"],
	["(and (not commercial) rejected) 1", "false 1"],
	[
		"(and commercial rejected) 1 exitCode",
		"(and commercial rejected) 2 exitCode",
	],
	["(and commercial rejected) 1 exitCode", "false 1 exitCode"],
] as const)
	strictEqual(check(proof.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Batch rejection takes priority over incomplete results across arbitrary file prefixes",
);
