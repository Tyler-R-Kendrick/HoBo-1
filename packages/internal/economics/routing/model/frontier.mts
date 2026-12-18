import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { verifyInstructions } from "./instructions.mts";
import { verifyRouteTraversal } from "./route-traversal.mts";
import { bind, parse, read } from "./syntax.mts";

let verified: string | undefined;
export function verifyFrontier() {
	if (verified) return verified;
	verifyRouteTraversal();
	const file = parse(read("../dist/solver.js"));
	const holes = new Map<string, ts.Node>();
	const grammar =
		parse(`function covers(x,y){return dominates(...x.values,...y.values);}
export function route(network){
const m=compile(network);
if(m.stale.length)return {status:"unknown",stale:m.stale};
const frontier=[];const rejected=new Tape();let visits=0n;
let size=1n;
for(const width of m.p.widths) if(size<=BigInt(m.limit))size*=BigInt(width);
const result=searchConfigurations(m.limit,(choose)=>{
let rank=0n;
const choices=[];
let slot=0n;
for(const width of m.p.widths){
const digit=choose(width);
rank=appendDigit(rank,BigInt(width),BigInt(digit));if($stored)choices.push({slot:String(slot),digit});
slot++;
}
if(rank!==visits++)throw new Error("nonconsecutive search");
const read=evaluate(m.p.code,choices);
if($invalid){
for(const check of m.checks)if($failed && !check.reported){check.reported=true;rejected.push(check.rule);}
return undefined;
}
const candidate={score:read(m.scores[m.objective]),choices,values:[read(m.scores.cost),read(m.scores.latency),read(m.scores.risk),],};
if(!frontier.some((f)=>$skip)){
for(let i=frontier.length-1;i>=0;i--){
const other=frontier[i];
if(other&&$remove)frontier.splice(i,1);
}
frontier.push(candidate);
}
return {cost:candidate.score,value:candidate};
});
const best=frontier.reduce((prior,v)=>($seed||$better?$take:$keep),undefined);
const verdict=outcome(visits,size,!!best);
if(visits!==(size<BigInt(m.limit)?size:BigInt(m.limit))||
(result.status==="incomplete")!==verdict<2n)throw new Error("inconsistent solver coverage");
if(!best)return {status:verdict===$empty?"infeasible":"unknown",rejected:rejected.receipt(),};
return {status:verdict===$success?"optimal":"feasible",plan:project(m,best.choices),frontier:frontier.map((c)=>project(m,c.choices)),};
}`);
	const imports = parse(
		`import { formatDecimal, searchConfigurations, } from "@hobo/economics-calculator";import {compile} from "./compile.js";import {evaluate} from "./program.js";import {appendDigit,dominates,outcome} from "./search.js";import {Tape} from "./tape.js";`,
	);
	for (const [i, s] of imports.statements.entries()) {
		const node = file.statements[i];
		ok(node);
		bind(s, node, holes);
	}
	const routeStatements = file.statements.slice(6);
	deepStrictEqual(routeStatements.length, grammar.statements.length);
	for (const [i, s] of grammar.statements.entries()) {
		const node = routeStatements[i];
		ok(node);
		bind(s, node, holes);
	}
	function lookup(name: string, table: Record<string, string>) {
		const expr = holes.get(`$${name}`);
		ok(expr);
		const key = expr.getText().replaceAll(/\s+/g, "");
		ok(Object.hasOwn(table, key), key);
		return table[key];
	}
	const skip = lookup("skip", {
		"covers(f,candidate)": "(le f y)",
		"covers(candidate,f)": "(le y f)",
	});
	const remove = lookup("remove", {
		"covers(candidate,other)": "(le y f)",
		"covers(other,candidate)": "(le f y)",
	});
	const better = lookup("better", {
		"v.score<prior.score": "(< next prior)",
		"v.score>prior.score": "(> next prior)",
		"v.score<=prior.score": "(<= next prior)",
	});
	const seed = lookup("seed", {
		"!prior": "(not hasPrior)",
		prior: "hasPrior",
	});
	const score = { v: "next", prior: "prior" };
	const identity = { v: "true", prior: "false" };
	const verdict = { "0n": "0", "1n": "1", "2n": "2", "3n": "3" };
	const lines = [
		verifyInstructions().join("\n"),
		`
(define-fun skip ((f Point)(y Point)) Bool ${skip})
(define-fun removePoint ((y Point)(f Point)) Bool ${remove})
(define-fun replaceBest ((next Int)(prior Int)) Bool (ite ${better} ${lookup("take", identity)} ${lookup("keep", identity)}))
(define-fun chooseNext ((hasPrior Bool)(next Int)(prior Int)) Bool (ite (or ${seed} ${better}) ${lookup("take", identity)} ${lookup("keep", identity)}))
(define-fun pick ((next Int)(prior Int)) Int (ite ${better} ${lookup("take", score)} ${lookup("keep", score)}))
(define-fun emptyCode () Int ${lookup("empty", verdict)})
(define-fun successCode () Int ${lookup("success", verdict)})`,
	];
	const script = read("Frontier.smt2")
		.replace("; operations", lines[0] ?? "")
		.replace("; selection", lines[1] ?? "");
	const run = (body: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
			input: body,
			encoding: "utf8",
		}).trim();
	deepStrictEqual(run(script), "sat\nunsat");
	for (const [from, to] of [
		[seed, "false"],
		[
			"(or (not hasPrior) (< next prior))",
			"(or (not hasPrior) (<= next prior))",
		],
		[skip, "false"],
		[remove, "true"],
		[better, "false"],
		["(define-fun emptyCode () Int 2)", "(define-fun emptyCode () Int 3)"],
		["(define-fun successCode () Int 3)", "(define-fun successCode () Int 2)"],
	] as const) {
		ok(from);
		deepStrictEqual(run(script.replace(from, to)), "sat\nsat");
	}
	const globalProof =
		script.slice(0, script.indexOf("(check-sat)")) + read("Optimality.smt2");
	deepStrictEqual(run(globalProof), "sat\nunsat\nsat\nunsat\nsat\nsat\nsat");
	for (const condition of [
		"(le f rival) (<= (value chosen) (value f))",
		"(feasible bestRank visits)))",
	]) {
		const weakened = globalProof.replace(
			condition,
			condition.endsWith(")))") ? "true))" : "true",
		);
		deepStrictEqual(run(weakened), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
	}
	console.log(
		"Arbitrary-rank optimality and infeasibility checks passed, including a cheaper unvisited witness",
	);

	const rankProof = read("Rank.smt2").replace(
		"; operations",
		verifyInstructions().join("\n"),
	);
	deepStrictEqual(run(rankProof), "sat\nunsat\nunsat");
	deepStrictEqual(
		run(
			rankProof.replace("(appendDigit prefix width digit)", "(* prefix width)"),
		),
		"sat\nsat\nunsat",
	);
	deepStrictEqual(
		run(rankProof.replace("(mod rank width)", "0")),
		"sat\nunsat\nsat",
	);
	console.log("Mixed radix bijection and lexicographic order proved");

	const sections = globalProof.split("; postcondition");
	deepStrictEqual(sections.length, 2);
	const assumptions = sections[0];
	ok(assumptions);
	const solverContext = assumptions.replaceAll("(check-sat)", "");
	deepStrictEqual(
		run(
			solverContext +
				`
(push)(assert (= answer successCode))(check-sat)(pop)
(push)(assert (= answer emptyCode))(check-sat)(pop)
(push)(assert (and found (< visits exact)))(check-sat)(pop)
(push)(assert (and (not found) (< visits exact)))(check-sat)(pop)`,
		),
		"sat\nsat\nsat\nsat",
	);
	const prefix = globalProof.slice(0, globalProof.indexOf("(check-sat)"));
	const order = read("FrontierOrder.smt2");
	deepStrictEqual(run(order), "unsat\nunsat\nsat\nsat\nsat");
	for (const [from, to, index] of [
		["(- p 1)", "p", 0],
		["(+ p 1)", "p", 0],
		["(< p cut) p (+ p 1)", "(<= p cut) p (+ p 1)", 0],
		["(distinct p cut)", "true", 0],
		["(= p length) k", "(= p 0) k", 1],
		["(= p length) k", "(= p length) (- k 1)", 1],
	] as const) {
		ok(order.includes(from));
		deepStrictEqual(
			run(order.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
	}
	const insertion = prefix + read("Witness.smt2");
	deepStrictEqual(
		run(insertion),
		"unsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nunsat",
	);
	const sparse = read("SparseDigits.smt2").replace(
		"@stored",
		String(
			lookup("stored", {
				"digit>0": "(> digit 0)",
				"digit>=0": "(>= digit 0)",
				"digit>1": "(> digit 1)",
			}),
		),
	);
	function checkSparse(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	deepStrictEqual(checkSparse(sparse), "sat\nunsat\nsat\nsat\nunsat\nsat\nsat");
	for (const [from, to] of [
		["(> digit 0)", "(> digit 1)"],
		["(store digits slot digit)", "(store digits (+ slot 1) digit)"],
		["(ite stored 1 0)", "1"],
		["(* size width)", "size"],
		["(+ (* rank width) digit)", "(* rank width)"],
	] as const)
		deepStrictEqual(
			checkSparse(sparse.replace(from, to)).split("\n")[1],
			"sat",
			from,
		);
	for (const [from, to] of [
		["(= seek slot)", "(= seek (+ slot 1))"],
		["(ite matches digit 0)", "(ite matches digit 1)"],
		["(ite hit first", "(ite hit digit"],
		["(ite stored slot lastSlot)", "slot"],
		["(+ slot 1)", "slot"],
		["(ite (> capped limit) limit capped)", "capped"],
		["(or hit matches)", "matches"],
	] as const)
		deepStrictEqual(
			checkSparse(sparse.replace(from, to)).split("\n")[4],
			"sat",
			from,
		);
	console.log(
		"Sparse assignments recover every digit and use at most one entry per unit of visited rank",
	);
	for (const [original, faulty] of [
		["(ite (removed witness) k witness)", "witness"],
		["(ite blocked blocker k)", "k"],
		["(<= w r)", "true"],
		["(noBlockerAt witness)", "true"],
		["(and (select valid k) (not blocked))", "(not blocked)"],
		["(not (removed r))", "true"],
		["(not (skip (pointAt r) candidate))", "true"],
	] as const)
		deepStrictEqual(
			run(insertion.replace(original, faulty)).split("\n")[2],
			"sat",
			original,
		);
	console.log(
		"Arbitrary-prefix frontier soundness, witness preservation and incomparability proved",
	);
	for (const [original, faulty] of [
		["(or seen (matchAt pos))", "seen"],
		["(ite seen hit pos)", "pos"],
		["(removed pos)", "(removed (+ pos 1))"],
	] as const)
		deepStrictEqual(
			run(insertion.replace(original, faulty)).split("\n")[6],
			"sat",
			original,
		);
	const requirements = assumptions.split("; invariant");
	deepStrictEqual(requirements.length, 2);
	const block = requirements[1]?.trim();
	ok(block);
	const clauses = block.split(/\n(?=\(assert )/).map((line) => {
		ok(line.startsWith("(assert ") && line.endsWith(")"));
		return line.slice(8, -1);
	});
	deepStrictEqual(clauses.length, 2);
	const reduction =
		insertion +
		read("Reduction.smt2").replace("; obligations", clauses.join("\n"));
	deepStrictEqual(run(reduction).split("\n").slice(8), [
		"unsat",
		"sat",
		"unsat",
		"sat",
		"unsat",
		"sat",
		"sat",
	]);
	for (const [original, faulty, index] of [
		["(ite win k bestRank)", "bestRank", 2],
		[
			"(replaceBest (value candidate) (value chosen))",
			"(<= (value candidate) (value chosen))",
			2,
		],
		["(represented rank visits witness)", "true", 4],
		["(soundAt bestRank visits)", "true", 4],
		["(minimumAt visits found bestRank witness)", "true", 4],
		["(= f (pointAt witness))", "true", 4],
	] as const)
		deepStrictEqual(
			run(reduction.replace(original, faulty)).split("\n")[8 + index],
			"sat",
			original,
		);
	console.log(
		"Earliest frontier minimum entails both exported optimality premises",
	);
	verifyRejectionRank(run);
	const rejection = read("Rejection.smt2")
		.replace(
			"@invalid",
			String(
				lookup("invalid", {
					"!read(m.valid)": "(not valid)",
					"read(m.valid)": "valid",
				}),
			),
		)
		.replace(
			"@failed",
			String(
				lookup("failed", {
					"!read(check.term)": "(not passed)",
					"read(check.term)": "passed",
				}),
			),
		);
	deepStrictEqual(run(rejection), "unsat\nsat\nunsat\nsat\nsat");
	for (const [from, to] of [
		["(and (not valid) (not passed))", "(not passed)"],
		["(and failed (not (reported label)))", "failed"],
		["(store first label cursor)", "(store first probe cursor)"],
	] as const)
		deepStrictEqual(run(rejection.replace(from, to)).split("\n")[2], "sat");
	console.log(
		"Emitted rejection guards preserve first occurrence and ordered diagnostics",
	);

	const pareto =
		prefix +
		read("Witness.smt2").split("(push)")[0] +
		read("Reduction.smt2").split("(push)")[0] +
		read("Pareto.smt2");
	deepStrictEqual(run(pareto), "sat\nunsat\nsat\nsat\nsat\nsat");
	for (const premise of [
		"(represented rank visits witness)",
		"(soundAt witness visits)",
		"(soundAt bestRank visits)",
		"(soundAt i visits)",
		"(incomparable witness bestRank)",
		"(incomparable witness i)",
		"(minimumAt visits found bestRank witness)",
		"(minimumAt visits found bestRank rank)",
		"(<= w r)",
	])
		deepStrictEqual(
			run(pareto.replace(premise, "true")).split("\n")[1],
			"sat",
			premise,
		);
	console.log(
		"Every discarded feasible rank has a surviving dominator or earlier equal, and the first minimum on the frontier wins",
	);
	const routeLimit = read("../data-models/routing.cue").match(
		/^\s*limit:\s+uint32 & >0 & <=([0-9]+)$/m,
	)?.[1];
	ok(routeLimit && BigInt(routeLimit) <= 4294967295n);
	const packed =
		prefix +
		read("Witness.smt2").split("(push)")[0] +
		read("FrontierRanks.smt2").replaceAll("@limit", routeLimit);
	deepStrictEqual(run(packed), "unsat\nsat\nsat\nunsat\nsat\nsat");
	for (const [from, to, index] of [
		["(> s cursor)", "(< s cursor)", 0],
		["(>= s cursor)", "(> s cursor)", 0],
		["(<= slot cursor)", "(< slot cursor)", 0],
		["(= firstSlot cursor)", "true", 0],
		["(removePoint candidate (pointAt row))", "false", 0],
		["(+ compacted 1)", "compacted", 3],
		["(and insertCandidate (= r k))", "false", 3],
	] as const)
		deepStrictEqual(
			run(packed.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
	console.log(
		"Reverse splicing preserves the order of surviving ranks, their membership and the next scan position",
	);
	verified = solverContext;
	return verified;
}
function verifyRejectionRank(run: (body: string) => string) {
	const certificate = ts.createSourceFile(
		"certify.mts",
		read("certify.mts"),
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.TS,
	);
	const positions = new Map<string, string>([
		["row.cursor", "row.cursor = BigInt(visit) * width + i"],
		[
			"failure",
			"`(and (= ${reg(model.valid)} 0) (= ${reg(c.term)} 0) (= position (+ (* ${rank} ${width}) ${index})))`",
		],
	]);
	const counters = new Map([
		["const row", "i"],
		["const { c, cursor }", "index"],
	]);
	let seed = false,
		advance = false;
	let width = false,
		pushes = 0;
	function updates(node: ts.Node, name: string): number {
		const own =
			((ts.isPostfixUnaryExpression(node) ||
				ts.isPrefixUnaryExpression(node)) &&
				node.operand.getText() === name) ||
			(ts.isBinaryExpression(node) &&
				node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
				node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
				node.left.getText() === name)
				? 1
				: 0;
		let nested = 0;
		ts.forEachChild(node, (child) => {
			nested += updates(child, name);
		});
		return own + nested;
	}
	function inspect(node: ts.Node) {
		if (ts.isVariableDeclaration(node) && node.name.getText() === "rank") {
			ok(!seed);
			deepStrictEqual(node.initializer?.getText(), '"0"');
			seed = true;
		}
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			node.left.getText() === "rank"
		) {
			ok(!advance);
			deepStrictEqual(
				node.getText(),
				"rank = define(`(+ (* ${rank} ${width}) ${id})`)",
			);
			advance = true;
		}
		if (
			ts.isVariableDeclaration(node) &&
			node.name.getText() === "width" &&
			ts.isBlock(node.parent.parent.parent) &&
			ts.isIfStatement(node.parent.parent.parent.parent) &&
			node.parent.parent.parent.parent.expression.getText() === "!report.plan"
		) {
			ok(!width);
			deepStrictEqual(node.initializer?.getText(), "model.checks.length");
			width = true;
		}
		if (
			ts.isForOfStatement(node) &&
			node.expression.getText() === "model.checks"
		)
			deepStrictEqual(
				node.getText(),
				"for (const c of model.checks) failures.push({ c });",
			);
		if (ts.isForOfStatement(node) && node.expression.getText() === "failures") {
			const counter = counters.get(node.initializer.getText());
			ok(counter);
			counters.delete(node.initializer.getText());
			ok(ts.isBlock(node.parent) && ts.isBlock(node.statement));
			const statements = node.parent.statements;
			deepStrictEqual(
				statements[statements.indexOf(node) - 1]?.getText(),
				`let ${counter} = 0n;`,
			);
			deepStrictEqual(
				node.statement.statements.at(-1)?.getText(),
				`${counter}++;`,
			);
			deepStrictEqual(updates(node.statement, counter), 1);
		}
		if (
			ts.isCallExpression(node) &&
			node.expression.getText() === "failures.push"
		)
			pushes++;
		const site =
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			node.left.getText() === "row.cursor"
				? { key: "row.cursor", text: node.getText() }
				: ts.isVariableDeclaration(node) && node.name.getText() === "failure"
					? { key: "failure", text: node.initializer?.getText() }
					: undefined;
		if (site) {
			const expected = positions.get(site.key);
			ok(expected);
			deepStrictEqual(site.text, expected);
			positions.delete(site.key);
		}
		ts.forEachChild(node, inspect);
	}
	inspect(certificate);
	ok(seed && advance);
	deepStrictEqual(positions.size, 0);
	ok(width);
	deepStrictEqual(counters.size, 0);
	deepStrictEqual(pushes, 1);
	const rank = read("RejectionRank.smt2");
	deepStrictEqual(run(rank), "unsat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(+ (* v width) k)", "(+ v k)"],
		["(+ (* v width) k)", "(* v width)"],
		["(+ (* v width) k)", "(+ (* v width) k 1)"],
		["(< x width)", "(<= x width)"],
		["(+ visit 1) 0", "visit 0"],
	] as const) {
		ok(rank.includes(from));
		deepStrictEqual(run(rank.replace(from, to)).split("\n")[1], "sat", from);
	}
}
