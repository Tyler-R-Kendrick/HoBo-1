import "./replay-carry.mts";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { searchConfigurations } from "../dist/index.js";
import { traversal } from "./traversal.mts";

const proof = readFileSync(
	new URL("ConfigurationSearch.smt2", import.meta.url),
	"utf8",
).replace("(< cost best)", traversal("less"));
function check(program: string, expected: string) {
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in"], {
		input: program,
		encoding: "utf8",
	}).trim();
	if (output !== expected) throw new Error(output);
}
check(proof, "sat\nunsat");
check(proof.replace("(< cost best)", "(<= cost best)"), "sat\nsat");
check(proof.replace("(- pending 1)", "(- pending 2)"), "sat\nsat");
const successor = readFileSync(
	new URL("Successor.smt2", import.meta.url),
	"utf8",
);
const emitted = successor
	.replace("(< (+ index 1) width)", traversal("open"))
	.replace("(< latest 0)", traversal("done"))
	.replace(
		"newLength () Int (+ depth 1)",
		`newLength () Int ${traversal("length")}`,
	)
	.replace(
		"nextDigit () Int (+ index 1)",
		`nextDigit () Int ${traversal("successor")}`,
	);
check(emitted, "sat\nunsat\nsat\nunsat");
for (const [term, mutant] of [
	["(< latest 0)", "(<= latest 0)"],
	["(+ depth 1)", "depth"],
	["nextDigit () Int (+ index 1)", "nextDigit () Int (+ index 2)"],
] as const)
	check(emitted.replace(term, mutant), "sat\nunsat\nsat\nsat");
check(
	emitted.replace("(< (+ index 1) width)", "(<= (+ index 1) width)"),
	"sat\nsat\nsat\nsat",
);
let cases = 0;
for (let left = 1; left <= 3; left++)
	for (let right = 1; right <= 3; right++) {
		const widths = [left, right];
		const leaves = widths.flatMap((width, row) =>
			Array.from({ length: width }, (_, column) => 10 * row + column),
		);
		for (let state = 0; state < 3 ** leaves.length; state++) {
			const costs = new Map(
				leaves.map((id, index) => [
					id,
					(Math.floor(state / 3 ** index) % 3) - 1,
				]),
			);
			const first = [-1, 0].flatMap((cost) =>
				leaves.filter((id) => costs.get(id) === cost),
			)[0];
			for (let limit = 1; limit <= leaves.length; limit++) {
				const visited: number[] = [];
				const result = searchConfigurations(limit, (choose) => {
					const row = choose(2);
					const id = row * 10 + choose(widths[row] ?? 0);
					visited.push(id);
					const cost = costs.get(id) ?? 1;
					return cost > 0 ? undefined : { cost: BigInt(cost), value: id };
				});
				const expected =
					limit < leaves.length
						? "incomplete"
						: first === undefined
							? "infeasible"
							: "optimal";
				if (
					visited.join() !== leaves.slice(0, limit).join() ||
					result.status !== expected ||
					(result.status === "optimal" && result.value !== first)
				)
					throw new Error(
						JSON.stringify({ widths, state, limit, visited, first }),
					);
				cases++;
			}
		}
	}
console.log(cases, "bounded search refinements verified");
const tree =
	emitted.slice(0, emitted.indexOf("(check-sat)")) +
	readFileSync(new URL("TreeRank.smt2", import.meta.url), "utf8");
check(tree, "sat\nunsat\nsat\nsat\nsat\nsat\nunsat");
check(
	tree.replace("(+ offset left subtree)", "(+ offset left subtree 1)"),
	"sat\nsat\nsat\nsat\nsat\nsat\nunsat",
);
check(
	tree.replace("(<= cumulative probe)", "(< cumulative probe)"),
	"sat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
console.log(
	"Irregular configuration tree partition, adjacent leaf ranks and exhaustion checked",
);
const [certificate, rootVisit] = readFileSync(
	new URL("VisitCertificate.smt2", import.meta.url),
	"utf8",
)
	.replace("@open", traversal("open").replace("index", "digit"))
	.replace("@done", traversal("done"))
	.replaceAll("@continue", traversal("continue").replace("visits", "counted"))
	.replace("@successor", traversal("successor").replace("index", "digit"))
	.split("(reset)");
if (!certificate || !rootVisit) throw new Error("missing visit obligation");
const root = rootVisit
	.replace("@rootEnter", traversal("continue"))
	.replace("@rootTake", traversal("replace"))
	.replace("@rootDone", traversal("done"))
	.replace("@rootLess", traversal("less"));
check(root, "unsat\nsat\nsat");
for (const [from, to] of [
	[traversal("replace"), "false"],
	[traversal("replace"), "true"],
	[traversal("done"), "false"],
	[traversal("continue"), "(< (+ visits 1) limit)"],
	["(ite take a b)", "b"],
] as const)
	check(root.slice(0, root.indexOf("(pop)")).replace(from, to), "sat");
check(certificate, "sat\nunsat\nsat\nsat\nsat");
for (const [term, wrong] of [
	["(< (+ digit 1) width)", "(<= (+ digit 1) width)"],
	["(< latest 0)", "(<= latest 0)"],
	["(- width digit 1)", "(- width digit)"],
	["(- width (+ digit 1) 1)", "(- width (+ digit 2) 1)"],
	["(and (not done) (not (< counted limit)))", "(not (< counted limit))"],
	["(or done (not (< counted limit)))", "(or done (not (<= counted limit)))"],
] as const)
	check(
		certificate.slice(0, certificate.indexOf("(pop)")).replace(term, wrong),
		"sat\nsat",
	);
console.log(
	"Compiled branch, successor and stop conditions refine visit accounting",
);
const failure = readFileSync(
	new URL("SearchFailure.smt2", import.meta.url),
	"utf8",
)
	.replace("@continue", traversal("continue"))
	.replaceAll("@done", traversal("done"));
check(failure, "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< visits limit)", "(<= visits limit)"],
	["(and run (= firstError attempt))", "(= firstError attempt)"],
	["(not failed)", "true"],
	["(+ leaves (- width 1))", "leaves"],
] as const)
	check(`${failure.split("(pop)")[0]}(pop)`.replace(from, to), "sat\nsat");
const pendingProof = readFileSync(
	new URL("PendingForest.smt2", import.meta.url),
	"utf8",
)
	.replace("@open", traversal("open"))
	.replace("@done", traversal("done"));
check(pendingProof, "unsat\nsat\nsat");
for (const [from, to] of [
	["(tree 1)", "(tree 0)"],
	["(< latest 0)", "(<= latest 0)"],
	["(< (+ index 1) width)", "(<= (+ index 1) width)"],
	["(+ pending r)", "pending"],
	["(+ unseen (- right r))", "unseen"],
	["(+ left before)", "before"],
	["(+ latest 1)", "(+ latest 2)"],
] as const)
	check(
		pendingProof.split("(query uneven)")[0]?.replace(from, to) ?? "",
		"sat",
	);
console.log(
	"Every finite configuration tree decomposes into visited leaves, one current leaf and the pending sibling subtrees",
);
const sparse = readFileSync(new URL("SparsePath.smt2", import.meta.url), "utf8")
	.replace("@length", traversal("length").replace("depth", "advance"))
	.replace("@successor", traversal("successor"))
	.replace("@remove", traversal("remove"))
	.replace("@short", traversal("short"))
	.replace("@open", traversal("open"));
check(sparse, "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(>= probe needed)", "(> probe needed)"],
	["(>= probe needed)", "true"],
	["(+ advance 1)", "advance"],
	["(< probe needed)", "(<= probe needed)"],
	["(+ index 1)", "(+ index 2)"],
] as const)
	check(sparse.slice(0, sparse.indexOf("(pop)")).replace(from, to), "sat\nsat");
console.log(
	"Sparse path truncation and successor agree with dense enumeration at arbitrary depths",
);

const commercialCap = readFileSync(
	new URL("../data-models/calculator.cue", import.meta.url),
	"utf8",
).match(
	/#CommercialRequest:\s*\{(?:[^\n]*\n[ \t]+)*?limit:\s*uint32 & >0 & <=(\d+)\s/,
)?.[1];
if (!commercialCap) throw new Error("missing commercial search bound");
const sweep = readFileSync(new URL("SparseSweep.smt2", import.meta.url), "utf8")
	.replace("@cap", commercialCap)
	.replace("@length", traversal("length").replace("depth", "advance"))
	.replace("@remove", traversal("remove"))
	.replace("@successor", traversal("successor"))
	.replace("@continue", traversal("continue"));
check(sweep, "unsat\nunsat\nunsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(>= probe needed)", "(> probe needed)", 1],
	["(and (= key probe) (remove key))", "(remove key)", 1],
	["(ite (remove key) retained (+ retained 1))", "retained", 1],
	["(= (= key probe) (= cursor position))", "true", 1],
	["(<= limit 1000000)", "true", 2],
	["(< visits limit)", "(<= visits limit)", 2],
	["(+ index 1)", "(+ index 2)", 2],
] as const)
	check(
		sweep
			.replace(from, to)
			.split("(pop)")
			.slice(0, index + 1)
			.join("(pop)"),
		"unsat\n".repeat(index) + "sat",
	);
console.log(
	"Sparse map deletion retains exactly the prefix and stores at most one entry per commercial visit",
);

const stability = readFileSync(
	new URL("PrefixStability.smt2", import.meta.url),
	"utf8",
)
	.replace("@length", traversal("length").replace("depth", "advance"))
	.replace("@short", traversal("short"))
	.replace("@successor", traversal("successor"))
	.replace("@remove", traversal("remove"))
	.replace("@open", traversal("open"));
check(stability, "unsat" + "\nsat".repeat(5));
for (const [original, changed] of [
	["(+ advance 1)", "advance"],
	["(< probe needed)", "(<= probe needed)"],
	["(+ index 1)", "(+ index 2)"],
	["(>= probe needed)", "false"],
	["(< (+ index 1) width)", "(<= (+ index 1) width)"],
	["(step fresh digit)", "(step fresh (+ digit 1))"],
	["(agrees probe prior fresh)", "true"],
] as const)
	check(stability.split("(pop)")[0]?.replace(original, changed) ?? "", "sat");
console.log(
	"Deterministic prefix replay cannot stop early or select a stale suffix",
);
