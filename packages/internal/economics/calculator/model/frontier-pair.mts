import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { earlierPair, frontierRow } from "./verify-commercial.mts";

const implementation = readFileSync(
	new URL("verify-commercial.mts", import.meta.url),
	"utf8",
);
const fields = [
	"worst",
	"expected",
	"breach",
	"tail",
	"percentile",
	"units",
	"unit",
	"mass",
];
function verifyProjection(code: string) {
	const source = parse(
		ts.transpileModule(code, {
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText,
	);
	const projection = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "frontierVector",
	);
	const expected = parse(`function frontierVector(p,vectors,slot){
 function field(key){
 const chosen=p.fresh("Real");
 for(const [index,row] of vectors.entries())p.requireTerm(frontierRow(slot,String(index),chosen,row[key]));
 return chosen;
 }
 return {${fields.map((key) => `${key}:field("${key}"),`).join("")}};
 }`).statements[0];
	ok(projection && expected);
	bind(expected, projection, new Map());
	const certificate = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certifyCommercial",
	);
	ok(certificate && ts.isFunctionDeclaration(certificate) && certificate.body);
	const statements = certificate.body.statements;
	const branch = statements[statements.length - 5];
	const pair = parse(`if(report.status==="optimal"&&report.frontier.length>1){
 const uniqueness=problem();
 const vectors=report.frontier.map((item)=>exact(uniqueness,r,item));
 const left=uniqueness.fresh("Int"),right=uniqueness.fresh("Int");
 uniqueness.requireTerm(earlierPair(left,right,String(vectors.length)));
 const first=frontierVector(uniqueness,vectors,left);
 const second=frontierVector(uniqueness,vectors,right);
 uniqueness.check("frontier pair has a witness","true","sat");
 uniqueness.check("duplicate or dominated vector",covers(first,second),"unsat");
 checks+=uniqueness.prove();
 }`).statements[0];
	ok(branch && pair);
	bind(pair, branch, new Map());
}
verifyProjection(implementation);
for (const key of fields)
	throws(() =>
		verifyProjection(
			implementation.replace(
				`field("${key}")`,
				`field("${key === "unit" ? "units" : "unit"}")`,
			),
		),
	);
throws(() =>
	verifyProjection(
		implementation.replace("covers(first, second)", "covers(second, first)"),
	),
);

const proof = readFileSync(
	new URL("FrontierPair.smt2", import.meta.url),
	"utf8",
)
	.replace("@pair", earlierPair("i", "j", "n"))
	.replace(
		"@row",
		frontierRow("i", "cursor", "chosen", "(select rows cursor)"),
	);
function check(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
}
strictEqual(check(proof), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(<= 0 i)", "true"],
	["(< i j)", "(<= i j)"],
	["(< j n)", "(<= j n)"],
	["(= i cursor)", "(= j cursor)"],
	["(= chosen (select rows cursor))", "true"],
	["(select rows cursor)", "(select rows (+ cursor 1))"],
] as const)
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Symbolic frontier pairs cover precisely every earlier rival and recover every projected score",
);
