import { strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { traversal } from "../../calculator/model/traversal.mts";
import { verifyInstructions } from "./instructions.mts";
import { read } from "./syntax.mts";

export function verifyRouteTraversal() {
	const program = read("RouteTraversal.smt2")
		.replace("@operations", verifyInstructions().join("\n"))
		.replace(/@(successor|open|done|continue)/g, (_, name: string) =>
			traversal(name),
		);
	function check(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	strictEqual(check(program), `sat\nunsat${"\nsat".repeat(4)}`);
	for (const [from, to] of [
		["(< (+ index 1) width)", "(<= (+ index 1) width)"],
		["(< latest 0)", "(<= latest 0)"],
		["(+ index 1)", "(+ index 2)"],
		["(< visits limit)", "(<= visits limit)"],
		["(appendDigit (+ prefix 1) width 0)", "(appendDigit prefix width 0)"],
		["(or (= size count) (> size limit))", "true"],
		["(outcome visits size found)", "(outcome visits visits found)"],
		["(appendDigit prefix width index)", "(* prefix width)"],
	] as const)
		strictEqual(check(program.replace(from, to)).split("\n")[1], "sat", from);
	console.log(
		"Compiled calculator traversal advances consecutive routing ranks and agrees on the last visit at any width",
	);
	const carry = read("RouteCarry.smt2")
		.replace("@operations", verifyInstructions().join("\n"))
		.replace(/@(length|short|remove|successor|open)/g, (_, name: string) =>
			traversal(name),
		);
	strictEqual(check(carry), "unsat" + "\nsat".repeat(4) + "\nunsat\nsat\nsat");
	for (const [from, to] of [
		["(+ depth 1)", "depth"],
		["(< probe needed)", "(<= probe needed)"],
		["(>= probe needed)", "(> probe needed)"],
		["(ite cleared 0 digit)", "digit"],
		["(+ index 1)", "(+ index 2)"],
		["(< (+ index 1) width)", "(<= (+ index 1) width)"],
		["(ite (= probe depth) successor remaining)", "remaining"],
		["(- suffix 1)", "suffix"],
	] as const) {
		strictEqual(carry.includes(from), true, from);
		strictEqual(check(carry.replace(from, to)).split("\n")[0], "sat", from);
	}
	for (const [from, to] of [
		[
			"(appendDigit (- suffix 1) suffixWidth suffixDigit)",
			"(appendDigit suffix suffixWidth suffixDigit)",
		],
		[
			"(appendDigit newRank suffixWidth 0)",
			"(appendDigit newRank suffixWidth 1)",
		],
		[
			"(appendDigit oldRank suffixWidth suffixDigit)",
			"(appendDigit oldRank suffixWidth 0)",
		],
		["(width suffixWidth)", "(width width)"],
	] as const) {
		strictEqual(carry.includes(from), true, from);
		strictEqual(check(carry.replace(from, to)).split("\n")[5], "sat", from);
	}
	console.log(
		"Path deletion preserves the prefix and advances the routing rank by one through every maximal suffix",
	);
}
